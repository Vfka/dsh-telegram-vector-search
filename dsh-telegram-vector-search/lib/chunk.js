/**
 * Deterministic chunking for long Telegram messages.
 *
 * Short messages (<= maxChars) stay whole. Longer messages are split into
 * windows around `windowChars` (within [minChars, maxChars]) at sentence
 * boundaries, with an overlap of roughly `overlapRatio` of the window.
 * Offsets are JavaScript string indices (UTF-16 code units) so that
 * `text.slice(startChar, endChar)` equals the chunk text.
 */

/** Version of the chunking algorithm itself. Bump on any boundary change. */
export const CHUNKER_VERSION = 'v1'

/** Version of the contextual prefix logic included in `embed_text`. */
export const EMBED_CONTEXT_VERSION = 'c1'

/** Supported values of `chunk.context`. */
export const CHUNK_CONTEXTS = ['none', 'chat', 'topic-author', 'chat-prev']

/** Normalize and validate `chunk.context`. */
export function normalizeContext(context) {
  if (context === undefined || context === null || context === '') return 'none'
  if (!CHUNK_CONTEXTS.includes(context)) {
    throw new Error(
      `chunk.context: unsupported value ${JSON.stringify(context)}; expected one of ${CHUNK_CONTEXTS.join(', ')}`,
    )
  }
  return context
}

/**
 * Effective chunker version stored in `chats.chunker_version`: it must change
 * when either chunk boundaries or the contextual embed prefix changes.
 */
export function chunkerVersion(config = {}) {
  return `${CHUNKER_VERSION}+${EMBED_CONTEXT_VERSION}:${normalizeContext(config.context)}`
}

/** Version of the contextual prefix alone, stored in `meta.embed_context_version`. */
export function embedContextVersion(config = {}) {
  return `${EMBED_CONTEXT_VERSION}:${normalizeContext(config.context)}`
}

function clip(value, limit) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}…`
}

/**
 * Build the text that is sent to the embedding model: the chunk text plus an
 * optional context prefix. The display text / FTS text remains the raw chunk.
 *
 * @param {string} text chunk display text
 * @param {{ context?: string, chatTitle?: string|null, author?: string|null,
 *   previousText?: string|null }} [meta]
 */
export function buildEmbedText(text, meta = {}) {
  const context = normalizeContext(meta.context)
  const body = typeof text === 'string' ? text : ''
  if (context === 'none') return body
  const lines = []
  const title = clip(meta.chatTitle, 128)
  if (title !== '') lines.push(`Чат: ${title}`)
  if (context === 'topic-author') {
    const author = clip(meta.author, 80)
    if (author !== '') lines.push(`Автор: ${author}`)
  }
  if (context === 'chat-prev') {
    const previous = clip(meta.previousText, 300)
    if (previous !== '') lines.push(`Предыдущее сообщение: ${previous}`)
  }
  if (lines.length === 0) return body
  return `${lines.join('\n')}\n${body}`
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

function avoidSurrogateSplitEnd(text, index) {
  if (index > 0 && index < text.length) {
    if (isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index))) {
      return index - 1
    }
  }
  return index
}

function avoidSurrogateSplitStart(text, index) {
  if (index > 0 && index < text.length) {
    if (isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index))) {
      return index + 1
    }
  }
  return index
}

function isSentenceEnd(text, index) {
  if (index <= 0) return false
  const previous = text[index - 1]
  if (previous === '\n') return true
  if (previous !== '.' && previous !== '!' && previous !== '?' && previous !== '…') return false
  return index >= text.length || /\s/.test(text[index])
}

function findBoundary(text, minEnd, maxEnd, targetEnd) {
  let sentence = null
  let whitespace = null
  for (let index = minEnd; index <= maxEnd; index += 1) {
    if (isSentenceEnd(text, index)) {
      sentence = chooseCloser(sentence, index, targetEnd)
    }
    if (index > 0 && /\s/.test(text[index - 1])) {
      whitespace = chooseCloser(whitespace, index, targetEnd)
    }
  }
  return sentence ?? whitespace ?? maxEnd
}

function chooseCloser(current, candidate, target) {
  if (current === null) return candidate
  return Math.abs(candidate - target) < Math.abs(current - target) ? candidate : current
}

/**
 * Split text into chunks.
 * @param {string} text
 * @param {{ maxChars?: number, windowChars?: number, overlapRatio?: number }} [options]
 * @returns {{ chunkIndex: number, startChar: number, endChar: number, text: string }[]}
 */
export function chunkText(text, options = {}) {
  const source = typeof text === 'string' ? text : ''
  const maxChars = options.maxChars ?? 600
  const windowChars = options.windowChars ?? 500
  const overlapRatio = options.overlapRatio ?? 0.15

  if (!Number.isFinite(maxChars) || maxChars < 1) {
    throw new TypeError('chunkText: maxChars must be a positive number')
  }
  if (!Number.isFinite(windowChars) || windowChars < 1 || windowChars > maxChars) {
    throw new TypeError('chunkText: windowChars must be between 1 and maxChars')
  }
  if (!Number.isFinite(overlapRatio) || overlapRatio < 0 || overlapRatio >= 1) {
    throw new TypeError('chunkText: overlapRatio must be in [0, 1)')
  }
  if (source.trim() === '') return []
  if (source.length <= maxChars) {
    return [{ chunkIndex: 0, startChar: 0, endChar: source.length, text: source }]
  }

  const spread = maxChars - windowChars
  const minChars = Math.max(1, windowChars - spread)
  const chunks = []
  let start = 0

  while (start < source.length) {
    if (source.length - start <= maxChars) {
      const end = source.length
      chunks.push({ chunkIndex: chunks.length, startChar: start, endChar: end, text: source.slice(start, end) })
      break
    }

    const targetEnd = start + windowChars
    const minEnd = Math.min(source.length, start + minChars)
    const maxEnd = Math.min(source.length, start + maxChars)
    let end = findBoundary(source, minEnd, maxEnd, targetEnd)
    end = avoidSurrogateSplitEnd(source, end)
    if (end <= start) {
      const safeEnd = Math.min(source.length, start + 2)
      end = avoidSurrogateSplitEnd(source, safeEnd)
      if (end <= start) end = safeEnd
    }
    chunks.push({ chunkIndex: chunks.length, startChar: start, endChar: end, text: source.slice(start, end) })
    if (end >= source.length) break

    const overlap = Math.round((end - start) * overlapRatio)
    let next = Math.max(start + 1, end - overlap)
    next = avoidSurrogateSplitStart(source, next)
    if (next <= start) next = start + 1
    start = next
  }

  return chunks
}
