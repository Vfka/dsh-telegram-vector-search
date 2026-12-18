/**
 * Host-side application service for the Telegram Vector Search plugin.
 *
 * HTTP routes and (later) agent tools call this one service. It owns the
 * SQLite archive, the derived LanceDB store, the single-writer job queue,
 * embedding settings and the credential record holding the API key.
 */
import { openDatabase, resolveDbPath } from './db.js'
import { LanceStore } from './lance.js'
import {
  createEmbeddingClient,
  DEFAULT_EMBEDDING_CONCURRENCY,
  DEFAULT_QUERY_INSTRUCTION,
  MAX_EMBEDDING_CONCURRENCY,
} from './embed.js'
import {
  deleteChat,
  peek,
  reembedChat,
  rebuildChatIndex,
  runImport,
  slugifyMnemonic,
} from './import.js'
import { JobQueue, jobSnapshot } from './jobs.js'
import { AppError } from './errors.js'
import { getMessageContext as readMessageContext, searchMessages } from './search.js'
import {
  cleanupOldUploads,
  cleanupUpload,
  parseUploadedJson,
  resolveTempDir,
} from './upload.js'

/** `<scope>/<id>` address of the plugin's embedding API key record. */
export const EMBEDDING_CREDENTIAL_KEY = 'telegram-chat-archive/embedding'

const EMBEDDING_FIELDS = [
  'baseUrl',
  'model',
  'dimensions',
  'queryInstruction',
  'batchSize',
  'maxTokensPerRequest',
  'concurrency',
  'pricePerMillionTokens',
  'maxRetries',
  'timeoutMs',
]

function readField(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    return value.get()
  }
  return value
}

function pick(object, key, fallback) {
  const value = readField(object?.[key])
  return value === undefined || value === null ? fallback : value
}

