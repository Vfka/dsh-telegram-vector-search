/**
 * Read-only agent tools for the Telegram Vector Search.
 *
 * The definitions are plain DSH ToolDefinition objects. They deliberately do
 * not import `@deepseek-ai/dsh-tools`: the plugin already ships its own
 * dependencies and only needs the registry's documented raw-definition shape.
 * Input validation is performed by TelegramArchiveService.
 */
import { AppError } from './errors.js'

const MAX_OUTPUT_CHARS = 24000
const SEARCH_FRAGMENT_CHARS = 600
const SEARCH_CONTEXT_CHARS = 160
const SEARCH_REPLY_CHARS = 140
const CONTEXT_MESSAGE_CHARS = 1500
const CONTEXT_NEIGHBOUR_CHARS = 500
const CONTEXT_REPLY_CHARS = 300
const SEARCH_PARENTS_SHOWN = 2
const SEARCH_CHILDREN_SHOWN = 3

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string' },
  },
  required: ['text'],
}

function clipText(value, maxChars) {
  const line = String(value ?? '').replace(/\s+/gu, ' ').trim()
  if (line.length <= maxChars) return line
  return `${line.slice(0, Math.max(1, maxChars - 1))}…`
}

function isoDate(value) {
  const seconds = Number(value)
  if (!Number.isFinite(seconds)) return 'unknown date'
  const date = new Date(seconds * 1000)
  if (!Number.isFinite(date.getTime())) return 'unknown date'
  return date.toISOString().replace('.000Z', 'Z')
}

function messageId(message) {
  return `[msg ${message.tgId}](${message.link})`
}

function messageLine(message, maxChars) {
  const author = message.author ? ` · ${message.author}` : ''
  const media = message.hasMedia
    ? ` · [media${message.mediaType ? `: ${message.mediaType}` : ''}]`
    : ''
  const text = clipText(message.text, maxChars)
  return `- ${messageId(message)} · ${isoDate(message.date)}${author}${media}: ${text || '(empty message)'}`
}

function indexSummary(index, messageCount) {
  if (index === null || index === undefined) return 'unknown'
  if (index.error) return `error: ${clipText(index.error, 180)}`
  if (!index.tableExists) {
    return Number(messageCount) > 0 ? 'not indexed (vector table is missing)' : 'not indexed (empty)'
  }
  const rows = Number(index.rows ?? 0)
  if (rows === 0) return 'not indexed (0 chunks)'
  const shape = index.indexExists
    ? `${index.indexType ?? 'vector'} index, ${index.numIndexedRows ?? '?'} indexed / ${index.numUnindexedRows ?? '?'} flat`
    : 'exact scan (no IVF index)'
  return `${rows} chunks, ${shape}`
}

function indexingWarning(indexing, subject = 'results') {
  if (!indexing?.active) return ''
  const total = Number(indexing.total ?? 0)
  const processed = Number(indexing.processed ?? 0)
  const amount = total > 0 ? `, ${processed}/${total}` : ''
  return (
    `Warning: ${indexing.type} job is ${indexing.status} (phase ${indexing.phase}${amount}); ` +
    `${subject} may be incomplete until it finishes.`
  )
}

function renderChatList(value) {
  const lines = []
  const count = value.chats.length
  lines.push(`Telegram Vector Search chats: ${count}.`)
  const capabilities = value.capabilities
  lines.push(
    `Search modes available: ${capabilities.modes.join(', ')} ` +
    `(semantic=${capabilities.semantic ? 'yes' : 'no'}; ` +
    `model=${capabilities.model}, dim=${capabilities.dimensions}).`,
  )
  if (capabilities.reason) lines.push(`Semantic search unavailable: ${capabilities.reason}.`)
  const warning = indexingWarning(value.indexing, 'the chat list')
  if (warning !== '') lines.push(warning)
  if (count === 0) {
    lines.push('No chats are imported yet. Import a Telegram JSON export in Settings -> Telegram Vector Search.')
    return lines.join('\n')
  }
  lines.push('')
  for (const chat of value.chats) {
    const name = chat.title ? `${chat.title} (${chat.mnemonic})` : chat.mnemonic
    lines.push(`- ${name}`)
    lines.push(
      `  messages: ${chat.messageCount}; last: ${chat.lastDate === null ? 'unknown' : isoDate(chat.lastDate)}; ` +
      `model: ${chat.embeddingModel ?? 'not embedded'}; dim: ${chat.dim}`,
    )
    lines.push(`  index: ${indexSummary(chat.index, chat.messageCount)}`)
  }
  return lines.join('\n')
}

