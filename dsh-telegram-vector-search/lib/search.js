/**
 * Search over the Telegram archive.
 *
 * Four independent layers:
 *  - semantic: LanceDB vector search (nearestTo + refineFactor, no vectors fetched)
 *  - keyword: SQLite FTS5 BM25
 *  - exact: FTS5 phrase + literal case-insensitive substring over messages.text_lc
 *  - structured filters: author/date/media/topic, always applied as a prefilter
 *
 * `hybrid` (the default) merges the ranked lists with weighted Reciprocal Rank
 * Fusion; raw cosine distance and BM25 scores are never added together.
 */
import { getChatById, getChatByMnemonic } from './db.js'
import { messageLink } from './links.js'

export const SEARCH_MODES = ['semantic', 'keyword', 'exact', 'hybrid', 'auto']

const DEFAULT_WEIGHTS = { semantic: 1.0, keyword: 0.8, exact: 1.0 }
const DEFAULT_RRF_K = 60

/** Tokenize a query for FTS5, keeping Unicode letters/numbers/underscore. */
export function tokenizeQuery(text) {
  const value = typeof text === 'string' ? text : ''
  return value.match(/[\p{L}\p{N}_]+/gu) ?? []
}

function unquote(text) {
  const value = text.trim()
  const pairs = [['"', '"'], ['«', '»'], ['“', '”'], ['„', '“'], ["'", "'"]]
  for (const [open, close] of pairs) {
    if (value.length >= 2 && value.startsWith(open) && value.endsWith(close)) {
      return { quoted: true, text: value.slice(open.length, value.length - close.length).trim() }
    }
  }
  return { quoted: false, text: value }
}

/**
 * Analyze a raw query: strip wrapping quotes, detect "exact-looking" input
 * (quote, URL, @nick, #tag, phone, number, short token) and derive layer weights.
 */
export function analyzeQuery(rawQuery, options = {}) {
  const raw = typeof rawQuery === 'string' ? rawQuery.trim() : ''
  const { quoted, text } = unquote(raw)
  const tokens = tokenizeQuery(text)
  const exactLike = quoted ||
    /^https?:\/\//i.test(text) ||
    /^@[\p{L}\p{N}_]+/u.test(text) ||
    /^#[\p{L}\p{N}_]+/u.test(text) ||
    /^\+?[\d\s()\-]{5,}$/.test(text) ||
    /^\d+$/.test(text) ||
    (tokens.length === 1 && tokens[0].length <= 3)
  const weights = {
    semantic: Number(options.weights?.semantic ?? options.semanticWeight ?? DEFAULT_WEIGHTS.semantic),
    keyword: Number(options.weights?.keyword ?? options.keywordWeight ?? DEFAULT_WEIGHTS.keyword),
    exact: Number(options.weights?.exact ?? options.exactWeight ?? DEFAULT_WEIGHTS.exact),
  }
  if (exactLike) {
    weights.exact *= 1.5
    weights.semantic *= 0.5
  }
  return { raw, text, tokens, quoted, exactLike, weights }
}

/** Build an FTS5 query from analyzed tokens. */
export function buildFtsQuery(tokens, { phrase = false } = {}) {
  if (!Array.isArray(tokens) || tokens.length === 0) return ''
  if (phrase) return `"${tokens.join(' ')}"`
  return tokens
    .map((token) => (token.length >= 2 ? `"${token}"*` : `"${token}"`))
    .join(' OR ')
}

function normalizeOptions(options = {}) {
  const hasMedia = options.hasMedia === undefined || options.hasMedia === null
    ? null
    : Boolean(options.hasMedia)
  const fromDate = Number.isFinite(Number(options.fromDate)) && options.fromDate !== null &&
    options.fromDate !== undefined ? Number(options.fromDate) : null
  const toDate = Number.isFinite(Number(options.toDate)) && options.toDate !== null &&
    options.toDate !== undefined ? Number(options.toDate) : null
  const topicId = Number.isFinite(Number(options.topicId)) && options.topicId !== null &&
    options.topicId !== undefined ? Number(options.topicId) : null
  return {
    author: typeof options.author === 'string' && options.author !== '' ? options.author : null,
    hasMedia,
    fromDate,
    toDate,
    topicId,
  }
}