function numberOr(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

/**
 * Materialize volatile config fields into a plain object for one operation.
 * Static fields stay as provided; only the embedding fields are volatile.
 */
export function materializeConfig(config, overrides = {}) {
  const embeddingRaw = config?.embedding ?? {}
  const importRaw = config?.import ?? {}
  const chunkRaw = config?.chunk ?? {}
  const searchRaw = config?.search ?? {}
  const toolRaw = config?.toolDefaults ?? {}
  const lanceRaw = config?.lance ?? {}
  const indexRaw = lanceRaw.index ?? {}
  const embedding = {
    baseUrl: String(pick(embeddingRaw, 'baseUrl', 'https://openrouter.ai/api/v1')),
    model: String(pick(embeddingRaw, 'model', 'qwen/qwen3-embedding-8b')),
    dimensions: numberOr(pick(embeddingRaw, 'dimensions', 1024), 1024),
    queryInstruction: String(pick(embeddingRaw, 'queryInstruction', DEFAULT_QUERY_INSTRUCTION)),
    batchSize: numberOr(pick(embeddingRaw, 'batchSize', 64), 64),
    maxTokensPerRequest: numberOr(pick(embeddingRaw, 'maxTokensPerRequest', 300000), 300000),
    concurrency: numberOr(
      pick(embeddingRaw, 'concurrency', DEFAULT_EMBEDDING_CONCURRENCY),
      DEFAULT_EMBEDDING_CONCURRENCY,
    ),
    messageBatchSize: numberOr(pick(embeddingRaw, 'messageBatchSize', 500), 500),
    pricePerMillionTokens: numberOr(pick(embeddingRaw, 'pricePerMillionTokens', 0.01), 0.01),
    maxRetries: numberOr(pick(embeddingRaw, 'maxRetries', 3), 3),
    timeoutMs: numberOr(pick(embeddingRaw, 'timeoutMs', 30000), 30000),
    ...overrides,
  }
  return {
    dbPath: String(pick(config, 'dbPath', '')),
    lance: {
      enabled: pick(lanceRaw, 'enabled', true) !== false,
      dataDir: String(pick(lanceRaw, 'dataDir', '')),
      index: {
        minRows: numberOr(pick(indexRaw, 'minRows', 100000), 100000),
        distanceType: String(pick(indexRaw, 'distanceType', 'cosine')),
        numPartitions: numberOr(pick(indexRaw, 'numPartitions', 0), 0),
        numSubVectors: numberOr(pick(indexRaw, 'numSubVectors', 0), 0),
      },
      oversampleFactor: numberOr(pick(lanceRaw, 'oversampleFactor', 10), 10),
      refineFactor: numberOr(pick(lanceRaw, 'refineFactor', 5), 5),
    },
    embedding,
    import: {
      maxFileBytes: numberOr(pick(importRaw, 'maxFileBytes', 1.5 * 1024 * 1024 * 1024), 1.5 * 1024 * 1024 * 1024),
      batchSize: numberOr(pick(importRaw, 'batchSize', 5000), 5000),
    },
    chunk: {
      maxChars: numberOr(pick(chunkRaw, 'maxChars', 600), 600),
      windowChars: numberOr(pick(chunkRaw, 'windowChars', 500), 500),
      overlapRatio: numberOr(pick(chunkRaw, 'overlapRatio', 0.15), 0.15),
      context: String(pick(chunkRaw, 'context', 'none')),
    },
    search: {
      mode: String(pick(searchRaw, 'mode', 'hybrid')),
      rrfK: numberOr(pick(searchRaw, 'rrfK', 60), 60),
      semanticWeight: numberOr(pick(searchRaw, 'semanticWeight', 1.0), 1.0),
      keywordWeight: numberOr(pick(searchRaw, 'keywordWeight', 0.8), 0.8),
      exactWeight: numberOr(pick(searchRaw, 'exactWeight', 1.0), 1.0),
    },
    toolDefaults: {
      topK: numberOr(pick(toolRaw, 'topK', 10), 10),
      before: numberOr(pick(toolRaw, 'before', 3), 3),
      after: numberOr(pick(toolRaw, 'after', 5), 5),
      contextBefore: numberOr(pick(toolRaw, 'contextBefore', 10), 10),
      contextAfter: numberOr(pick(toolRaw, 'contextAfter', 20), 20),
    },
  }
}

function validateSettingsPatch(patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new AppError('invalid_settings', 'settings payload must be an object', 400)
  }
  const allowed = new Set([...EMBEDDING_FIELDS, 'apiKey'])
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) {
      throw new AppError('invalid_settings', `unknown setting: ${key}`, 400)
    }
  }
  const updates = {}
  for (const field of EMBEDDING_FIELDS) {
    if (!Object.hasOwn(patch, field)) continue
    const value = patch[field]
    if (field === 'baseUrl') {
      if (typeof value !== 'string' || value.trim() === '') {
        throw new AppError('invalid_settings', 'baseUrl must be a non-empty URL', 400)
      }
      let url
      try {
        url = new URL(value.trim())
      } catch {
        throw new AppError('invalid_settings', 'baseUrl is not a valid URL', 400)
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new AppError('invalid_settings', 'baseUrl must use http or https', 400)
      }
      updates.baseUrl = value.trim()
    } else if (field === 'model') {
      if (typeof value !== 'string' || value.trim() === '') {
        throw new AppError('invalid_settings', 'model must be a non-empty string', 400)
      }
      updates.model = value.trim()
    } else if (field === 'queryInstruction') {
      if (typeof value !== 'string') {
        throw new AppError('invalid_settings', 'queryInstruction must be a string', 400)
      }
      if (value.length > 4000) {
        throw new AppError('invalid_settings', 'queryInstruction is too long', 400)
      }
      updates.queryInstruction = value
    } else {
      const number = Number(value)
      const ranges = {
        dimensions: [1, 8192],
        batchSize: [1, 2048],
        maxTokensPerRequest: [1, 300000],
        concurrency: [1, MAX_EMBEDDING_CONCURRENCY],
        pricePerMillionTokens: [0, 1000],
        maxRetries: [0, 10],
        timeoutMs: [1, 600000],
      }
      const [min, max] = ranges[field]
      if (!Number.isFinite(number) || number < min || number > max) {
        throw new AppError('invalid_settings', `${field} must be between ${min} and ${max}`, 400)
      }
      updates[field] = field === 'dimensions' || field === 'batchSize' ||
        field === 'maxTokensPerRequest' || field === 'concurrency' ||
        field === 'maxRetries' || field === 'timeoutMs'
        ? Math.trunc(number)
        : number
    }
  }
  return updates
}

function safeMessage(error, secret) {
  const message = String(error?.message ?? error)
  if (typeof secret === 'string' && secret !== '') return message.replaceAll(secret, '***')
  return message
}

const TOOL_SEARCH_MODES = new Set(['semantic', 'keyword', 'exact', 'hybrid'])

function clampInt(value, fallback, min, max) {
  const number = Number(value)
  if (value === undefined || value === null || value === '' || !Number.isFinite(number)) {
    return Math.min(max, Math.max(min, Math.trunc(fallback)))
  }
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function toUnixSeconds(value) {
  // The archive stores Telegram's date_unixtime in seconds. Accept
  // millisecond timestamps as a convenience for agents, but normalize to
  // seconds before they reach SQLite/LanceDB filters.
  return Math.abs(value) >= 1e11 ? Math.floor(value / 1000) : Math.trunc(value)
}

function parseDateArgument(value, name, endOfDay) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new AppError('invalid_tool_args', `${name} must be ISO-8601 or Unix seconds`, 400)
    }
    return toUnixSeconds(value)
  }
  if (typeof value !== 'string') {
    throw new AppError('invalid_tool_args', `${name} must be ISO-8601 or Unix seconds`, 400)
  }
  const text = value.trim()
  if (text === '') return null
  let parsedMilliseconds
  if (/^\d+$/.test(text)) {
    const numeric = Number(text)
    if (!Number.isFinite(numeric)) {
      throw new AppError('invalid_tool_args', `${name} is not a valid Unix timestamp`, 400)
    }
    return toUnixSeconds(numeric)
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const suffix = endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z'
    parsedMilliseconds = Date.parse(`${text}${suffix}`)
  } else {
    parsedMilliseconds = Date.parse(text)
  }
  if (!Number.isFinite(parsedMilliseconds)) {
    throw new AppError(
      'invalid_tool_args',
      `${name} is not a valid ISO-8601 date or Unix timestamp: ${JSON.stringify(value)}`,
      400,
    )
  }
  return Math.floor(parsedMilliseconds / 1000)
}