function renderHitReplies(hit) {
  if (!hit.replies) return []
  const parents = Array.isArray(hit.replies.parents) ? hit.replies.parents : []
  const children = Array.isArray(hit.replies.children) ? hit.replies.children : []
  if (parents.length === 0 && children.length === 0) return []
  const lines = [`   Replies: ${parents.length} parent(s), ${children.length} child(ren).`]
  const shownParents = parents.slice(-SEARCH_PARENTS_SHOWN)
  if (shownParents.length > 0) {
    lines.push(`   Parents (showing ${shownParents.length} of ${parents.length}, closest last):`)
    for (const parent of shownParents) {
      lines.push(`   ${messageLine(parent, SEARCH_REPLY_CHARS)}`)
    }
  }
  const shownChildren = children.slice(0, SEARCH_CHILDREN_SHOWN)
  if (shownChildren.length > 0) {
    lines.push(`   Children (showing ${shownChildren.length} of ${children.length}):`)
    for (const child of shownChildren) {
      lines.push(`   ${messageLine(child, SEARCH_REPLY_CHARS)}`)
    }
  }
  return lines
}

function renderSearchHit(hit, position) {
  const lines = []
  const author = hit.author ? ` · ${hit.author}` : ''
  const media = hit.hasMedia ? ` · [media${hit.mediaType ? `: ${hit.mediaType}` : ''}]` : ''
  const matched = Array.isArray(hit.matchedBy) && hit.matchedBy.length > 0
    ? hit.matchedBy.join(', ')
    : 'unknown'
  lines.push(
    `${position}. ${messageId(hit)} · ${isoDate(hit.date)}${author}${media} · matched: ${matched}`,
  )
  const fragment = clipText(hit.fragment || hit.text, SEARCH_FRAGMENT_CHARS)
  lines.push(`   Fragment: ${fragment || '(empty message)'}`)
  const before = hit.context?.before ?? []
  const after = hit.context?.after ?? []
  if (before.length > 0) {
    lines.push(`   Before (${before.length}):`)
    for (const message of before) {
      lines.push(`   ${messageLine(message, SEARCH_CONTEXT_CHARS)}`)
    }
  }
  if (after.length > 0) {
    lines.push(`   After (${after.length}):`)
    for (const message of after) {
      lines.push(`   ${messageLine(message, SEARCH_CONTEXT_CHARS)}`)
    }
  }
  lines.push(...renderHitReplies(hit))
  return lines.join('\n')
}

