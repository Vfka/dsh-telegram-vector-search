/**
 * Import pipeline for Telegram exports.
 *
 * Stage 2: writes chats, messages, and FTS rows into SQLite. No embeddings,
 * no LanceDB, and no HTTP routes are involved here. The pipeline is async and
 * yields between batches so an AbortSignal can stop it between transactions.
 */
import { createHash } from 'node:crypto'
import { transaction } from './db.js'
import {
  chunkText,
  buildEmbedText,
  chunkerVersion,
  embedContextVersion,
  normalizeContext,
} from './chunk.js'
import { createEmbeddingClient } from './embed.js'
import { LanceStore } from './lance.js'
import { normalizeMessages, selectChatSource } from './parse.js'

export { peek } from './parse.js'

const TRANSLITERATION = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i',
  й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
  у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y',
  ь: '', э: 'e', ю: 'yu', я: 'ya',
  і: 'i', ї: 'yi', є: 'ye', ґ: 'g', ў: 'u',
}

/**
 * Turn a chat title into a URL- and tool-friendly mnemonic:
 * transliteration, lowercase, dashes, trimmed to 64 characters.
 * @param {string} value
 */
export function slugifyMnemonic(value) {
  const input = typeof value === 'string' ? value.toLowerCase() : ''
  let out = ''
  for (const character of input) {
    out += TRANSLITERATION[character] ?? character
  }
  out = out.normalize('NFKD').replace(/\p{Diacritic}/gu, '')
  out = out.replace(/[^a-z0-9]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  if (out.length > 64) out = out.slice(0, 64).replace(/-+$/g, '')
  return out === '' ? 'chat' : out
}

function findChatBySource(db, tgId, topicId) {
  if (tgId === null) return undefined
  return db.prepare(
    'SELECT id, mnemonic, title FROM chats ' +
      'WHERE tg_id = ? AND COALESCE(topic_id, 0) = COALESCE(?, 0)',
  ).get(tgId, topicId)
}

function uniqueMnemonic(db, base) {
  let candidate = base
  let suffix = 2
  while (db.prepare('SELECT 1 AS ok FROM chats WHERE mnemonic = ?').get(candidate) !== undefined) {
    const tail = `-${suffix}`
    const room = Math.max(1, 64 - tail.length)
    candidate = `${base.slice(0, room)}${tail}`
    suffix += 1
  }
  return candidate
}

function ensureChat(db, source, chatTopicId, options, timestamp) {
  if (source.tgId !== null) {
    const existing = findChatBySource(db, source.tgId, chatTopicId)
    if (existing !== undefined) {
      db.prepare(
        'UPDATE chats SET title = ?, type = ?, updated_at = ?, source_path = COALESCE(?, source_path) WHERE id = ?',
      ).run(source.name || existing.title, source.type ?? null, timestamp,
        options.sourcePath ?? null, existing.id)
      return { id: Number(existing.id), mnemonic: existing.mnemonic, topicId: chatTopicId, created: false }
    }
  }

  const explicit = typeof options.mnemonic === 'string' && options.mnemonic.trim() !== ''
    ? slugifyMnemonic(options.mnemonic)
    : null
  const base = explicit ?? slugifyMnemonic(source.name)
  const mnemonic = uniqueMnemonic(db, base)
  const info = db.prepare(
    'INSERT INTO chats (mnemonic, tg_id, title, type, topic_id, dim, embedding_model, ' +
      'message_count, first_date, last_date, imported_at, updated_at, source_path, meta) ' +
      'VALUES (?, ?, ?, ?, ?, 0, NULL, 0, NULL, NULL, ?, ?, ?, NULL)',
  ).run(mnemonic, source.tgId, source.name || mnemonic, source.type ?? null, chatTopicId,
    timestamp, timestamp, options.sourcePath ?? null)
  return { id: Number(info.lastInsertRowid), mnemonic, topicId: chatTopicId, created: true }
}

function finalizeRun(db, runId, chatId, status, phase, counts, error, timestamp) {
  const embedded = counts.embedded ?? 0
  const tokens = counts.tokens ?? 0
  const costUsd = counts.costUsd ?? 0
  const chunkVersion = counts.chunkerVersion ?? null
  const stats = transaction(db, () => {
    const stats = db.prepare(
      'SELECT COUNT(*) AS messageCount, MIN(date) AS firstDate, MAX(date) AS lastDate ' +
        'FROM messages WHERE chat_id = ?',
    ).get(chatId)
    db.prepare(
      'UPDATE chats SET message_count = ?, first_date = ?, last_date = ?, updated_at = ?, ' +
        'chunker_version = COALESCE(?, chunker_version) WHERE id = ?',
    ).run(stats.messageCount, stats.firstDate ?? null, stats.lastDate ?? null, timestamp, chunkVersion, chatId)
    db.prepare(
      'UPDATE import_runs SET finished_at = ?, status = ?, phase = ?, added = ?, updated = ?, ' +
        'skipped = ?, embedded = ?, tokens = ?, cost_usd = ?, error = ?, summary = ? WHERE id = ?',
    ).run(
      timestamp, status, phase, counts.added, counts.updated, counts.skipped,
      embedded, tokens, costUsd,
      error === null ? null : String(error.message ?? error),
      JSON.stringify({
        messageCount: stats.messageCount,
        firstDate: stats.firstDate ?? null,
        lastDate: stats.lastDate ?? null,
        added: counts.added,
        updated: counts.updated,
        skipped: counts.skipped,
        embedded,
        tokens,
        costUsd,
      }),
      runId,
    )
    return stats
  })
  return stats
}

function hashText(text) {
  return createHash('sha256').update(text).digest('hex')
}

function resolveEmbeddingClient(options, config) {
  if (options.embeddingClient !== undefined) return options.embeddingClient
  if (options.skipEmbeddings === true) return null
  const embeddingConfig = config.embedding ?? {}
  const apiKey = options.apiKey ?? embeddingConfig.apiKey
  if (typeof apiKey !== 'string' || apiKey.trim() === '') return null
  return createEmbeddingClient({
    ...embeddingConfig,
    apiKey,
    fetchImpl: options.fetchImpl,
    sleepImpl: options.sleepImpl,
  })
}

function resolveLanceStore(options, config) {
  if (options.lanceStore !== undefined) return options.lanceStore
  return new LanceStore({
    config,
    ...(typeof options.lanceDir === 'string' && options.lanceDir !== ''
      ? { dataDir: options.lanceDir }
      : {}),
    env: options.env,
  })
}

function embeddingProfile(client, config) {
  const embeddingConfig = config.embedding ?? {}
  const model = client?.config?.model ?? embeddingConfig.model ?? 'qwen/qwen3-embedding-8b'
  const configured = Number(client?.config?.dimensions ?? embeddingConfig.dimensions ?? 0)
  const configuredDim = Number.isInteger(configured) && configured > 0 ? configured : null
  const price = Number(embeddingConfig.pricePerMillionTokens ?? 0)
  return {
    model,
    configuredDim,
    pricePerMillionTokens: Number.isFinite(price) && price >= 0 ? price : 0,
  }
}

function chunksForMessage(message, { chunkConfig, chatTitle, context, previousText }) {
  if (message.type === 'service') return []
  if (typeof message.text !== 'string' || message.text.trim() === '') return []
  return chunkText(message.text, chunkConfig).map((chunk) => {
    const embedText = buildEmbedText(chunk.text, {
      context,
      chatTitle,
      author: message.author,
      previousText,
    })
    return {
      chunkIndex: chunk.chunkIndex,
      startChar: chunk.startChar,
      endChar: chunk.endChar,
      embedText,
      embedTextHash: hashText(embedText),
    }
  })
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Embed chunks of the selected messages and write them into LanceDB.
 * Returns usage counters; throws on any error (SQLite remains consistent).
 */
async function runEmbeddingPhase(db, store, client, chat, options) {
  const {
    config,
    chunkConfig,
    fullReembed,
    dirtyIds,
    signal,
    onProgress,
  } = options
  const profile = embeddingProfile(client, config)
  const currentVersion = chunkerVersion(chunkConfig)
  const context = normalizeContext(chunkConfig.context)
  const messageBatchSize = Math.max(
    1,
    Math.min(5000, Math.trunc(Number(config.embedding?.messageBatchSize ?? 500))),
  )
  let dim = profile.configuredDim ?? (Number(chat.dim) > 0 ? Number(chat.dim) : null)

  const totalMessages = fullReembed
    ? Number(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chat.id).n)
    : (dirtyIds?.length ?? 0)

  if (fullReembed && dim === null && totalMessages > 0) {
    throw new Error('embedding.dimensions must be configured or chat.dim must be known before re-embedding')
  }

  let processed = 0
  let embedded = 0
  let tokens = 0
  let requests = 0

  if (fullReembed) {
    if (totalMessages === 0) {
      await store.dropTable(chat.id)
      db.prepare(
        'UPDATE chats SET dim = ?, embedding_model = ?, chunker_version = ? WHERE id = ?',
      ).run(dim ?? 0, profile.model, currentVersion, chat.id)
      return {
        embedded,
        tokens,
        requests,
        dim,
        model: profile.model,
        chunkerVersion: currentVersion,
        total: 0,
        index: await store.indexStatus(chat.id),
      }
    }
    await store.overwriteChunks(chat.id, [], { dim })
  }

  if (totalMessages === 0) {
    if (dim !== null) await store.ensureVectorIndex(chat.id, { dim })
    await store.optimize(chat.id)
    return {
      embedded,
      tokens,
      requests,
      dim,
      model: profile.model,
      chunkerVersion: currentVersion,
      total: 0,
      index: await store.indexStatus(chat.id),
    }
  }

  const fields = 'tg_id, type, date, author, author_id, text, has_media, topic_id'
  const previousStatement = db.prepare(
    'SELECT text FROM messages WHERE chat_id = ? AND ' +
      '(date < ? OR (date = ? AND tg_id < ?)) ORDER BY date DESC, tg_id DESC LIMIT 1',
  )

  function buildRows(items) {
    const chunkRecords = []
    for (const item of items) {
      let previousText = item.previousText
      if (!fullReembed && context === 'chat-prev') {
        const previous = previousStatement.get(
          chat.id, item.message.date, item.message.date, item.message.tg_id,
        )
        previousText = previous?.text ?? null
      }
      const chunks = chunksForMessage(item.message, {
        chunkConfig,
        chatTitle: chat.title,
        context,
        previousText,
      })
      for (const chunk of chunks) {
        chunkRecords.push({
          message: item.message,
          ...chunk,
        })
      }
    }
    return chunkRecords
  }

  async function processItems(items) {
    if (signal?.aborted) {
      const error = new Error('import cancelled')
      error.code = 'ABORTED'
      throw error
    }
    const tgIds = items.map((item) => Number(item.message.tg_id))
    const chunkRecords = buildRows(items)
    let result = null
    if (chunkRecords.length > 0) {
      result = await client.embedTexts(
        chunkRecords.map((chunk) => chunk.embedText),
        { signal },
      )
      if (!Array.isArray(result.vectors) || result.vectors.length !== chunkRecords.length) {
        throw new Error('embedding client returned an unexpected number of vectors')
      }
    }
    const rows = chunkRecords.map((chunk, index) => {
      const vector = result.vectors[index]
      if (!Array.isArray(vector) || vector.length === 0) {
        throw new Error('embedding client returned an empty vector')
      }
      if (dim === null) dim = vector.length
      if (vector.length !== dim) {
        throw new Error(`embedding dimension mismatch: expected ${dim}, got ${vector.length}`)
      }
      const message = chunk.message
      return {
        tg_id: Number(message.tg_id),
        chunk_index: chunk.chunkIndex,
        start_char: chunk.startChar,
        end_char: chunk.endChar,
        embed_text_hash: chunk.embedTextHash,
        date: Number(message.date),
        has_media: message.has_media ? 1 : 0,
        topic_id: message.topic_id === null || message.topic_id === undefined
          ? null
          : Number(message.topic_id),
        author: message.author ?? null,
        author_id: message.author_id ?? null,
        vector,
      }
    })
    await store.replaceChunks(chat.id, tgIds, rows, { dim })
    processed += items.length
    embedded += rows.length
    tokens += Number(result?.totalTokens ?? 0)
    requests += Number(result?.requests ?? 0)
    if (typeof onProgress === 'function') {
      onProgress({
        phase: 'embed',
        processed,
        total: totalMessages,
        embedded,
        tokens,
      })
    }
    await yieldToEventLoop()
  }

  if (fullReembed) {
    const statement = db.prepare(
      `SELECT ${fields} FROM messages WHERE chat_id = ? ORDER BY date ASC, tg_id ASC`,
    )
    let batch = []
    let previousText = null
    for (const message of statement.iterate(chat.id)) {
      batch.push({ message, previousText })
      if (typeof message.text === 'string' && message.text !== '') previousText = message.text
      if (batch.length >= messageBatchSize) {
        await processItems(batch)
        batch = []
      }
    }
    if (batch.length > 0) await processItems(batch)
  } else {
    const ids = dirtyIds ?? []
    for (let offset = 0; offset < ids.length; offset += messageBatchSize) {
      const slice = ids.slice(offset, offset + messageBatchSize)
      if (signal?.aborted) {
        const error = new Error('import cancelled')
        error.code = 'ABORTED'
        throw error
      }
      const placeholders = slice.map(() => '?').join(', ')
      const rows = db.prepare(
        `SELECT ${fields} FROM messages WHERE chat_id = ? AND tg_id IN (${placeholders}) ` +
          'ORDER BY date ASC, tg_id ASC',
      ).all(chat.id, ...slice)
      if (rows.length > 0) await processItems(rows.map((message) => ({ message, previousText: null })))
    }
  }

  const costUsd = (tokens * profile.pricePerMillionTokens) / 1_000_000
  db.prepare(
    'UPDATE chats SET dim = ?, embedding_model = ?, chunker_version = ? WHERE id = ?',
  ).run(dim, profile.model, currentVersion, chat.id)
  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('chunker_version', ?) " +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(currentVersion)
  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('embed_context_version', ?) " +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(embedContextVersion(chunkConfig))

  if (typeof onProgress === 'function') onProgress({ phase: 'index' })
  if (dim !== null) await store.ensureVectorIndex(chat.id, { dim })
  if (typeof onProgress === 'function') onProgress({ phase: 'optimize' })
  await store.optimize(chat.id)

  const expected = Number(db.prepare(
    'SELECT COALESCE(SUM(chunk_count), 0) AS n FROM messages WHERE chat_id = ?',
  ).get(chat.id).n)
  if (typeof onProgress === 'function') onProgress({ phase: 'verify' })
  const reconciliation = await store.reconcile(chat.id, {
    expectedRows: expected,
    dim,
    checkDuplicates: true,
  })
  if (!reconciliation.ok) {
    throw new Error(`LanceDB reconciliation failed: ${reconciliation.problems.join(', ')}`)
  }

  return {
    embedded,
    tokens,
    costUsd,
    requests,
    dim,
    model: profile.model,
    chunkerVersion: currentVersion,
    total: totalMessages,
    index: reconciliation.status,
  }
}

/**
 * Import one chat source from a parsed export into SQLite.
 *
 * Selection/parsing errors are thrown. Errors inside the import loop are
 * recorded on `import_runs` and returned with `status: 'failed'`; batches
 * committed before the error remain. An aborted signal stops between batches
 * with `status: 'cancelled'`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} data parsed export JSON
 * @param {{
 *   chatKey?: string,
 *   mnemonic?: string,
 *   sourcePath?: string,
 *   config?: { import?: { batchSize?: number }, chunk?: object },
 *   batchSize?: number,
 *   signal?: AbortSignal,
 *   onProgress?: (progress: object) => void,
 *   now?: () => number,
 * }} [options]
 */
export async function runImport(db, data, options = {}) {
  const source = selectChatSource(data, options.chatKey)
  const normalized = normalizeMessages(source.messages)
  const config = options.config ?? {}
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? config.import?.batchSize ?? 5000))
  const chunkConfig = options.chunk ?? config.chunk ?? {}
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  const chatTopicId = source.section === 'single' && normalized.singleTopicId !== null
    ? normalized.singleTopicId
    : null
  const chat = ensureChat(db, source, chatTopicId, options, now())
  const runId = Number(db.prepare(
    'INSERT INTO import_runs (chat_id, started_at, status, phase) VALUES (?, ?, ?, ?)',
  ).run(chat.id, now(), 'running', 'import').lastInsertRowid)

  const messages = normalized.messages
  const total = messages.length
  const existingHashes = new Map()
  for (const row of db.prepare('SELECT tg_id, content_hash FROM messages WHERE chat_id = ?').all(chat.id)) {
    existingHashes.set(Number(row.tg_id), row.content_hash)
  }

  const counts = { added: 0, updated: 0, skipped: 0 }
  let indexStatus = null
  let processed = 0
  let status = 'done'
  let error = null
  const dirtyTgIds = new Set()
  const embeddingClient = resolveEmbeddingClient(options, config)
  const embeddingEnabled = embeddingClient !== null &&
    config.lance?.enabled !== false &&
    options.skipEmbeddings !== true
  const currentChunkerVersion = chunkerVersion(chunkConfig)

  const insertMessage = db.prepare(
    'INSERT INTO messages (chat_id, tg_id, type, date, author, author_id, text, text_lc, ' +
      'has_media, media_type, reply_to_msg_id, topic_id, content_hash, raw, chunk_count) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const updateMessage = db.prepare(
    'UPDATE messages SET type = ?, date = ?, author = ?, author_id = ?, text = ?, text_lc = ?, has_media = ?, ' +
      'media_type = ?, reply_to_msg_id = ?, topic_id = ?, content_hash = ?, raw = ?, chunk_count = ? ' +
      'WHERE chat_id = ? AND tg_id = ?',
  )
  const deleteFts = db.prepare('DELETE FROM messages_fts WHERE chat_id = ? AND tg_id = ?')
  const insertFts = db.prepare('INSERT INTO messages_fts (chat_id, tg_id, text) VALUES (?, ?, ?)')

  try {
    for (let offset = 0; offset < messages.length; offset += batchSize) {
      if (options.signal?.aborted) {
        status = 'cancelled'
        break
      }
      const batch = messages.slice(offset, offset + batchSize)
      const batchCounts = { added: 0, updated: 0, skipped: 0 }
      const hashUpdates = []

      transaction(db, () => {
        for (const message of batch) {
          const chunkCount = message.type === 'service' ? 0 : chunkText(message.text, chunkConfig).length
          const indexable = message.type !== 'service' && message.text.trim() !== ''
          const previousHash = existingHashes.get(message.tgId)
          if (previousHash === undefined) {
            insertMessage.run(
              chat.id, message.tgId, message.type, message.date, message.author, message.authorId,
              message.text, message.text.toLowerCase(), message.hasMedia ? 1 : 0, message.mediaType, message.replyToMsgId,
              message.topicId, message.contentHash, message.rawJson, chunkCount,
            )
            if (indexable) insertFts.run(chat.id, message.tgId, message.text)
            batchCounts.added += 1
            hashUpdates.push([message.tgId, message.contentHash])
            dirtyTgIds.add(message.tgId)
          } else if (previousHash !== message.contentHash) {
            updateMessage.run(
              message.type, message.date, message.author, message.authorId, message.text,
              message.text.toLowerCase(), message.hasMedia ? 1 : 0, message.mediaType, message.replyToMsgId, message.topicId,
              message.contentHash, message.rawJson, chunkCount, chat.id, message.tgId,
            )
            deleteFts.run(chat.id, message.tgId)
            if (indexable) insertFts.run(chat.id, message.tgId, message.text)
            batchCounts.updated += 1
            hashUpdates.push([message.tgId, message.contentHash])
            dirtyTgIds.add(message.tgId)
          } else {
            batchCounts.skipped += 1
          }
        }
      })

      for (const [tgId, hash] of hashUpdates) existingHashes.set(tgId, hash)
      counts.added += batchCounts.added
      counts.updated += batchCounts.updated
      counts.skipped += batchCounts.skipped
      processed += batch.length
      if (typeof options.onProgress === 'function') {
        options.onProgress({
          phase: 'import',
          processed,
          total,
          added: counts.added,
          updated: counts.updated,
          skipped: counts.skipped,
          embedded: 0,
        })
      }
      await yieldToEventLoop()
    }
  } catch (caught) {
    error = caught
    status = 'failed'
  }

  if (status === 'done' && embeddingEnabled && !options.signal?.aborted) {
    try {
      const store = resolveLanceStore(options, config)
      const chatRow = db.prepare('SELECT * FROM chats WHERE id = ?').get(chat.id)
      const profile = embeddingProfile(embeddingClient, config)
      const tableExists = await store.tableExists(chat.id)
      const metadataChanged =
        !chatRow.chunker_version || chatRow.chunker_version !== currentChunkerVersion ||
        !chatRow.embedding_model || chatRow.embedding_model !== profile.model ||
        !chatRow.dim ||
        (profile.configuredDim !== null && Number(chatRow.dim) !== profile.configuredDim)
      const fullReembed = metadataChanged || !tableExists
      const dirtyIds = fullReembed ? null : Array.from(dirtyTgIds)
      let result
      try {
        result = await runEmbeddingPhase(db, store, embeddingClient, chatRow, {
          config,
          chunkConfig,
          fullReembed,
          dirtyIds,
          signal: options.signal,
          onProgress: options.onProgress,
        })
      } catch (caught) {
        if (
          !fullReembed &&
          caught?.code !== 'ABORTED' &&
          /reconciliation failed/i.test(String(caught?.message ?? ''))
        ) {
          result = await runEmbeddingPhase(db, store, embeddingClient, chatRow, {
            config,
            chunkConfig,
            fullReembed: true,
            dirtyIds: null,
            signal: options.signal,
            onProgress: options.onProgress,
          })
        } else {
          throw caught
        }
      }
      counts.embedded = result.embedded
      counts.tokens = result.tokens
      counts.costUsd = result.costUsd
      indexStatus = result.index ?? null
    } catch (caught) {
      error = caught
      status = options.signal?.aborted || caught?.code === 'ABORTED' ? 'cancelled' : 'failed'
    }
  }

  const phase = status === 'done' ? 'finalize' : 'import'
  const stats = finalizeRun(db, runId, chat.id, status, phase, counts, error, now())
  return {
    runId,
    chatId: chat.id,
    mnemonic: chat.mnemonic,
    topicId: chat.topicId,
    created: chat.created,
    status,
    added: counts.added,
    updated: counts.updated,
    skipped: counts.skipped,
    embedded: counts.embedded ?? 0,
    tokens: counts.tokens ?? 0,
    costUsd: counts.costUsd ?? 0,
    index: indexStatus,
    total,
    processed,
    messageCount: stats.messageCount,
    firstDate: stats.firstDate ?? null,
    lastDate: stats.lastDate ?? null,
    error: error === null ? null : String(error.message ?? error),
  }
}