function buildSqlFilters(options, alias = 'm') {
  const clauses = []
  const params = []
  if (options.author !== null) {
    clauses.push(`${alias}.author = ?`)
    params.push(options.author)
  }
  if (options.hasMedia !== null) {
    clauses.push(`${alias}.has_media = ?`)
    params.push(options.hasMedia ? 1 : 0)
  }
  if (options.fromDate !== null) {
    clauses.push(`${alias}.date >= ?`)
    params.push(options.fromDate)
  }
  if (options.toDate !== null) {
    clauses.push(`${alias}.date <= ?`)
    params.push(options.toDate)
  }
  if (options.topicId !== null) {
    clauses.push(`${alias}.topic_id = ?`)
    params.push(options.topicId)
  }
  return { sql: clauses.length === 0 ? '' : ` AND ${clauses.join(' AND ')}`, params }
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

function buildLanceFilters(options) {
  const clauses = []
  if (options.author !== null) clauses.push(`author = ${sqlString(options.author)}`)
  if (options.hasMedia !== null) clauses.push(`has_media = ${options.hasMedia ? 1 : 0}`)
  if (options.fromDate !== null) clauses.push(`date >= ${options.fromDate}`)
  if (options.toDate !== null) clauses.push(`date <= ${options.toDate}`)
  if (options.topicId !== null) clauses.push(`topic_id = ${options.topicId}`)
  return clauses.join(' AND ')
}

function resolveChat(db, chatRef) {
  if (chatRef === null || chatRef === undefined) throw new TypeError('searchMessages: chat is required')
  if (typeof chatRef === 'string') {
    const byMnemonic = getChatByMnemonic(db, chatRef)
    if (byMnemonic !== undefined) return byMnemonic
    const number = Number(chatRef)
    if (Number.isInteger(number)) {
      const byId = getChatById(db, number)
      if (byId !== undefined) return byId
    }
    throw new Error(`unknown chat ${JSON.stringify(chatRef)}`)
  }
  if (typeof chatRef === 'number') {
    const byId = getChatById(db, chatRef)
    if (byId === undefined) throw new Error(`unknown chat ${chatRef}`)
    return byId
  }
  if (typeof chatRef === 'object' && chatRef.id !== undefined) {
    const row = getChatById(db, chatRef.id)
    if (row === undefined) throw new Error(`unknown chat ${JSON.stringify(chatRef.id)}`)
    return row
  }
  throw new TypeError('searchMessages: chat must be a mnemonic, id, or chat row')
}

/**
 * Semantic layer: embed the query, search LanceDB, aggregate chunks to messages.
 * @returns {Promise<Array<{ tgId:number, distance:number, similarity:number,
 *   chunkIndex:number, startChar:number, endChar:number }>>}
 */
export async function searchSemanticLayer({ db, store, embeddingClient, chat, analysis, options = {} }) {
  if (store === null || store === undefined) throw new Error('semantic search: LanceDB store is not available')
  if (embeddingClient === null || embeddingClient === undefined) {
    throw new Error('semantic search: embedding client is not configured')
  }
  let chatRow = chat
  if (!chatRow || chatRow.id === undefined) throw new Error('semantic search: chat row is required')
  if (Number(chatRow.dim) <= 0) {
    throw new Error(`chat ${chatRow.mnemonic}: no vectors yet; run embeddings first`)
  }
  const clientModel = embeddingClient.config?.model
  if (chatRow.embedding_model && clientModel && chatRow.embedding_model !== clientModel) {
    throw new Error(
      `embedding model mismatch: chat uses ${chatRow.embedding_model}, client uses ${clientModel}; re-embed the chat`,
    )
  }
  const vector = await embeddingClient.embedQuery(analysis.text)
  if (!Array.isArray(vector) || vector.length !== Number(chatRow.dim)) {
    throw new Error(
      `query embedding dimension mismatch: expected ${chatRow.dim}, got ${Array.isArray(vector) ? vector.length : 0}`,
    )
  }
  const table = await store.openTable(chatRow.id)
  if (table === null) throw new Error(`LanceDB table for chat ${chatRow.mnemonic} is missing`)
  const topK = Math.max(1, Math.trunc(options.topK ?? 20))
  const oversample = Math.max(
    1,
    Math.trunc(options.oversample ?? Math.max(topK * 10, 200)),
  )
  const refineFactor = options.refineFactor === undefined || options.refineFactor === null
    ? 5
    : Math.max(0, Math.trunc(Number(options.refineFactor)))
  let query = table.query().nearestTo(vector).distanceType('cosine').limit(oversample)
  const filter = buildLanceFilters(normalizeOptions(options))
  if (filter !== '') query = query.where(filter)
  if (refineFactor > 0) query = query.refineFactor(refineFactor)
  query = query.select(['tg_id', 'chunk_index', 'start_char', 'end_char', '_distance'])
  const rows = await query.toArray()
  const best = new Map()
  for (const row of rows) {
    const tgId = Number(row.tg_id)
    const distance = Number(row._distance)
    if (!Number.isFinite(distance)) continue
    const existing = best.get(tgId)
    if (existing === undefined || distance < existing.distance) {
      best.set(tgId, {
        tgId,
        distance,
        similarity: 1 - distance,
        chunkIndex: Number(row.chunk_index),
        startChar: Number(row.start_char),
        endChar: Number(row.end_char),
      })
    }
  }
  return [...best.values()].sort((a, b) => a.distance - b.distance)
}

/** Keyword layer: FTS5 BM25 over messages, with structured filters. */
export function searchKeywordLayer({ db, chat, analysis, options = {} }) {
  const ftsQuery = buildFtsQuery(analysis.tokens)
  if (ftsQuery === '') return []
  const filters = buildSqlFilters(normalizeOptions(options), 'm')
  const limit = Math.max(1, Math.trunc(options.candidateLimit ?? Math.max((options.topK ?? 20) * 5, 100)))
  const sql =
    'SELECT messages_fts.tg_id AS tg_id, bm25(messages_fts) AS bm25 ' +
    'FROM messages_fts JOIN messages AS m ' +
    'ON m.chat_id = messages_fts.chat_id AND m.tg_id = messages_fts.tg_id ' +
    'WHERE messages_fts.chat_id = ? AND messages_fts MATCH ?' + filters.sql + ' ' +
    'ORDER BY bm25 ASC, m.date DESC, m.tg_id DESC LIMIT ?'
  return db.prepare(sql).all(chat.id, ftsQuery, ...filters.params, limit).map((row) => ({
    tgId: Number(row.tg_id),
    bm25: Number(row.bm25),
  }))
}

/** Exact layer: FTS5 phrase (token sequence) + literal substring over text_lc. */
export function searchExactLayer({ db, chat, analysis, options = {} }) {
  const normalized = normalizeOptions(options)
  const filters = buildSqlFilters(normalized, 'm')
  const limit = Math.max(1, Math.trunc(options.candidateLimit ?? Math.max((options.topK ?? 20) * 5, 100)))
  const byId = new Map()
  const textLower = analysis.text.toLowerCase()
  if (textLower.length >= 2) {
    const substringSql =
      'SELECT m.tg_id AS tg_id, m.date AS date FROM messages AS m ' +
      'WHERE m.chat_id = ? AND instr(m.text_lc, ?) > 0' + filters.sql + ' ' +
      'ORDER BY m.date DESC, m.tg_id DESC LIMIT ?'
    for (const row of db.prepare(substringSql).all(chat.id, textLower, ...filters.params, limit)) {
      byId.set(Number(row.tg_id), {
        tgId: Number(row.tg_id),
        date: Number(row.date),
        via: 'substring',
      })
    }
  }
  if (analysis.tokens.length >= 2) {
    const phraseQuery = buildFtsQuery(analysis.tokens, { phrase: true })
    const phraseSql =
      'SELECT messages_fts.tg_id AS tg_id, m.date AS date FROM messages_fts ' +
      'JOIN messages AS m ON m.chat_id = messages_fts.chat_id AND m.tg_id = messages_fts.tg_id ' +
      'WHERE messages_fts.chat_id = ? AND messages_fts MATCH ?' + filters.sql + ' ' +
      'ORDER BY m.date DESC, m.tg_id DESC LIMIT ?'
    for (const row of db.prepare(phraseSql).all(chat.id, phraseQuery, ...filters.params, limit)) {
      const tgId = Number(row.tg_id)
      const existing = byId.get(tgId)
      if (existing === undefined) {
        byId.set(tgId, { tgId, date: Number(row.date), via: 'phrase' })
      } else {
        existing.via = 'both'
      }
    }
  }
  return [...byId.values()]
    .sort((a, b) => (b.date - a.date) || (b.tgId - a.tgId))
    .slice(0, limit)
}

/**
 * Weighted Reciprocal Rank Fusion over ranked lists.
 * @param {Record<string, Array<{tgId:number}>>} layers
 * @param {{ semantic?: number, keyword?: number, exact?: number }} weights
 */
export function rrfMerge(layers, weights = DEFAULT_WEIGHTS, options = {}) {
  const k = Number.isFinite(Number(options.k)) ? Number(options.k) : DEFAULT_RRF_K
  const merged = new Map()
  for (const [name, list] of Object.entries(layers)) {
    if (!Array.isArray(list)) continue
    const weight = Number(weights?.[name] ?? 0)
    list.forEach((hit, index) => {
      const rank = index + 1
      const entry = merged.get(hit.tgId) ?? { tgId: hit.tgId, score: 0, layers: {} }
      entry.score += weight / (k + rank)
      entry.layers[name] = { rank, ...hit }
      merged.set(hit.tgId, entry)
    })
  }
  return [...merged.values()].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return b.tgId - a.tgId
  })
}

