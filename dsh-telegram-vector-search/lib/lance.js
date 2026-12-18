/**
 * LanceDB layer: derived vector index over SQLite messages.
 *
 * One table per chat (`chunks_<chatId>`) stores chunk keys, offsets, filter
 * duplicates and vectors. Chunk text is never stored here; it is reconstructed
 * from SQLite by offsets. The vector index is adaptive: exact scans are the
 * default, IVF_PQ is created only above a configured row threshold.
 */
import * as lancedb from '@lancedb/lancedb'
import { Schema, Field, Int64, Int32, Utf8, Float32, FixedSizeList } from 'apache-arrow'
import { join, resolve } from 'node:path'

/** Name of the vector column and default index name. */
export const VECTOR_COLUMN = 'vector'
export const VECTOR_INDEX_NAME = 'vector_idx'
/** IVF_PQ cannot train on fewer rows; below this count it indexes 0 rows silently. */
export const MIN_INDEX_ROWS = 256

/**
 * Resolve the LanceDB directory. An empty `lance.dataDir` uses the profile
 * data directory next to the SQLite archive.
 * @param {{ lance?: { dataDir?: string } }} config
 * @param {Record<string, string | undefined>} [env]
 */
export function resolveLanceDir(config = {}, env = process.env) {
  const configured = config.lance?.dataDir
  if (typeof configured === 'string' && configured.trim() !== '') return resolve(configured)
  const profileDir = env.DSH_PROFILE_DIR
  if (typeof profileDir !== 'string' || profileDir.trim() === '') {
    throw new Error('lance.dataDir is empty and DSH_PROFILE_DIR is not set')
  }
  return join(profileDir, 'data', 'telegram-chat-archive', 'lance')
}

/** Table name for a chat's chunk table. */
export function chunkTableName(chatId) {
  const id = Number(chatId)
  if (!Number.isInteger(id) || id <= 0) {
    throw new TypeError(`chunkTableName: invalid chat id ${JSON.stringify(chatId)}`)
  }
  return `chunks_${id}`
}

/**
 * Explicit Arrow schema for the chunk table. FixedSizeList<Float32> avoids
 * accidental float64 storage from JS number arrays.
 */
export function chunkSchema(dim) {
  const dimension = Number(dim)
  if (!Number.isInteger(dimension) || dimension <= 0) {
    throw new TypeError(`chunkSchema: invalid vector dimension ${JSON.stringify(dim)}`)
  }
  return new Schema([
    new Field('tg_id', new Int64(), false),
    new Field('chunk_index', new Int32(), false),
    new Field('start_char', new Int32(), false),
    new Field('end_char', new Int32(), false),
    new Field('embed_text_hash', new Utf8(), false),
    new Field('date', new Int64(), false),
    new Field('has_media', new Int32(), false),
    new Field('topic_id', new Int64(), true),
    new Field('author', new Utf8(), true),
    new Field('author_id', new Utf8(), true),
    new Field(VECTOR_COLUMN, new FixedSizeList(dimension, new Field('item', new Float32(), true)), false),
  ])
}

function vectorDimension(schema) {
  const field = schema.fields.find((candidate) => candidate.name === VECTOR_COLUMN)
  if (field === undefined) return null
  const type = field.type
  if (type?.listSize !== undefined) return Number(type.listSize)
  if (type?.children?.[0]?.type?.listSize !== undefined) return Number(type.children[0].type.listSize)
  return null
}

function sqlLiteral(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return `'${String(value).replaceAll("'", "''")}'`
}

function numericIdList(values) {
  const ids = []
  for (const value of values) {
    const number = Number(value)
    if (!Number.isInteger(number)) {
      throw new TypeError(`invalid tg_id in delete list: ${JSON.stringify(value)}`)
    }
    ids.push(number)
  }
  return ids
}

function indexEntry(tableIndex, name) {
  return Array.isArray(tableIndex)
    ? tableIndex.find((entry) => entry?.name === name) ?? null
    : null
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * LanceDB Embedded can report a retryable commit conflict when a rewrite
 * (compaction/add/delete) races with an index commit. The error explicitly
 * asks to retry; all operations we wrap here are idempotent.
 */
async function retryCommit(operation, attempts = 6) {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      const message = String(error?.message ?? error)
      const retryable = /retryable commit conflict|please retry|commit conflict/i.test(message)
      if (!retryable) throw error
      lastError = error
      await sleep(Math.min(1000, 25 * 2 ** attempt))
    }
  }
  throw lastError
}