/**
 * Re-embed a whole chat (all messages) from SQLite into LanceDB. Used when the
 * embedding model, dimension, chunker/context version changes, or when the
 * Lance table was lost.
 */
export async function reembedChat(db, chatId, options = {}) {
  const config = options.config ?? {}
  const chatRow = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId)
  if (chatRow === undefined) throw new Error(`chat ${JSON.stringify(chatId)} does not exist`)
  const client = resolveEmbeddingClient(options, config)
  if (client === null) throw new Error('embedding client/API key is not configured')
  if (config.lance?.enabled === false) throw new Error('LanceDB is disabled in configuration')
  const store = resolveLanceStore(options, config)
  const chunkConfig = options.chunk ?? config.chunk ?? {}
  const result = await runEmbeddingPhase(db, store, client, chatRow, {
    config,
    chunkConfig,
    fullReembed: true,
    dirtyIds: null,
    signal: options.signal,
    onProgress: options.onProgress,
  })
  return { chatId: Number(chatRow.id), ...result }
}

/**
 * Rebuild the Lance vector index from vectors already stored in the table
 * (no embeddings API). When the table is missing, fall back to a full re-embed
 * if an embedding client/key is available; otherwise report `missing-table`.
 */
export async function rebuildChatIndex(db, chatId, options = {}) {
  const config = options.config ?? {}
  const chatRow = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId)
  if (chatRow === undefined) throw new Error(`chat ${JSON.stringify(chatId)} does not exist`)
  const store = resolveLanceStore(options, config)
  const result = await store.rebuildIndex(chatId, {
    dim: Number(chatRow.dim) > 0 ? Number(chatRow.dim) : undefined,
    onProgress: options.onProgress,
  })
  if (!result.rebuilt && result.reason === 'missing-table') {
    const client = resolveEmbeddingClient(options, config)
    if (client !== null) {
      const reembedded = await reembedChat(db, chatId, options)
      return { ...reembedded, action: 'reembed', reason: 'missing-table' }
    }
  }
  return { ...result, index: await store.indexStatus(chatId).catch(() => null) }
}

/**
 * Delete a chat from SQLite and drop its Lance table. If LanceDB cannot be
 * reached the SQLite deletion still happens and `lanceError` is reported.
 */
export async function deleteChat(db, chatId, options = {}) {
  const config = options.config ?? {}
  let lanceResult = { dropped: false, reason: 'disabled' }
  let lanceError = null
  if (config.lance?.enabled !== false) {
    try {
      const store = resolveLanceStore(options, config)
      lanceResult = await store.dropTable(chatId)
    } catch (error) {
      lanceError = String(error?.message ?? error)
    }
  }
  transaction(db, () => {
    db.prepare('DELETE FROM messages_fts WHERE chat_id = ?').run(chatId)
    db.prepare('DELETE FROM messages WHERE chat_id = ?').run(chatId)
    db.prepare('DELETE FROM import_runs WHERE chat_id = ?').run(chatId)
    db.prepare('DELETE FROM chats WHERE id = ?').run(chatId)
  })
  return { chatId: Number(chatId), lance: lanceResult, lanceError }
}
