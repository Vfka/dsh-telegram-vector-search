/**
 * Telegram message links.
 *
 * Public chats with a known username use `t.me/<username>/...`; otherwise
 * `t.me/c/<chat_id>/...` is used, which opens the message for a chat member.
 * Forum-topic messages include the topic root id.
 */

function toId(value) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? Math.trunc(number) : null
}

function normalizeUsername(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().replace(/^@/, '')
  if (trimmed === '' || !/^[A-Za-z0-9_]+$/.test(trimmed)) return null
  return trimmed
}

/**
 * Build a clickable Telegram link for a message.
 * @param {{ tg_id?: number, tgId?: number, username?: string | null }} chat
 * @param {{ tg_id?: number, tgId?: number, topic_id?: number | null, topicId?: number | null }} message
 * @returns {string}
 */
export function messageLink(chat, message) {
  const chatId = toId(chat?.tg_id ?? chat?.tgId)
  const messageId = toId(message?.tg_id ?? message?.tgId)
  if (chatId === null) throw new TypeError('messageLink: chat has no numeric tg_id')
  if (messageId === null) throw new TypeError('messageLink: message has no numeric tg_id')
  const topicId = toId(message?.topic_id ?? message?.topicId)
  const username = normalizeUsername(chat?.username)

  const suffix = topicId === null ? `${messageId}` : `${topicId}/${messageId}`
  if (username !== null) return `https://t.me/${username}/${suffix}`
  return `https://t.me/c/${chatId}/${suffix}`
}

/**
 * Telegram link for a chat (used when a message has no id yet).
 * @param {{ tg_id?: number, tgId?: number, username?: string | null }} chat
 */
export function chatLink(chat) {
  const chatId = toId(chat?.tg_id ?? chat?.tgId)
  const username = normalizeUsername(chat?.username)
  if (username !== null) return `https://t.me/${username}`
  if (chatId === null) throw new TypeError('chatLink: chat has no numeric tg_id')
  return `https://t.me/c/${chatId}`
}