function selectMessage(db, chatId, tgId) {
  return db.prepare(
    'SELECT tg_id, type, date, author, author_id, text, text_lc, has_media, media_type, ' +
      'reply_to_msg_id, topic_id FROM messages WHERE chat_id = ? AND tg_id = ?',
  ).get(chatId, tgId)
}

function snippetAround(text, index, length) {
  const radius = 180
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + length + radius)
  return {
    fragment: text.slice(start, end),
    startChar: start,
    endChar: end,
    truncatedStart: start > 0,
    truncatedEnd: end < text.length,
  }
}

function makeFragment(row, analysis, layerInfo, semanticHit) {
  const text = typeof row.text === 'string' ? row.text : ''
  if (semanticHit !== undefined && semanticHit !== null) {
    const start = Number(semanticHit.startChar)
    const end = Number(semanticHit.endChar)
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end <= text.length && end > start) {
      const fragment = text.slice(start, end)
      return {
        fragment, startChar: start, endChar: end,
        truncatedStart: start > 0, truncatedEnd: end < text.length,
      }
    }
  }
  const lower = (row.text_lc ?? text.toLowerCase())
  const needle = analysis.text.toLowerCase()
  if (needle.length >= 2) {
    const index = lower.indexOf(needle)
    if (index >= 0) return snippetAround(text, index, needle.length)
  }
  for (const token of analysis.tokens) {
    const index = lower.indexOf(token.toLowerCase())
    if (index >= 0) return snippetAround(text, index, token.length)
  }
  if (text.length === 0) {
    return { fragment: '', startChar: 0, endChar: 0, truncatedStart: false, truncatedEnd: false }
  }
  return {
    fragment: text.slice(0, 600),
    startChar: 0,
    endChar: Math.min(text.length, 600),
    truncatedStart: false,
    truncatedEnd: text.length > 600,
  }
}