/**
 * Lazy LanceDB store. All write operations are expected to be serialized by
 * the caller (single writer).
 */
export class LanceStore {
  /**
   * @param {{
   *   dataDir?: string,
   *   config?: { lance?: object },
   *   env?: Record<string, string | undefined>,
   * }} [options]
   */
  constructor(options = {}) {
    const config = options.config ?? {}
    this.config = config
    this.lanceConfig = config.lance ?? {}
    this.dataDir = options.dataDir ?? resolveLanceDir(config, options.env ?? process.env)
    this.enabled = this.lanceConfig.enabled !== false
    this.indexConfig = this.lanceConfig.index ?? {}
    this.indexMinRows = Number.isFinite(Number(this.indexConfig.minRows))
      ? Math.max(0, Math.trunc(Number(this.indexConfig.minRows)))
      : 100000
    this.distanceType = this.indexConfig.distanceType ?? 'cosine'
    this.status = { state: 'uninitialized', error: null }
    this.connection = null
  }

  /** Connect lazily. A failure is recorded in `status` and rethrown. */
  async init() {
    if (!this.enabled) {
      this.status = { state: 'disabled', error: 'LanceDB is disabled in configuration' }
      throw new Error(this.status.error)
    }
    if (this.connection !== null) return this.connection
    try {
      this.connection = await lancedb.connect(this.dataDir)
      this.status = { state: 'ok', error: null }
      return this.connection
    } catch (error) {
      this.status = { state: 'error', error: String(error?.message ?? error) }
      throw new Error(`LanceDB unavailable at ${this.dataDir}: ${this.status.error}`)
    }
  }

  /** Current availability status without throwing. */
  async checkStatus() {
    try {
      await this.init()
      return { ...this.status }
    } catch (error) {
      return { state: 'error', error: String(error?.message ?? error) }
    }
  }

  async tableNames() {
    const connection = await this.init()
    return connection.tableNames()
  }

  async tableExists(chatId) {
    const name = chunkTableName(chatId)
    const names = await this.tableNames()
    return names.includes(name)
  }

  /** Open an existing table, or `null` when it does not exist. */
  async openTable(chatId) {
    const name = chunkTableName(chatId)
    const connection = await this.init()
    if (!(await connection.tableNames()).includes(name)) return null
    return connection.openTable(name)
  }

  /**
   * Open the chat table and, when missing, create it with an explicit schema.
   * @returns {Promise<{ table: import('@lancedb/lancedb').Table, created: boolean }>}
   */
  async ensureTable(chatId, dim) {
    const connection = await this.init()
    const name = chunkTableName(chatId)
    const names = await connection.tableNames()
    if (names.includes(name)) {
      const table = await connection.openTable(name)
      const schema = await table.schema()
      if (dim !== undefined && dim !== null) {
        const actual = vectorDimension(schema)
        if (actual !== null && actual !== Number(dim)) {
          throw new Error(
            `LanceDB table ${name} has vector dimension ${actual}, expected ${Number(dim)}; rebuild the chat`,
          )
        }
      }
      return { table, created: false }
    }
    const table = await connection.createEmptyTable(name, chunkSchema(dim))
    return { table, created: true }
  }

  /** Add chunk rows (keys + vectors) to the chat table. */
  async addChunks(chatId, rows, { dim } = {}) {
    if (!Array.isArray(rows) || rows.length === 0) return { added: 0, created: false }
    const { table, created } = await this.ensureTable(chatId, dim)
    await retryCommit(() => table.add(rows))
    return { added: rows.length, created }
  }

  /**
   * Replace all chunks belonging to the given message ids and add new rows.
   * Deleting by tg_id first guarantees stale chunk_index rows cannot survive
   * when a message becomes shorter.
   */
  async replaceChunks(chatId, tgIds, rows, { dim } = {}) {
    const { table, created } = await this.ensureTable(chatId, dim)
    const ids = numericIdList(tgIds ?? [])
    let deleted = 0
    for (let offset = 0; offset < ids.length; offset += 500) {
      const batch = ids.slice(offset, offset + 500)
      const result = await retryCommit(() => table.delete(`tg_id IN (${batch.join(', ')})`))
      deleted += Number(result?.numDeletedRows ?? result?.deletedRows ?? 0)
    }
    if (Array.isArray(rows) && rows.length > 0) await retryCommit(() => table.add(rows))
    return { deleted, added: Array.isArray(rows) ? rows.length : 0, created }
  }