function mapToolSearchError(error, secret) {
  if (error instanceof AppError) return error
  const message = safeMessage(error, secret)
  if (/unknown chat/i.test(message)) {
    return new AppError('chat_not_found', message, 404)
  }
  if (/message \d+ not found/i.test(message)) {
    return new AppError('message_not_found', message, 404)
  }
  if (/no vectors yet|no vectors/i.test(message)) {
    return new AppError('chat_not_indexed', message, 409)
  }
  if (/embedding model mismatch/i.test(message)) {
    return new AppError('embedding_model_mismatch', message, 409)
  }
  if (/dimension mismatch/i.test(message)) {
    return new AppError('embedding_dimensions_mismatch', message, 409)
  }
  if (/table .*missing|LanceDB table .*missing/i.test(message)) {
    return new AppError('vector_index_missing', message, 409)
  }
  if (/LanceDB store is not available|LanceDB unavailable|vector index/i.test(message)) {
    return new AppError('lance_unavailable', message, 503)
  }
  if (/embedding client is not configured/i.test(message)) {
    return new AppError('api_key_missing', message, 400)
  }
  if (/^embedding |embedQuery|embedding request|embedding response/i.test(message)) {
    return new AppError('embedding_failed', message, 502)
  }
  return new AppError('search_failed', message, 500)
}

export class TelegramArchiveService {
  /**
   * @param {{
   *   ctx?: object,
   *   config?: object,
   *   env?: Record<string, string | undefined>,
   *   credentials?: object,
   *   configEditor?: object,
   *   entry?: object,
   *   fetchImpl?: typeof fetch,
   *   sleepImpl?: (ms:number) => Promise<void>,
   *   now?: () => number,
   *   maxJobs?: number,
   * }} [options]
   */
  constructor(options = {}) {
    this.ctx = options.ctx ?? null
    this.config = options.config ?? {}
    const profileDir = this.ctx?.profileContext?.dir
    this.env = options.env ?? (
      typeof profileDir === 'string' && profileDir !== ''
        ? { ...process.env, DSH_PROFILE_DIR: profileDir }
        : process.env
    )
    this.fetchImpl = options.fetchImpl
    this.sleepImpl = options.sleepImpl
    this.credentials = options.credentials ?? this.ctx?.get?.('credentials') ?? this.ctx?.credentials ?? null
    this.configEditor = options.configEditor ?? null
    this.entry = options.entry ?? null
    this.embeddingOverrides = {}
    this.db = null
    this.dbError = null
    this.store = null
    this.storeError = null
    this.tempDir = null
    this.bootstrapError = null
    this.queue = new JobQueue({
      maxJobs: options.maxJobs,
      now: options.now,
    })
    try {
      const config = this.readConfig()
      this.tempDir = resolveTempDir(config, this.env)
      this.store = new LanceStore({ config, env: this.env })
      void cleanupOldUploads(this.tempDir).catch(() => {})
    } catch (error) {
      this.bootstrapError = String(error?.message ?? error)
      this.storeError = this.bootstrapError
    }
  }

  /** Current materialized config, including volatile embedding fields. */
  readConfig() {
    return materializeConfig(this.config, this.embeddingOverrides)
  }

