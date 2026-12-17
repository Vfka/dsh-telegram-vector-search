/**
 * Parsing and normalization of Telegram Desktop JSON exports.
 *
 * The parser understands both export shapes used by Telegram Desktop:
 * a single chat at the root (`{ name, type, id, messages }`) and a full
 * account export (`{ chats: { list }, left_chats: { list }, ... }`).
 */
import { createHash } from 'node:crypto'

/** Keys whose presence means the message carries a media/attachment. */
const MEDIA_KEYS = [
  'photo',
  'file',
  'media_type',
  'thumbnail',
  'contact_vcard',
  'contact_information',
  'location_information',
  'poll',
  'game_title',
]

function hasValue(value) {
  return value !== undefined && value !== null && value !== false && value !== ''
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value
  }
  return null
}

function toIntegerOrNull(value) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? Math.trunc(number) : null
}

/** Convert Telegram `date_unixtime` (string) or `date` into Unix seconds. */
export function parseDate(message) {
  if (message !== null && message !== undefined && message.date_unixtime !== undefined &&
      message.date_unixtime !== null && String(message.date_unixtime).trim() !== '') {
    const number = Number(message.date_unixtime)
    if (Number.isFinite(number)) return Math.trunc(number)
  }
  if (typeof message?.date === 'string' && message.date !== '') {
    const parsed = Date.parse(message.date)
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000)
  }
  return null
}

/**
 * Normalized plain text: the `text` string, the `text` array (with entity
 * objects), or `text_entities` when `text` is empty/missing.
 */
export function normalizeText(message) {
  if (message === null || message === undefined) return ''
  if (Array.isArray(message.text)) {
    const joined = message.text
      .map((part) => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : '')))
      .join('')
    if (joined !== '') return joined
  } else if (typeof message.text === 'string' && message.text !== '') {
    return message.text
  }
  if (Array.isArray(message.text_entities)) {
    return message.text_entities
      .map((entity) => (typeof entity?.text === 'string' ? entity.text : ''))
      .join('')
  }
  return ''
}

/** Derived media type: raw `media_type`, or a category from the payload. */
export function mediaTypeOf(message) {
  if (typeof message?.media_type === 'string' && message.media_type !== '') return message.media_type
  if (hasValue(message?.photo)) return 'photo'
  if (hasValue(message?.poll)) return 'poll'
  if (hasValue(message?.location_information)) return 'location'
  if (hasValue(message?.contact_vcard) || hasValue(message?.contact_information)) return 'contact'
  if (hasValue(message?.game_title)) return 'game'
  if (hasValue(message?.file)) return 'file'
  if (hasValue(message?.thumbnail)) return 'thumbnail'
  return null
}

/** Whether the message has an attachment, and its media category. */
export function detectMedia(message) {
  const hasMedia = MEDIA_KEYS.some((key) => hasValue(message?.[key]))
  return { hasMedia, mediaType: hasMedia ? mediaTypeOf(message) : null }
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key])
    return out
  }
  return value
}

function stableStringify(value) {
  return JSON.stringify(canonicalize(value))
}

/** SHA-256 over the fields that describe editable message content. */
export function contentHash(rawMessage, normalizedText) {
  const payload = {
    text: normalizedText ?? normalizeText(rawMessage),
    media_type: rawMessage?.media_type ?? null,
    edited_unixtime: rawMessage?.edited_unixtime ?? null,
    photo: rawMessage?.photo ?? null,
    file: rawMessage?.file ?? null,
    poll: rawMessage?.poll ?? null,
  }
  return createHash('sha256').update(stableStringify(payload)).digest('hex')
}

/**
 * Normalize one raw Telegram message.
 * @param {object} rawMessage
 * @param {{ topicId?: number | null, replyToMsgId?: number | null | undefined }} [context]
 */
export function normalizeMessage(rawMessage, context = {}) {
  if (rawMessage === null || typeof rawMessage !== 'object') {
    throw new TypeError('normalizeMessage: message must be an object')
  }
  const tgId = toIntegerOrNull(rawMessage.id)
  if (tgId === null) {
    throw new TypeError('normalizeMessage: message has no numeric id')
  }
  const type = rawMessage.type === 'service' ? 'service' : 'message'
  const text = normalizeText(rawMessage)
  const { hasMedia, mediaType } = detectMedia(rawMessage)
  const replyRaw = toIntegerOrNull(rawMessage.reply_to_message_id)
  const topicId = context.topicId === undefined ? null : context.topicId
  const replyToMsgId = context.replyToMsgId === undefined
    ? (replyRaw !== null && topicId !== null && replyRaw === topicId ? null : replyRaw)
    : context.replyToMsgId
  const date = parseDate(rawMessage)
  return {
    tgId,
    type,
    date: date === null ? 0 : date,
    author: firstNonEmpty(rawMessage.from, rawMessage.actor, rawMessage.author),
    authorId: firstNonEmpty(rawMessage.from_id, rawMessage.actor_id),
    text,
    hasMedia,
    mediaType,
    replyToMsgId,
    topicId,
    contentHash: contentHash(rawMessage, text),
    rawJson: JSON.stringify(rawMessage),
  }
}

/**
 * Resolve forum topic ids and normalize a chat's messages.
 *
 * - `topic_created` service messages are topic roots.
 * - A message whose `reply_to_message_id` is a topic root belongs to that
 *   topic; its stored reply target becomes NULL (it is not a user reply).
 * - Replies to ordinary messages inherit the target's topic.
 * - A chat with exactly one topic root (a single-topic export) assigns that
 *   topic to all its messages, including service messages.
 * @param {object[]} rawMessages
 * @returns {{ messages: object[], singleTopicId: number | null, topicRoots: number[] }}
 */