  /**
   * Overwrite the whole chat table (full re-embed / rebuild from SQLite).
   * The previous index is dropped with the table and recreated adaptively.
   */
  async overwriteChunks(chatId, rows, { dim } = {}) {
    const connection = await this.init()
    const name = chunkTableName(chatId)
    const data = Array.isArray(rows) ? rows : []
    await retryCommit(async () => {
      if (data.length === 0) {
        if ((await connection.tableNames()).includes(name)) {
          await connection.dropTable(name)
        }
        await connection.createEmptyTable(name, chunkSchema(dim))
      } else {
        await connection.createTable(name, data, {
          mode: 'overwrite',
          schema: chunkSchema(dim),
        })
      }
    })
    return { rows: data.length }
  }

  async countRows(chatId) {
    const table = await this.openTable(chatId)
    if (table === null) return 0
    return table.countRows()
  }

  /**
   * Create IVF_PQ/cosine adaptively. Below `indexMinRows` (or on an empty
   * table) no index is created and searches stay exact.
   */
  async ensureVectorIndex(chatId, { dim } = {}) {
    if (!this.enabled) return { created: false, reason: 'disabled' }
    const { table } = await this.ensureTable(chatId, dim)
    const rows = await table.countRows()
    if (rows === 0) return { created: false, reason: 'empty', rows }
    const effectiveMinRows = Math.max(this.indexMinRows, MIN_INDEX_ROWS)
    if (rows < effectiveMinRows) {
      return { created: false, reason: 'below-threshold', rows, minRows: effectiveMinRows }
    }
    const indices = await table.listIndices()
    if (indexEntry(indices, VECTOR_INDEX_NAME) !== null) {
      return { created: false, reason: 'exists', rows }
    }
    const config = { distanceType: this.distanceType }
    if (Number.isInteger(this.indexConfig.numPartitions) && this.indexConfig.numPartitions > 0) {
      config.numPartitions = this.indexConfig.numPartitions
    }
    if (Number.isInteger(this.indexConfig.numSubVectors) && this.indexConfig.numSubVectors > 0) {
      config.numSubVectors = this.indexConfig.numSubVectors
    }
    await retryCommit(() => table.createIndex(VECTOR_COLUMN, { config: lancedb.Index.ivfPq(config) }))
    return { created: true, rows, config }
  }

  /** Drop the vector index, if present. Used by repair/rebuild. */
  async dropVectorIndex(chatId) {
    const table = await this.openTable(chatId)
    if (table === null) return { dropped: false, reason: 'missing-table' }
    const indices = await table.listIndices()
    if (indexEntry(indices, VECTOR_INDEX_NAME) === null) {
      return { dropped: false, reason: 'missing-index' }
    }
    await retryCommit(() => table.dropIndex(VECTOR_INDEX_NAME))
    return { dropped: true }
  }

  /**
   * Rebuild the vector index from vectors already present in LanceDB (no API).
   * If the table is missing, the caller must re-embed from SQLite instead.
   */
  async rebuildIndex(chatId, { dim, onProgress } = {}) {
    const table = await this.openTable(chatId)
    if (table === null) return { rebuilt: false, reason: 'missing-table' }
    const rows = await table.countRows()
    if (rows === 0) return { rebuilt: false, reason: 'empty', rows }
    if (typeof onProgress === 'function') onProgress({ phase: 'index', total: rows })
    if (indexEntry(await table.listIndices(), VECTOR_INDEX_NAME) !== null) {
      await retryCommit(() => table.dropIndex(VECTOR_INDEX_NAME))
    }
    const result = await this.ensureVectorIndex(chatId, { dim })
    if (typeof onProgress === 'function') onProgress({ phase: 'optimize', total: rows })
    // Re-open the table: the handle obtained before dropIndex/createIndex sees
    // the old version and can win a commit-conflict race with the new index.
    await this.optimize(chatId)
    return { rebuilt: result.created, rows, ...result }
  }