  #getDb() {
    if (this.db !== null) return this.db
    if (this.dbError !== null) {
      throw new AppError('db_unavailable', this.dbError, 503)
    }
    try {
      const dbPath = resolveDbPath(this.readConfig(), this.env)
      this.db = openDatabase(dbPath)
      return this.db
    } catch (error) {
      this.dbError = String(error?.message ?? error)
      throw new AppError('db_unavailable', this.dbError, 503)
    }
  }

  #getStore() {
    if (this.store === null) {
      throw new AppError('lance_unavailable', this.storeError ?? 'LanceDB is not initialized', 503)
    }
    return this.store
  }

  #getConfigEditor() {
    return this.configEditor ?? this.ctx?.get?.('configEditor') ?? null
  }

  #getEntry() {
    return this.entry ?? this.ctx?.fiber?.entry ?? null
  }

  async #readApiKey() {
    if (this.credentials === null || this.credentials === undefined) {
      throw new AppError('credentials_unavailable', 'Credential service is not available', 503)
    }
    if (typeof this.credentials.readRecord !== 'function') {
      throw new AppError('credentials_unavailable', 'Credential service cannot read records', 503)
    }
    const record = await this.credentials.readRecord(EMBEDDING_CREDENTIAL_KEY)
    if (record === undefined || record === null) return null
    if (record.kind !== 'api-key') return null
    if (typeof record.key !== 'string' || record.key.trim() === '') return null
    return record.key.trim()
  }

  async #apiKeyInfo() {
    if (this.credentials === null || this.credentials === undefined) {
      return { configured: false, writable: false, kind: null }
    }
    if (typeof this.credentials.describeRecord !== 'function') {
      return { configured: false, writable: false, kind: null }
    }
    try {
      const info = await this.credentials.describeRecord(EMBEDDING_CREDENTIAL_KEY)
      return {
        configured: Boolean(info?.configured),
        kind: info?.kind ?? null,
        writable: Boolean(info?.writable),
      }
    } catch {
      return { configured: false, writable: false, kind: null }
    }
  }

  async #saveApiKey(value) {
    if (this.credentials === null || this.credentials === undefined) {
      throw new AppError('credentials_unavailable', 'Credential service is not available', 503)
    }
    if (value === null) {
      if (typeof this.credentials.deleteRecord !== 'function') {
        throw new AppError('credentials_unavailable', 'Credential service cannot delete records', 503)
      }
      await this.credentials.deleteRecord(EMBEDDING_CREDENTIAL_KEY)
      return
    }
    if (typeof value !== 'string') {
      throw new AppError('invalid_settings', 'apiKey must be a string or null', 400)
    }
    const key = value.trim()
    if (key === '') {
      throw new AppError('invalid_settings', 'apiKey must not be empty; use null to clear', 400)
    }
    if (/[\u0000-\u001f]/.test(key)) {
      throw new AppError('invalid_settings', 'apiKey contains control characters', 400)
    }
    if (typeof this.credentials.modifyRecord !== 'function') {
      throw new AppError('credentials_unavailable', 'Credential service cannot write records', 503)
    }
    await this.credentials.modifyRecord(EMBEDDING_CREDENTIAL_KEY, async () => ({
      kind: 'api-key',
      key,
    }))
  }

  async #embeddingRuntime({ requireKey = true } = {}) {
    const config = this.readConfig()
    if (config.lance.enabled === false) {
      return { config, embeddingClient: null, store: null, apiKey: null }
    }
    const apiKey = await this.#readApiKey()
    if (apiKey === null) {
      if (requireKey) {
        throw new AppError(
          'api_key_missing',
          'Embedding API key is not configured. Save it in the archive settings first.',
          400,
        )
      }
      return { config, embeddingClient: null, store: null, apiKey: null }
    }
    const embeddingClient = createEmbeddingClient({
      ...config.embedding,
      apiKey,
      fetchImpl: this.fetchImpl,
      sleepImpl: this.sleepImpl,
    })
    const store = this.#getStore()
    const status = await store.checkStatus()
    if (status.state !== 'ok') {
      throw new AppError('lance_unavailable', status.error ?? 'LanceDB unavailable', 503)
    }
    return { config, embeddingClient, store, apiKey }
  }

  /** Verify that import prerequisites are met before consuming an upload body. */
  async assertImportReady() {
    await this.#embeddingRuntime({ requireKey: true })
    this.#getDb()
    return { ok: true }
  }

  /** Limits and temp location for a streaming upload route. */
  getUploadOptions() {
    const config = this.readConfig()
    const tempDir = this.tempDir ?? resolveTempDir(config, this.env)
    return {
      tempDir,
      maxBytes: config.import.maxFileBytes,
      config,
      env: this.env,
    }
  }

  /** Parse an export file and list its chat sources without writing to SQLite. */
  async peekFile(filePath) {
    const data = await parseUploadedJson(filePath)
    const sources = peek(data)
    const db = this.#getDb()
    const existing = db.prepare(
      'SELECT mnemonic FROM chats WHERE tg_id = ? AND COALESCE(topic_id, 0) = COALESCE(?, 0)',
    )
    return sources.map((source) => {
      const row = source.tgId === null ? undefined : existing.get(source.tgId, source.topicId)
      return {
        ...source,
        suggestedMnemonic: slugifyMnemonic(source.name),
        existingMnemonic: row?.mnemonic ?? null,
      }
    })
  }

  /** List imported chats together with LanceDB status. */
  async listChats() {
    const db = this.#getDb()
    const rows = db.prepare(
      'SELECT id, mnemonic, tg_id, title, type, topic_id, message_count, first_date, last_date, ' +
        'imported_at, updated_at, dim, embedding_model, chunker_version FROM chats ORDER BY last_date DESC, id DESC',
    ).all()
    let lanceStatus = { state: 'uninitialized', error: null }
    let store = this.store
    if (store === null) {
      lanceStatus = { state: 'error', error: this.storeError ?? 'LanceDB is not initialized' }
    } else {
      try {
        lanceStatus = await store.checkStatus()
      } catch (error) {
        lanceStatus = { state: 'error', error: String(error?.message ?? error) }
      }
    }
    const chats = []
    for (const row of rows) {
      let index
      if (store === null || lanceStatus.state !== 'ok') {
        index = {
          error: lanceStatus.error ?? 'LanceDB unavailable',
          tableExists: false,
          indexExists: false,
          rows: 0,
          numIndexedRows: 0,
          numUnindexedRows: 0,
        }
      } else {
        try {
          const status = await store.indexStatus(row.id)
          index = {
            tableExists: status.tableExists,
            indexExists: status.indexExists,
            indexType: status.indexType,
            rows: status.rows,
            numIndexedRows: status.numIndexedRows,
            numUnindexedRows: status.numUnindexedRows,
            distanceType: status.distanceType,
          }
        } catch (error) {
          index = {
            error: String(error?.message ?? error),
            tableExists: false,
            indexExists: false,
            rows: 0,
            numIndexedRows: 0,
            numUnindexedRows: 0,
          }
        }
      }
      chats.push({
        id: Number(row.id),
        mnemonic: row.mnemonic,
        tgId: row.tg_id === null ? null : Number(row.tg_id),
        title: row.title,
        type: row.type ?? null,
        topicId: row.topic_id === null ? null : Number(row.topic_id),
        messageCount: Number(row.message_count ?? 0),
        firstDate: row.first_date === null ? null : Number(row.first_date),
        lastDate: row.last_date === null ? null : Number(row.last_date),
        importedAt: row.imported_at === null ? null : Number(row.imported_at),
        updatedAt: row.updated_at === null ? null : Number(row.updated_at),
        dim: Number(row.dim ?? 0),
        embeddingModel: row.embedding_model ?? null,
        chunkerVersion: row.chunker_version ?? null,
        index,
      })
    }
    return { chats, lance: { state: lanceStatus.state, error: lanceStatus.error ?? null } }
  }

  async getSettings() {
    const config = this.readConfig()
    const settings = {}
    for (const field of EMBEDDING_FIELDS) settings[field] = config.embedding[field]
    return {
      settings,
      apiKey: await this.#apiKeyInfo(),
    }
  }

  /**
   * Persist embedding settings. Ordinary config fields are volatile, so the
   * plugin keeps running; the API key is stored as a credential record.
   */
  async updateSettings(patch) {
    const updates = validateSettingsPatch(patch)
    if (Object.keys(updates).length > 0) {
      const editor = this.#getConfigEditor()
      const entry = this.#getEntry()
      if (editor === null || editor === undefined || typeof editor.edit !== 'function' || entry === undefined || entry === null) {
        throw new AppError('settings_unavailable', 'Configuration editor is not available in this profile', 503)
      }
      try {
        await editor.edit(entry, (current) => ({
          ...(current ?? {}),
          embedding: {
            ...(current?.embedding ?? {}),
            ...updates,
          },
        }))
      } catch (error) {
        throw new AppError('invalid_settings', safeMessage(error), 400)
      }
      this.embeddingOverrides = { ...this.embeddingOverrides, ...updates }
    }
    if (Object.hasOwn(patch, 'apiKey')) {
      await this.#saveApiKey(patch.apiKey)
    }
    return this.getSettings()
  }

  /** Check the saved embedding endpoint with one query embedding. */
  async checkEmbedding() {
    const config = this.readConfig()
    const apiKey = await this.#readApiKey()
    if (apiKey === null) {
      throw new AppError('api_key_missing', 'Embedding API key is not configured', 400)
    }
    const client = createEmbeddingClient({
      ...config.embedding,
      apiKey,
      fetchImpl: this.fetchImpl,
      sleepImpl: this.sleepImpl,
    })
    const started = Date.now()
    try {
      const vector = await client.embedQuery('ping')
      return {
        model: config.embedding.model,
        dimensions: vector.length,
        latencyMs: Date.now() - started,
      }
    } catch (error) {
      throw new AppError(
        'embedding_check_failed',
        `embedding check failed: ${safeMessage(error, apiKey)}`,
        502,
      )
    }
  }

  /** A compact view of the active job, used to warn tools about a moving index. */
  #indexingInfo() {
    const active = this.queue.list().find(
      (job) => job.status === 'queued' || job.status === 'running',
    )
    if (active === undefined) return { active: false }
    return {
      active: true,
      id: active.id,
      type: active.type,
      status: active.status,
      phase: active.phase,
      processed: active.processed,
      total: active.total,
    }
  }

  /** Resolve a tool chat reference and provide an actionable not-found hint. */
  #chatRowForTool(chat) {
    if (typeof chat !== 'string' || chat.trim() === '') {
      throw new AppError(
        'invalid_tool_args',
        'chat must be a non-empty mnemonic from tg_archive_list_chats',
        400,
      )
    }
    const db = this.#getDb()
    const mnemonic = chat.trim()
    const row = db.prepare('SELECT * FROM chats WHERE mnemonic = ?').get(mnemonic)
    if (row !== undefined) return row
    const available = db.prepare(
      'SELECT mnemonic FROM chats ORDER BY last_date DESC, id DESC LIMIT 20',
    ).all().map((item) => item.mnemonic)
    const hint = available.length === 0
      ? ' No chats are imported yet.'
      : ` Available: ${available.join(', ')}.`
    throw new AppError('chat_not_found', `chat ${JSON.stringify(mnemonic)} does not exist.${hint}`, 404)
  }

  /** Chat list plus the information an agent needs to choose a search mode. */
  async listToolChats() {
    const listed = await this.listChats()
    const settings = await this.getSettings()
    const config = this.readConfig()
    let semanticReason = null
    if (!config.lance.enabled) {
      semanticReason = 'vector search is disabled (lance.enabled=false)'
    } else if (listed.lance.state !== 'ok') {
      semanticReason = `vector index unavailable: ${listed.lance.error ?? listed.lance.state}`
    } else if (!settings.apiKey.configured) {
      semanticReason = 'embedding API key is not configured'
    }
    const modes = ['keyword', 'exact']
    if (semanticReason === null) modes.push('semantic', 'hybrid')
    return {
      chats: listed.chats.map((chat) => ({
        mnemonic: chat.mnemonic,
        title: chat.title,
        type: chat.type,
        topicId: chat.topicId,
        messageCount: chat.messageCount,
        firstDate: chat.firstDate,
        lastDate: chat.lastDate,
        embeddingModel: chat.embeddingModel,
        dim: chat.dim,
        index: chat.index,
      })),
      capabilities: {
        modes,
        semantic: semanticReason === null,
        reason: semanticReason,
        model: config.embedding.model,
        dimensions: config.embedding.dimensions,
      },
      indexing: this.#indexingInfo(),
    }
  }

  /**
   * Verify that semantic/hybrid search can actually run for this chat.
   * Never falls back silently: callers get a stable error code instead.
   */
  async #vectorSearchRuntime(chatRow, config) {
    if (!config.lance.enabled) {
      throw new AppError(
        'lance_unavailable',
        'Vector search is disabled (lance.enabled=false); use mode keyword or exact',
        503,
      )
    }
    const runtime = await this.#embeddingRuntime({ requireKey: true })
    if (Number(chatRow.dim) <= 0 || !chatRow.embedding_model) {
      throw new AppError(
        'chat_not_indexed',
        `chat ${chatRow.mnemonic} has no embeddings yet; import it with an API key or run Re-embed`,
        409,
      )
    }
    if (chatRow.embedding_model !== config.embedding.model) {
      throw new AppError(
        'embedding_model_mismatch',
        `chat ${chatRow.mnemonic} uses ${chatRow.embedding_model}, settings use ${config.embedding.model}; run Re-embed`,
        409,
      )
    }
    if (Number(chatRow.dim) !== Number(config.embedding.dimensions)) {
      throw new AppError(
        'embedding_dimensions_mismatch',
        `chat ${chatRow.mnemonic} has dimension ${chatRow.dim}, settings use ${config.embedding.dimensions}; run Re-embed`,
        409,
      )
    }
    const tableExists = await runtime.store.tableExists(chatRow.id)
    if (!tableExists) {
      throw new AppError(
        'vector_index_missing',
        `vector index for chat ${chatRow.mnemonic} is missing; run Rebuild index`,
        409,
      )
    }
    return runtime
  }

  /** Search one chat through the existing four-layer search implementation. */
  async searchArchive(params = {}) {
    const config = this.readConfig()
    const db = this.#getDb()
    const chatRow = this.#chatRowForTool(params.chat)
    if (typeof params.query !== 'string' || params.query.trim() === '') {
      throw new AppError('invalid_tool_args', 'query must be a non-empty string', 400)
    }
    const query = params.query.trim()
    if (query.length > 4000) {
      throw new AppError('invalid_tool_args', 'query is too long (maximum 4000 characters)', 400)
    }

    let mode
    if (params.mode !== undefined && params.mode !== null) {
      if (typeof params.mode !== 'string' || !TOOL_SEARCH_MODES.has(params.mode)) {
        throw new AppError(
          'invalid_tool_args',
          'mode must be one of: semantic, keyword, exact, hybrid',
          400,
        )
      }
      mode = params.mode
    } else {
      mode = TOOL_SEARCH_MODES.has(config.search.mode) ? config.search.mode : 'hybrid'
    }

    const topK = clampInt(params.topK, config.toolDefaults.topK, 1, 50)
    const before = clampInt(params.before, config.toolDefaults.before, 0, 30)
    const after = clampInt(params.after, config.toolDefaults.after, 0, 30)
    if (params.followReplies !== undefined && params.followReplies !== null &&
      typeof params.followReplies !== 'boolean') {
      throw new AppError('invalid_tool_args', 'followReplies must be a boolean', 400)
    }
    let author = null
    if (params.author !== undefined && params.author !== null) {
      if (typeof params.author !== 'string') {
        throw new AppError('invalid_tool_args', 'author must be a string', 400)
      }
      author = params.author.trim() === '' ? null : params.author.trim()
    }
    let hasMedia = null
    if (params.hasMedia !== undefined && params.hasMedia !== null) {
      if (typeof params.hasMedia !== 'boolean') {
        throw new AppError('invalid_tool_args', 'hasMedia must be a boolean', 400)
      }
      hasMedia = params.hasMedia
    }
    let topicId = null
    if (params.topicId !== undefined && params.topicId !== null) {
      const number = Number(params.topicId)
      if (!Number.isFinite(number) || number < 0) {
        throw new AppError('invalid_tool_args', 'topicId must be a non-negative number', 400)
      }
      topicId = Math.trunc(number)
    }
    const fromDate = parseDateArgument(params.fromDate, 'fromDate', false)
    const toDate = parseDateArgument(params.toDate, 'toDate', true)
    if (fromDate !== null && toDate !== null && fromDate > toDate) {
      throw new AppError('invalid_tool_args', 'fromDate must not be later than toDate', 400)
    }

    let runtime = null
    if (mode === 'semantic' || mode === 'hybrid') {
      runtime = await this.#vectorSearchRuntime(chatRow, config)
    }

    let result
    try {
      result = await searchMessages({
        db,
        store: runtime?.store,
        embeddingClient: runtime?.embeddingClient,
        chat: chatRow.mnemonic,
        query,
        mode,
        topK,
        before,
        after,
        followReplies: params.followReplies !== false,
        author,
        hasMedia,
        fromDate,
        toDate,
        topicId,
        weights: {
          semantic: config.search.semanticWeight,
          keyword: config.search.keywordWeight,
          exact: config.search.exactWeight,
        },
        rrfK: config.search.rrfK,
      })
    } catch (error) {
      throw mapToolSearchError(error, runtime?.apiKey)
    }

    const hits = result.hits.map((hit) => ({
      tgId: hit.tgId,
      date: hit.date,
      author: hit.author,
      topicId: hit.topicId,
      hasMedia: hit.hasMedia,
      mediaType: hit.mediaType,
      replyToMsgId: hit.replyToMsgId,
      text: hit.text,
      fragment: hit.fragment,
      fragmentRange: hit.fragmentRange,
      link: hit.link,
      matchedBy: hit.matchedBy,
      context: hit.context,
      ...(hit.replies === undefined ? {} : { replies: hit.replies }),
    }))
    return {
      chat: result.chat,
      query,
      mode: result.mode,
      weights: result.weights,
      hits,
      layerCounts: result.layerCounts,
      limits: { topK, before, after },
      indexing: this.#indexingInfo(),
    }
  }

  /** Read one message with neighbours and reply chains for an agent tool. */
  async getMessageContext(params = {}) {
    const config = this.readConfig()
    const db = this.#getDb()
    const chatRow = this.#chatRowForTool(params.chat)
    const number = Number(params.msgId)
    if (!Number.isFinite(number) || number <= 0) {
      throw new AppError('invalid_tool_args', 'msgId must be a positive integer', 400)
    }
    const msgId = Math.trunc(number)
    const before = clampInt(params.before, config.toolDefaults.contextBefore, 0, 50)
    const after = clampInt(params.after, config.toolDefaults.contextAfter, 0, 50)
    if (params.followReplies !== undefined && params.followReplies !== null &&
      typeof params.followReplies !== 'boolean') {
      throw new AppError('invalid_tool_args', 'followReplies must be a boolean', 400)
    }
    let result
    try {
      result = readMessageContext({
        db,
        chat: chatRow.mnemonic,
        msgId,
        before,
        after,
        followReplies: params.followReplies !== false,
      })
    } catch (error) {
      throw mapToolSearchError(error)
    }
    return {
      ...result,
      limits: { before, after },
      indexing: this.#indexingInfo(),
    }
  }

  #chatByMnemonic(mnemonic) {
    if (typeof mnemonic !== 'string' || mnemonic.trim() === '') {
      throw new AppError('invalid_settings', 'mnemonic is required', 400)
    }
    const db = this.#getDb()
    const row = db.prepare('SELECT * FROM chats WHERE mnemonic = ?').get(mnemonic)
    if (row === undefined) {
      throw new AppError('chat_not_found', `chat ${JSON.stringify(mnemonic)} does not exist`, 404)
    }
    return row
  }

  /** Queue an import job; the job owns and deletes the uploaded temp file. */
  async enqueueImport({ filePath, chatKey, mnemonic, bytes }) {
    if (typeof filePath !== 'string' || filePath === '') {
      throw new AppError('upload_missing', 'uploaded file is missing', 400)
    }
    const runtime = await this.#embeddingRuntime({ requireKey: true })
    const db = this.#getDb()
    const job = this.queue.enqueue({
      type: 'import',
      meta: { chatKey: chatKey ?? null, mnemonic: mnemonic ?? null, bytes: bytes ?? null },
      run: async ({ signal, progress }) => {
        const data = await parseUploadedJson(filePath)
        return runImport(db, data, {
          config: runtime.config,
          embeddingClient: runtime.embeddingClient,
          lanceStore: runtime.store,
          chatKey,
          mnemonic,
          signal,
          onProgress: (patch) => progress(patch),
        })
      },
    })
    job.addCleanup(() => cleanupUpload(filePath))
    return jobSnapshot(job)
  }

  async enqueueReembed(mnemonic) {
    const chat = this.#chatByMnemonic(mnemonic)
    const runtime = await this.#embeddingRuntime({ requireKey: true })
    const db = this.#getDb()
    const job = this.queue.enqueue({
      type: 'reembed',
      meta: { mnemonic: chat.mnemonic },
      run: async ({ signal, progress }) => reembedChat(db, chat.id, {
        config: runtime.config,
        embeddingClient: runtime.embeddingClient,
        lanceStore: runtime.store,
        signal,
        onProgress: (patch) => progress(patch),
      }),
    })
    return jobSnapshot(job)
  }

  async enqueueRebuild(mnemonic) {
    const chat = this.#chatByMnemonic(mnemonic)
    const config = this.readConfig()
    const store = this.#getStore()
    const status = await store.checkStatus()
    if (status.state !== 'ok') {
      throw new AppError('lance_unavailable', status.error ?? 'LanceDB unavailable', 503)
    }
    const apiKey = await this.#readApiKey().catch(() => null)
    const embeddingClient = apiKey === null
      ? null
      : createEmbeddingClient({
        ...config.embedding,
        apiKey,
        fetchImpl: this.fetchImpl,
        sleepImpl: this.sleepImpl,
      })
    const db = this.#getDb()
    const job = this.queue.enqueue({
      type: 'rebuild',
      meta: { mnemonic: chat.mnemonic },
      run: async ({ progress }) => {
        const result = await rebuildChatIndex(db, chat.id, {
          config,
          embeddingClient,
          lanceStore: store,
          onProgress: (patch) => progress(patch),
        })
        if (!result.rebuilt && result.reason === 'missing-table' && embeddingClient === null) {
          throw new AppError('api_key_missing', 'Embedding API key is required to rebuild a missing table', 400)
        }
        return result
      },
    })
    return jobSnapshot(job)
  }

  async enqueueDelete(mnemonic) {
    const chat = this.#chatByMnemonic(mnemonic)
    const config = this.readConfig()
    const db = this.#getDb()
    const job = this.queue.enqueue({
      type: 'delete',
      meta: { mnemonic: chat.mnemonic },
      run: async () => deleteChat(db, chat.id, {
        config,
        lanceStore: this.store ?? undefined,
      }),
    })
    return jobSnapshot(job)
  }

  /** Newest-first view of the in-memory job queue for the activity bar. */
  listJobs() {
    return this.queue.list().reverse()
  }

  getJob(id) {
    if (typeof id !== 'string' || id === '') {
      throw new AppError('invalid_settings', 'job id is required', 400)
    }
    const job = this.queue.get(id)
    if (job === undefined) throw new AppError('job_not_found', `job ${JSON.stringify(id)} does not exist`, 404)
    return jobSnapshot(job)
  }

  async cancelJob(id) {
    if (typeof id !== 'string' || id === '') {
      throw new AppError('invalid_settings', 'job id is required', 400)
    }
    const job = await this.queue.cancel(id)
    if (job === undefined) throw new AppError('job_not_found', `job ${JSON.stringify(id)} does not exist`, 404)
    return job
  }

  /** Stop running work, close resources and remove pending temp files. */
  async dispose() {
    await this.queue.dispose()
    try {
      this.store?.close()
    } catch {
      // Closing a broken native connection must not block disposal.
    }
    this.store = null
    if (this.db !== null) {
      try {
        this.db.close()
      } catch {
        // SQLite close is best effort during plugin disposal.
      }
      this.db = null
    }
  }
}