function contextMessage(row, chat) {
  return {
    tgId: Number(row.tg_id),
    date: Number(row.date),
    author: row.author ?? null,
    topicId: row.topic_id === null ? null : Number(row.topic_id),
    text: row.text ?? '',
    link: messageLink(chat, { tgId: row.tg_id, topicId: row.topic_id }),
  }
}

function contextWindow(db, chat, row, before, after) {
  const result = { before: [], after: [] }
  if (before > 0) {
    result.before = db.prepare(
      'SELECT tg_id, date, author, topic_id, text FROM messages WHERE chat_id = ? AND ' +
        '(date < ? OR (date = ? AND tg_id < ?)) ORDER BY date DESC, tg_id DESC LIMIT ?',
    ).all(chat.id, row.date, row.date, row.tg_id, before)
      .reverse()
      .map((message) => contextMessage(message, chat))
  }
  if (after > 0) {
    result.after = db.prepare(
      'SELECT tg_id, date, author, topic_id, text FROM messages WHERE chat_id = ? AND ' +
        '(date > ? OR (date = ? AND tg_id > ?)) ORDER BY date ASC, tg_id ASC LIMIT ?',
    ).all(chat.id, row.date, row.date, row.tg_id, after)
      .map((message) => contextMessage(message, chat))
  }
  return result
}