  /** Compaction + cleanup + index update for newly added rows. */
  async optimize(chatId) {
    const exists = await this.tableExists(chatId)
    if (!exists) return { optimized: false, reason: 'missing-table' }
    const stats = await retryCommit(async () => {
      const table = await this.openTable(chatId)
      return table.optimize()
    })
    return { optimized: true, stats }
  }

  /** Index/table status used by reconciliation and the UI. */
  async indexStatus(chatId) {
    const table = await this.openTable(chatId)
    if (table === null) {
      return {
        tableExists: false,
        rows: 0,
        indexExists: false,
        indexName: VECTOR_INDEX_NAME,
        indexType: null,
        numIndexedRows: 0,
        numUnindexedRows: 0,
        distanceType: null,
      }
    }
    const rows = await table.countRows()
    const indices = await table.listIndices()
    const entry = indexEntry(indices, VECTOR_INDEX_NAME)
    let stats = null
    if (entry !== null) {
      try {
        stats = await table.indexStats(VECTOR_INDEX_NAME)
      } catch {
        stats = null
      }
    }
    return {
      tableExists: true,
      rows,
      indexExists: entry !== null,
      indexName: VECTOR_INDEX_NAME,
      indexType: stats?.indexType ?? entry?.indexType ?? null,
      numIndexedRows: Number(stats?.numIndexedRows ?? entry?.numIndexedRows ?? 0),
      numUnindexedRows: Number(stats?.numUnindexedRows ?? entry?.numUnindexedRows ?? 0),
      distanceType: stats?.distanceType ?? null,
    }
  }

  /** Count duplicate (tg_id, chunk_index) pairs, streaming through keys. */
  async findDuplicateKeys(chatId) {
    const table = await this.openTable(chatId)
    if (table === null) return { checked: false, duplicates: [] }
    const seen = new Set()
    const duplicates = []
    const rows = await table.query().select(['tg_id', 'chunk_index']).toArray()
    for (const row of rows) {
      const key = `${row.tg_id}:${row.chunk_index}`
      if (seen.has(key)) {
        if (duplicates.length < 20) duplicates.push(key)
      } else {
        seen.add(key)
      }
    }
    return { checked: true, duplicates }
  }

  /**
   * Compare LanceDB with SQLite expectations.
   * @param {{ expectedRows?: number, dim?: number, checkDuplicates?: boolean }} [options]
   */
  async reconcile(chatId, options = {}) {
    const problems = []
    const status = await this.indexStatus(chatId)
    if (!status.tableExists) {
      if ((options.expectedRows ?? 0) > 0) problems.push('missing-table')
      return { ok: problems.length === 0, status, problems }
    }
    if (options.expectedRows !== undefined && status.rows !== options.expectedRows) {
      problems.push(`row-mismatch:${status.rows}!=${options.expectedRows}`)
    }
    if (status.indexExists && status.numIndexedRows + status.numUnindexedRows !== status.rows) {
      problems.push(
        `index-coverage:${status.numIndexedRows}+${status.numUnindexedRows}!=${status.rows}`,
      )
    }
    if (status.indexExists && status.rows > 0 && status.numIndexedRows === 0) {
      problems.push('index-empty')
    }
    if (options.dim !== undefined && options.dim !== null) {
      const table = await this.openTable(chatId)
      const schema = await table.schema()
      const actual = vectorDimension(schema)
      if (actual !== null && actual !== Number(options.dim)) {
        problems.push(`dim-mismatch:${actual}!=${Number(options.dim)}`)
      }
    }
    if (options.checkDuplicates !== false) {
      const { duplicates } = await this.findDuplicateKeys(chatId)
      if (duplicates.length > 0) problems.push(`duplicate-keys:${duplicates.length}`)
    }
    return { ok: problems.length === 0, status, problems }
  }

  /** Drop a chat's table. */
  async dropTable(chatId) {
    const connection = await this.init()
    const name = chunkTableName(chatId)
    if (!(await connection.tableNames()).includes(name)) {
      return { dropped: false, reason: 'missing-table' }
    }
    await retryCommit(() => connection.dropTable(name))
    return { dropped: true }
  }

  /** Close the LanceDB connection (safe to call repeatedly). */
  close() {
    try {
      this.connection?.close()
    } finally {
      this.connection = null
    }
  }
}

/** Exported for tests and diagnostics. */
export const _internal = { sqlLiteral, numericIdList, indexEntry, vectorDimension }