export function normalizeMessages(rawMessages) {
  const list = Array.isArray(rawMessages) ? rawMessages : []
  const byId = new Map()
  const topicRoots = new Set()

  for (const raw of list) {
    if (raw === null || typeof raw !== 'object') continue
    const id = toIntegerOrNull(raw.id)
    if (id === null) continue
    byId.set(id, raw)
    if (raw.type === 'service' && raw.action === 'topic_created') topicRoots.add(id)
  }

  const roots = [...topicRoots]
  const singleTopicId = roots.length === 1 ? roots[0] : null
  const topicMemo = new Map()

  function resolveTopic(startId) {
    if (singleTopicId !== null) return singleTopicId
    if (topicRoots.has(startId)) return startId
    if (topicMemo.has(startId)) return topicMemo.get(startId)
    const chain = []
    const seen = new Set()
    let current = startId
    let resolved = null
    while (current !== null) {
      if (topicRoots.has(current)) {
        resolved = current
        break
      }
      if (topicMemo.has(current)) {
        resolved = topicMemo.get(current)
        break
      }
      if (seen.has(current)) break
      seen.add(current)
      chain.push(current)
      const message = byId.get(current)
      if (message === undefined) break
      current = toIntegerOrNull(message.reply_to_message_id)
    }
    for (const id of chain) topicMemo.set(id, resolved)
    return resolved
  }

  const messages = []
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object') continue
    const id = toIntegerOrNull(raw.id)
    if (id === null) {
      throw new TypeError('normalizeMessages: message has no numeric id')
    }
    const topicId = topicRoots.has(id) ? id : resolveTopic(id)
    const replyRaw = toIntegerOrNull(raw.reply_to_message_id)
    const replyToMsgId = replyRaw !== null && topicId !== null && replyRaw === topicId ? null : replyRaw
    messages.push(normalizeMessage(raw, { topicId, replyToMsgId }))
  }
  return { messages, singleTopicId, topicRoots: roots }
}

function summarizeChat(source) {
  let minDate = null
  let maxDate = null
  for (const message of source.messages) {
    if (message === null || typeof message !== 'object') continue
    const date = parseDate(message)
    if (date === null) continue
    if (minDate === null || date < minDate) minDate = date
    if (maxDate === null || date > maxDate) maxDate = date
  }
  return {
    key: source.key,
    tgId: source.tgId,
    name: source.name,
    type: source.type,
    topicId: source.topicId,
    msgCount: source.messages.length,
    minDate,
    maxDate,
  }
}

function chatSource(chat, messages, key, section, index) {
  let tgId = null
  if (chat.id !== undefined && chat.id !== null && chat.id !== '') {
    const parsed = Number(chat.id)
    if (Number.isFinite(parsed)) tgId = Math.trunc(parsed)
  }
  const topicRoots = []
  for (const message of messages) {
    if (message?.type === 'service' && message?.action === 'topic_created') {
      const id = toIntegerOrNull(message.id)
      if (id !== null) topicRoots.push(id)
    }
  }
  const uniqueRoots = [...new Set(topicRoots)]
  return {
    key,
    section,
    index,
    tgId,
    name: typeof chat.name === 'string' ? chat.name : '',
    type: typeof chat.type === 'string' ? chat.type : null,
    topicId: uniqueRoots.length === 1 ? uniqueRoots[0] : null,
    topicRoots: uniqueRoots,
    messages,
  }
}

/** Whether the parsed JSON is a full account export rather than a single chat. */
export function isFullExport(data) {
  return data !== null && typeof data === 'object' && !Array.isArray(data.messages) && (
    (data.chats !== null && typeof data.chats === 'object' && Array.isArray(data.chats.list)) ||
    (data.left_chats !== null && typeof data.left_chats === 'object' && Array.isArray(data.left_chats.list))
  )
}

/**
 * List the chat sources in an export. Each source keeps a reference to its
 * messages; use `peek` for a lightweight summary.
 */
export function listChatSources(data) {
  if (data === null || typeof data !== 'object') {
    throw new TypeError('listChatSources: export must be an object')
  }
  if (Array.isArray(data.messages)) {
    return [chatSource(data, data.messages, 'single', 'single', 0)]
  }
  if (isFullExport(data)) {
    const sources = []
    for (const section of ['chats', 'left_chats']) {
      const list = data[section]?.list
      if (!Array.isArray(list)) continue
      list.forEach((chat, index) => {
        if (chat === null || typeof chat !== 'object') return
        const messages = Array.isArray(chat.messages) ? chat.messages : []
        sources.push(chatSource(chat, messages, `${section}:${index}`, section, index))
      })
    }
    return sources
  }
  throw new Error('Unsupported Telegram export shape: expected messages[] or chats.list')
}

/**
 * Lightweight chat list for the import UI.
 * @param {object} data parsed export JSON
 */
export function peek(data) {
  return listChatSources(data).map(summarizeChat)
}

/**
 * Select one chat source by key. With an omitted key and a single-chat export,
 * the only source is returned.
 */
export function selectChatSource(data, key) {
  const sources = listChatSources(data)
  if ((key === undefined || key === null || key === '') && sources.length === 1) {
    return sources[0]
  }
  const found = sources.find((source) => source.key === key)
  if (found === undefined) {
    const keys = sources.map((source) => source.key).join(', ')
    throw new Error(`Unknown chat key ${JSON.stringify(key)}; available: ${keys}`)
  }
  return found
}