function replyChains(db, chat, row, options = {}) {
  const maxParents = Math.max(0, Math.trunc(options.maxParents ?? 10))
  const maxChildren = Math.max(0, Math.trunc(options.maxChildren ?? 20))
  const maxDepth = Math.max(1, Math.trunc(options.maxDepth ?? 2))
  const parents = []
  const seen = new Set([Number(row.tg_id)])
  let current = row
  while (parents.length < maxParents) {
    const parentId = current?.reply_to_msg_id
    if (parentId === null || parentId === undefined) break
    const key = Number(parentId)
    if (seen.has(key)) break
    seen.add(key)
    const parent = selectMessage(db, chat.id, key)
    if (parent === undefined) break
    parents.push(contextMessage(parent, chat))
    current = parent
  }
  parents.reverse()

  const children = []
  let frontier = [Number(row.tg_id)]
  for (let depth = 1; depth <= maxDepth && children.length < maxChildren; depth += 1) {
    const next = []
    for (const parentId of frontier) {
      if (children.length >= maxChildren) break
      const rows = db.prepare(
        'SELECT tg_id, date, author, topic_id, text, reply_to_msg_id FROM messages ' +
          'WHERE chat_id = ? AND reply_to_msg_id = ? ORDER BY date ASC, tg_id ASC LIMIT ?',
      ).all(chat.id, parentId, maxChildren - children.length)
      for (const child of rows) {
        const id = Number(child.tg_id)
        if (seen.has(id)) continue
        seen.add(id)
        children.push({ ...contextMessage(child, chat), depth })
        next.push(id)
      }
    }
    frontier = next
    if (frontier.length === 0) break
  }
  return { parents, children }
}

/**
 * Run a search and enrich hits with SQLite text, fragments, context windows and
 * reply chains.
 *
 * @param {{
 *   db: import('node:sqlite').DatabaseSync,
 *   store?: import('./lance.js').LanceStore,
 *   embeddingClient?: object,
 *   chat: object|string|number,
 *   query: string,
 *   mode?: 'semantic'|'keyword'|'exact'|'hybrid'|'auto',
 *   topK?: number,
 *   before?: number,
 *   after?: number,
 *   followReplies?: boolean,
 *   author?: string,
 *   hasMedia?: boolean,
 *   fromDate?: number,
 *   toDate?: number,
 *   topicId?: number,
 *   weights?: { semantic?: number, keyword?: number, exact?: number },
 *   rrfK?: number,
 *   oversample?: number,
 *   refineFactor?: number,
 *   candidateLimit?: number,
 * }} params
 */