function renderSearch(value) {
  const lines = []
  const chat = value.chat
  lines.push(`Telegram Vector Search results in ${chat.title || chat.mnemonic} (${chat.mnemonic})`)
  lines.push(`Query: ${clipText(value.query, 1000)}`)
  const layers = Object.entries(value.layerCounts ?? {})
    .map(([name, count]) => `${name}=${count}`)
    .join(', ')
  lines.push(
    `Mode: ${value.mode}; hits: ${value.hits.length}; topK=${value.limits.topK}; ` +
    `before=${value.limits.before}; after=${value.limits.after}` +
    `${layers === '' ? '' : `; layers: ${layers}`}.`,
  )
  lines.push('Search shows matched fragments; use tg_archive_context for a full message.')
  const warning = indexingWarning(value.indexing)
  if (warning !== '') lines.push(warning)
  if (value.hits.length === 0) {
    lines.push('No messages matched.')
    return lines.join('\n')
  }
  lines.push('')
  let shown = 0
  for (const hit of value.hits) {
    const block = renderSearchHit(hit, shown + 1)
    if (shown > 0 && lines.join('\n').length + block.length + 2 > MAX_OUTPUT_CHARS) break
    lines.push(block)
    lines.push('')
    shown += 1
  }
  if (shown < value.hits.length) {
    lines.push(
      `... ${value.hits.length - shown} more hit(s) omitted because the output limit was reached. ` +
      'Narrow the query, reduce topK/before/after, or use tg_archive_context on a chosen hit.',
    )
  }
  return lines.join('\n').trim()
}

function renderReplies(replies) {
  const lines = []
  if (!replies) return lines
  const parents = Array.isArray(replies.parents) ? replies.parents : []
  const children = Array.isArray(replies.children) ? replies.children : []
  if (parents.length > 0) {
    lines.push(`Parents (${parents.length}):`)
    for (const parent of parents) {
      lines.push(messageLine(parent, CONTEXT_REPLY_CHARS))
    }
  }
  if (children.length > 0) {
    lines.push(`Children (${children.length}):`)
    for (const child of children) {
      const depth = child.depth ? ` · depth ${child.depth}` : ''
      lines.push(`${messageLine(child, CONTEXT_REPLY_CHARS)}${depth}`)
    }
  }
  return lines
}

function renderContext(value) {
  const target = value.message
  const lines = []
  lines.push(`Telegram Vector Search context in ${value.chat.title || value.chat.mnemonic} (${value.chat.mnemonic})`)
  const warning = indexingWarning(value.indexing)
  if (warning !== '') lines.push(warning)
  lines.push(
    `Message: ${messageId(target)} · ${isoDate(target.date)}` +
    `${target.author ? ` · ${target.author}` : ''}` +
    `${target.hasMedia ? ` · [media${target.mediaType ? `: ${target.mediaType}` : ''}]` : ''}` +
    `${target.replyToMsgId === null ? '' : ` · reply to msg ${target.replyToMsgId}`}.`,
  )
  const targetText = clipText(target.text, CONTEXT_MESSAGE_CHARS)
  lines.push(`Text: ${targetText || '(empty message)'}`)
  if (String(target.text ?? '').length > CONTEXT_MESSAGE_CHARS) {
    lines.push(`(Text truncated at ${CONTEXT_MESSAGE_CHARS} characters.)`)
  }

  const appendWindow = (title, items) => {
    if (!Array.isArray(items) || items.length === 0) return
    lines.push(`${title} (${items.length}):`)
    for (const message of items) {
      lines.push(messageLine(message, CONTEXT_NEIGHBOUR_CHARS))
    }
  }
  appendWindow('Before', value.context?.before)
  appendWindow('After', value.context?.after)

  if (value.replies) {
    const replyLines = renderReplies(value.replies)
    if (replyLines.length > 0) {
      lines.push('Reply chain:')
      lines.push(...replyLines)
    } else {
      lines.push('Reply chain: none.')
    }
  }

  let text = lines.join('\n')
  if (text.length > MAX_OUTPUT_CHARS) {
    text = `${text.slice(0, MAX_OUTPUT_CHARS - 120).trimEnd()}\n` +
      '... output truncated because the limit was reached; reduce before/after.'
  }
  return text
}

function defineTextTool({ name, description, parameters, run }) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      try {
        return { text: await run(args ?? {}) }
      } catch (error) {
        if (error instanceof AppError) {
          throw new AppError(
            error.code,
            `${error.code}: ${error.message}`,
            error.status,
            error.details,
          )
        }
        throw error
      }
    },
  }
}

