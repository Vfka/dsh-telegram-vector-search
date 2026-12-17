/**
 * Import pipeline for Telegram exports.
 *
 * Stage 2: writes chats, messages, and FTS rows into SQLite. No embeddings,
 * no LanceDB, and no HTTP routes are involved here. The pipeline is async and
 * yields between batches so an AbortSignal can stop it between transactions.
 */
import { transaction } from './db.js'
import { chunkText } from './chunk.js'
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

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve))
}

function finalizeRun(db, runId, chatId, status, phase, counts, error, timestamp) {
  const stats = transaction(db, () => {
    const stats = db.prepare(
      'SELECT COUNT(*) AS messageCount, MIN(date) AS firstDate, MAX(date) AS lastDate ' +
        'FROM messages WHERE chat_id = ?',
    ).get(chatId)
    db.prepare(
      'UPDATE chats SET message_count = ?, first_date = ?, last_date = ?, updated_at = ? WHERE id = ?',
    ).run(stats.messageCount, stats.firstDate ?? null, stats.lastDate ?? null, timestamp, chatId)
    db.prepare(
      'UPDATE import_runs SET finished_at = ?, status = ?, phase = ?, added = ?, updated = ?, ' +
        'skipped = ?, embedded = ?, error = ?, summary = ? WHERE id = ?',
    ).run(
      timestamp, status, phase, counts.added, counts.updated, counts.skipped, 0,
      error === null ? null : String(error.message ?? error),
      JSON.stringify({
        messageCount: stats.messageCount,
        firstDate: stats.firstDate ?? null,
        lastDate: stats.lastDate ?? null,
        added: counts.added,
        updated: counts.updated,
        skipped: counts.skipped,
      }),
      runId,
    )
    return stats
  })
  return stats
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
  let processed = 0
  let status = 'done'
  let error = null

  const insertMessage = db.prepare(
    'INSERT INTO messages (chat_id, tg_id, type, date, author, author_id, text, has_media, ' +
      'media_type, reply_to_msg_id, topic_id, content_hash, raw, chunk_count) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const updateMessage = db.prepare(
    'UPDATE messages SET type = ?, date = ?, author = ?, author_id = ?, text = ?, has_media = ?, ' +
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
              message.text, message.hasMedia ? 1 : 0, message.mediaType, message.replyToMsgId,
              message.topicId, message.contentHash, message.rawJson, chunkCount,
            )
            if (indexable) insertFts.run(chat.id, message.tgId, message.text)
            batchCounts.added += 1
            hashUpdates.push([message.tgId, message.contentHash])
          } else if (previousHash !== message.contentHash) {
            updateMessage.run(
              message.type, message.date, message.author, message.authorId, message.text,
              message.hasMedia ? 1 : 0, message.mediaType, message.replyToMsgId, message.topicId,
              message.contentHash, message.rawJson, chunkCount, chat.id, message.tgId,
            )
            deleteFts.run(chat.id, message.tgId)
            if (indexable) insertFts.run(chat.id, message.tgId, message.text)
            batchCounts.updated += 1
            hashUpdates.push([message.tgId, message.contentHash])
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
    embedded: 0,
    total,
    processed,
    messageCount: stats.messageCount,
    firstDate: stats.firstDate ?? null,
    lastDate: stats.lastDate ?? null,
    error: error === null ? null : String(error.message ?? error),
  }
}