export async function searchMessages(params) {
  const {
    db,
    chat: chatRef,
    query,
    mode = 'hybrid',
  } = params ?? {}
  if (db === undefined) throw new TypeError('searchMessages: db is required')
  if (!SEARCH_MODES.includes(mode)) {
    throw new Error(`searchMessages: unsupported mode ${JSON.stringify(mode)}`)
  }
  const chat = resolveChat(db, chatRef)
  const tokens = typeof query === 'string' ? query.trim() : ''
  if (tokens === '') throw new Error('searchMessages: query is empty')
  const analysis = analyzeQuery(query, params)
  const topK = Math.max(1, Math.trunc(params.topK ?? 20))
  const effectiveMode = mode === 'auto' ? 'hybrid' : mode
  const layers = {}
  const weights = analysis.weights

  if (effectiveMode === 'semantic' || effectiveMode === 'hybrid') {
    layers.semantic = await searchSemanticLayer({
      db,
      store: params.store,
      embeddingClient: params.embeddingClient,
      chat,
      analysis,
      options: {
        ...params,
        topK,
      },
    })
  }
  if (effectiveMode === 'keyword' || effectiveMode === 'hybrid') {
    layers.keyword = searchKeywordLayer({
      db,
      chat,
      analysis,
      options: { ...params, topK },
    })
  }
  if (effectiveMode === 'exact' || effectiveMode === 'hybrid') {
    layers.exact = searchExactLayer({
      db,
      chat,
      analysis,
      options: { ...params, topK },
    })
  }

  let ranked
  if (effectiveMode === 'hybrid') {
    ranked = rrfMerge(layers, weights, { k: params.rrfK ?? DEFAULT_RRF_K })
  } else {
    const list = layers[effectiveMode] ?? []
    ranked = list.map((hit, index) => ({
      tgId: hit.tgId,
      score: 1 / ((params.rrfK ?? DEFAULT_RRF_K) + index + 1),
      scoreRaw: hit,
      layers: { [effectiveMode]: { rank: index + 1, ...hit } },
    }))
  }

  const hits = []
  for (const entry of ranked.slice(0, topK)) {
    const row = selectMessage(db, chat.id, entry.tgId)
    if (row === undefined) continue
    const semanticHit = entry.layers.semantic
    const fragment = makeFragment(row, analysis, entry.layers, semanticHit)
    const matchedBy = Object.keys(entry.layers)
    const hit = {
      chat: { id: Number(chat.id), mnemonic: chat.mnemonic, title: chat.title },
      tgId: Number(row.tg_id),
      date: Number(row.date),
      author: row.author ?? null,
      authorId: row.author_id ?? null,
      topicId: row.topic_id === null ? null : Number(row.topic_id),
      hasMedia: row.has_media === 1,
      mediaType: row.media_type ?? null,
      replyToMsgId: row.reply_to_msg_id === null ? null : Number(row.reply_to_msg_id),
      text: row.text ?? '',
      fragment: fragment.fragment,
      fragmentRange: {
        startChar: fragment.startChar,
        endChar: fragment.endChar,
        truncatedStart: fragment.truncatedStart,
        truncatedEnd: fragment.truncatedEnd,
      },
      link: messageLink(chat, { tgId: row.tg_id, topicId: row.topic_id }),
      matchedBy,
      layers: entry.layers,
      score: entry.score,
    }
    if (params.includeContext !== false) {
      const before = Math.max(0, Math.trunc(params.before ?? 10))
      const after = Math.max(0, Math.trunc(params.after ?? 20))
      hit.context = contextWindow(db, chat, row, before, after)
      if (params.followReplies !== false) {
        hit.replies = replyChains(db, chat, row, {
          maxParents: params.maxParents ?? 10,
          maxChildren: params.maxChildren ?? 20,
          maxDepth: params.replyDepth ?? 2,
        })
      }
    }
    hits.push(hit)
  }

  return {
    chat: {
      id: Number(chat.id),
      mnemonic: chat.mnemonic,
      tgId: chat.tg_id === null ? null : Number(chat.tg_id),
      title: chat.title,
    },
    query: analysis,
    mode: effectiveMode,
    weights,
    hits,
    layerCounts: Object.fromEntries(
      Object.entries(layers).map(([name, list]) => [name, list.length]),
    ),
  }
}

/**
 * Read one message together with its neighbours and reply chains.
 *
 * The target message is returned separately from the `before`/`after`
 * windows, so a caller never has to search the window for it.
 *
 * @param {{
 *   db: import('node:sqlite').DatabaseSync,
 *   chat: object|string|number,
 *   msgId: number,
 *   before?: number,
 *   after?: number,
 *   followReplies?: boolean,
 *   maxParents?: number,
 *   maxChildren?: number,
 *   maxDepth?: number,
 * }} params
 */
export function getMessageContext(params) {
  const { db, chat: chatRef, msgId } = params ?? {}
  if (db === undefined) throw new TypeError('getMessageContext: db is required')
  const chat = resolveChat(db, chatRef)
  const id = Number(msgId)
  if (!Number.isFinite(id)) throw new TypeError('getMessageContext: msgId must be a number')
  const row = selectMessage(db, chat.id, Math.trunc(id))
  if (row === undefined) {
    throw new Error(`message ${Math.trunc(id)} not found in chat ${chat.mnemonic}`)
  }
  const before = Math.max(0, Math.trunc(params.before ?? 10))
  const after = Math.max(0, Math.trunc(params.after ?? 20))
  const target = {
    ...contextMessage(row, chat),
    type: row.type ?? 'message',
    hasMedia: row.has_media === 1,
    mediaType: row.media_type ?? null,
    replyToMsgId: row.reply_to_msg_id === null ? null : Number(row.reply_to_msg_id),
  }
  const result = {
    chat: {
      id: Number(chat.id),
      mnemonic: chat.mnemonic,
      tgId: chat.tg_id === null ? null : Number(chat.tg_id),
      title: chat.title,
    },
    message: target,
    context: contextWindow(db, chat, row, before, after),
  }
  if (params.followReplies !== false) {
    result.replies = replyChains(db, chat, row, {
      maxParents: params.maxParents ?? 10,
      maxChildren: params.maxChildren ?? 20,
      maxDepth: params.maxDepth ?? 2,
    })
  }
  return result
}