/** Build the three agent tools bound to one service instance. */
export function createArchiveTools(service) {
  const listChats = defineTextTool({
    name: 'tg_archive_list_chats',
    description:
      'List Telegram chats imported into the local archive with their mnemonic, title, message count, ' +
      'last message date, embedding model/dimension and vector index state. Use this first to obtain a ' +
      'chat mnemonic for tg_archive_search or tg_archive_context. Read-only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    run: async () => renderChatList(await service.listToolChats()),
  })

  const search = defineTextTool({
    name: 'tg_archive_search',
    description:
      'Search one imported Telegram chat by meaning and/or words. Modes: hybrid (default; semantic + keyword + ' +
      'exact), semantic, keyword, exact. Returns ranked messages with message ids, dates, authors, matched ' +
      'fragments, Telegram links, short context windows and reply chains. Use keyword or exact when semantic/' +
      'hybrid reports an unavailable embedding API or vector index. Include the Telegram link and message id ' +
      'when citing. Search returns matched fragments; call tg_archive_context for a full message and larger ' +
      'neighbourhood. Read-only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        chat: {
          type: 'string',
          description: 'Chat mnemonic from tg_archive_list_chats.',
        },
        query: {
          type: 'string',
          description: 'What to find. Natural language, keywords, a quoted phrase, a username, URL, or a number.',
        },
        mode: {
          type: 'string',
          enum: ['hybrid', 'semantic', 'keyword', 'exact'],
          description: 'Search mode. Defaults to the archive setting (usually hybrid).',
        },
        topK: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum hits. Defaults to 10; maximum 50.',
        },
        before: {
          type: 'integer',
          minimum: 0,
          maximum: 30,
          description: 'Neighbour messages before each hit. Defaults to 3.',
        },
        after: {
          type: 'integer',
          minimum: 0,
          maximum: 30,
          description: 'Neighbour messages after each hit. Defaults to 5.',
        },
        followReplies: {
          type: 'boolean',
          description: 'Include reply parents/children. Defaults to true.',
        },
        author: {
          type: 'string',
          description: 'Exact author name filter.',
        },
        hasMedia: {
          type: 'boolean',
          description: 'Only messages with attached media (true) or only text messages (false).',
        },
        fromDate: {
          type: 'string',
          description: 'Only messages on/after this ISO-8601 UTC date/time (or Unix seconds; millisecond timestamps are also accepted).',
        },
        toDate: {
          type: 'string',
          description: 'Only messages on/before this ISO-8601 UTC date/time. A date alone includes the whole UTC day.',
        },
        topicId: {
          type: 'integer',
          minimum: 0,
          description: 'Optional Telegram forum topic id.',
        },
      },
      required: ['chat', 'query'],
    },
    run: async (args) => renderSearch(await service.searchArchive(args)),
  })

  const context = defineTextTool({
    name: 'tg_archive_context',
    description:
      'Read one archived Telegram message with its full text, neighbouring messages and reply chain. Use this ' +
      'after tg_archive_search to inspect a hit or its surrounding discussion. Returns Telegram links for the ' +
      'target and neighbours. Read-only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        chat: {
          type: 'string',
          description: 'Chat mnemonic from tg_archive_list_chats.',
        },
        msgId: {
          type: 'integer',
          minimum: 1,
          description: 'Telegram message id (tgId) returned by tg_archive_search or tg_archive_list_chats.',
        },
        before: {
          type: 'integer',
          minimum: 0,
          maximum: 50,
          description: 'Messages before the target. Defaults to 10; maximum 50.',
        },
        after: {
          type: 'integer',
          minimum: 0,
          maximum: 50,
          description: 'Messages after the target. Defaults to 20; maximum 50.',
        },
        followReplies: {
          type: 'boolean',
          description: 'Include reply parents/children. Defaults to true.',
        },
      },
      required: ['chat', 'msgId'],
    },
    run: async (args) => renderContext(await service.getMessageContext(args)),
  })

  return [listChats, search, context]
}
