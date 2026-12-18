import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TelegramArchiveService } from '../dsh-telegram-vector-search/lib/service.js'
import { createArchiveTools } from '../dsh-telegram-vector-search/lib/tools.js'
import { fakeVector } from './fake-embedding.mjs'

const fixturePath = new URL('../fixtures/result-topic.json', import.meta.url).pathname
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'))
const MESSAGE = fixture.messages.find((message) => message.id === 1001)

function wait(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await wait(20)
  }
}

async function startMockEmbeddings() {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const inputs = Array.isArray(body.input) ? body.input : [body.input]
    const dims = Number(body.dimensions) || 16
    requests.push({ count: inputs.length, model: body.model, dimensions: dims })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      object: 'list',
      model: body.model,
      data: inputs.map((text, index) => ({
        object: 'embedding',
        index,
        embedding: fakeVector(text, dims),
      })),
      usage: {
        prompt_tokens: inputs.length * 10,
        total_tokens: inputs.length * 10,
      },
    }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

function createCredentials(initial) {
  let record = initial
  return {
    get record() { return record },
    set record(value) { record = value },
    async readRecord() { return record },
    async describeRecord() {
      return record === undefined
        ? { configured: false, writable: true }
        : { configured: true, kind: record.kind, writable: true }
    },
    async modifyRecord(_key, mutate) {
      record = await mutate(record)
      return record
    },
    async deleteRecord() { record = undefined },
  }
}

function configFor(dir, mock, overrides = {}) {
  return {
    dbPath: join(dir, 'archive.sqlite'),
    lance: {
      enabled: true,
      dataDir: join(dir, 'lance'),
      index: { minRows: 100000, distanceType: 'cosine', numPartitions: 0, numSubVectors: 0 },
      oversampleFactor: 10,
      refineFactor: 5,
    },
    embedding: {
      baseUrl: mock.baseUrl,
      model: 'fake/embed-v1',
      dimensions: 16,
      queryInstruction: 'find relevant messages',
      batchSize: 32,
      maxTokensPerRequest: 300000,
      messageBatchSize: 500,
      pricePerMillionTokens: 0.01,
      maxRetries: 1,
      timeoutMs: 10000,
    },
    import: { maxFileBytes: 5 * 1024 * 1024, batchSize: 20 },
    chunk: { maxChars: 600, windowChars: 500, overlapRatio: 0.15, context: 'none' },
    search: { mode: 'hybrid', rrfK: 60, semanticWeight: 1, keywordWeight: 0.8, exactWeight: 1 },
    toolDefaults: { topK: 10, before: 3, after: 5, contextBefore: 10, contextAfter: 20 },
    ...overrides,
  }
}

async function setup(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-tools-test-'))
  const mock = await startMockEmbeddings()
  const credentials = createCredentials(
    options.withKey === false ? undefined : { kind: 'api-key', key: 'secret-tools-key' },
  )
  const config = configFor(dir, mock, options.config)
  const service = new TelegramArchiveService({ config, credentials })
  const uploadPath = join(dir, 'upload.json')
  copyFileSync(fixturePath, uploadPath)
  return {
    dir,
    mock,
    credentials,
    config,
    service,
    uploadPath,
    cleanup: async () => {
      await service.dispose()
      await mock.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function importFixture(ctx, mnemonic = 'testovyy-topik') {
  const job = await ctx.service.enqueueImport({
    filePath: ctx.uploadPath,
    chatKey: 'single',
    mnemonic,
  })
  await waitFor(() => {
    const current = ctx.service.getJob(job.id)
    return current.status === 'done' || current.status === 'failed' || current.status === 'cancelled'
  })
  const finished = ctx.service.getJob(job.id)
  assert.equal(finished.status, 'done', finished.error ?? '')
  return finished
}

function chatDate(ctx, tgId) {
  const row = ctx.service.db.prepare(
    'SELECT m.date FROM messages m JOIN chats c ON c.id = m.chat_id WHERE m.tg_id = ?',
  ).get(tgId)
  return Number(row.date)
}

test('listToolChats reports chats, index state and search capabilities without secrets', async () => {
  const ctx = await setup()
  try {
    const empty = await ctx.service.listToolChats()
    assert.deepEqual(empty.chats, [])
    assert.deepEqual(empty.capabilities.modes, ['keyword', 'exact', 'semantic', 'hybrid'])
    assert.equal(empty.indexing.active, false)

    await importFixture(ctx)
    const listed = await ctx.service.listToolChats()
    assert.equal(listed.chats.length, 1)
    const chat = listed.chats[0]
    assert.equal(chat.mnemonic, 'testovyy-topik')
    assert.equal(chat.messageCount, 100)
    assert.ok(chat.index.rows > 0)
    assert.equal(chat.embeddingModel, 'fake/embed-v1')
    assert.equal(listed.capabilities.semantic, true)
    assert.ok(listed.capabilities.modes.includes('hybrid'))
    assert.equal(JSON.stringify(listed).includes('secret-tools-key'), false)

    const [listTool] = createArchiveTools(ctx.service)
    const output = await listTool.execute({})
    assert.match(output.text, /testovyy-topik/)
    assert.match(output.text, /messages: 100/)
    assert.match(output.text, /Search modes available:/)
    assert.equal(output.text.includes('secret-tools-key'), false)
  } finally {
    await ctx.cleanup()
  }
})

test('searchArchive supports every layer, filters and safe output limits', async () => {
  const ctx = await setup()
  try {
    await importFixture(ctx)
    const chat = 'testovyy-topik'
    const keyword = await ctx.service.searchArchive({
      chat,
      query: 'кириллицей',
      mode: 'keyword',
      topK: 5,
      before: 1,
      after: 1,
    })
    assert.equal(keyword.mode, 'keyword')
    assert.ok(keyword.hits.some((hit) => hit.tgId === 1001))
    const firstHit = keyword.hits.find((hit) => hit.tgId === 1001)
    assert.equal(firstHit.link, 'https://t.me/c/9900000001/1000/1001')
    assert.ok(firstHit.matchedBy.includes('keyword'))
    assert.ok(firstHit.fragment.length > 0)
    assert.equal('layers' in firstHit, false)

    const exact = await ctx.service.searchArchive({
      chat,
      query: '"предложение номер 10"',
      mode: 'exact',
      topK: 5,
      before: 0,
      after: 0,
    })
    assert.ok(exact.hits.some((hit) => hit.tgId === 1016))

    const semantic = await ctx.service.searchArchive({
      chat,
      query: 'кириллицей',
      mode: 'semantic',
      topK: 5,
      before: 0,
      after: 0,
    })
    assert.equal(semantic.mode, 'semantic')
    assert.ok(semantic.hits.length > 0)

    const hybrid = await ctx.service.searchArchive({
      chat,
      query: 'кириллицей',
      mode: 'hybrid',
      topK: 5,
      before: 0,
      after: 0,
    })
    assert.equal(hybrid.mode, 'hybrid')
    assert.ok(hybrid.hits.length > 0)

    const author = await ctx.service.searchArchive({
      chat,
      query: 'заполняющее',
      mode: 'keyword',
      author: 'Анна',
      topK: 10,
      before: 0,
      after: 0,
    })
    assert.ok(author.hits.length > 0)
    assert.ok(author.hits.every((hit) => hit.author === 'Анна'))

    const media = await ctx.service.searchArchive({
      chat,
      query: 'Фото склона',
      mode: 'keyword',
      hasMedia: true,
      topK: 5,
      before: 0,
      after: 0,
    })
    assert.ok(media.hits.some((hit) => hit.tgId === 1003))
    assert.ok(media.hits.every((hit) => hit.hasMedia === true))

    const when = chatDate(ctx, 1001)
    const dated = await ctx.service.searchArchive({
      chat,
      query: 'кириллицей',
      mode: 'keyword',
      fromDate: when,
      toDate: when,
      topK: 10,
      before: 0,
      after: 0,
    })
    assert.ok(dated.hits.length > 0)
    assert.ok(dated.hits.every((hit) => hit.date === when))

    const datedIso = await ctx.service.searchArchive({
      chat,
      query: 'кириллицей',
      mode: 'keyword',
      fromDate: new Date(when * 1000).toISOString(),
      toDate: new Date(when * 1000).toISOString(),
      topK: 10,
      before: 0,
      after: 0,
    })
    assert.ok(datedIso.hits.some((hit) => hit.tgId === 1001))

    const bounded = await ctx.service.searchArchive({
      chat,
      query: 'кириллицей',
      mode: 'keyword',
      topK: 1000,
      before: 100,
      after: 100,
    })
    assert.equal(bounded.limits.topK, 50)
    assert.equal(bounded.limits.before, 30)
    assert.equal(bounded.limits.after, 30)

    const [, searchTool] = createArchiveTools(ctx.service)
    const output = await searchTool.execute({
      chat,
      query: 'кириллицей',
      mode: 'hybrid',
      topK: 3,
      before: 1,
      after: 1,
    })
    assert.match(output.text, /Telegram Vector Search results/)
    assert.match(output.text, /matched:/)
    assert.match(output.text, /https:\/\/t\.me\/c\//)
    assert.match(output.text, /2025-01-01T/)
    assert.equal(output.text.includes('"scoreRaw"'), false)
    assert.equal(output.text.includes('secret-tools-key'), false)
    assert.ok(output.text.length < 24000)

    const large = await searchTool.execute({
      chat,
      query: 'заполняющее',
      mode: 'keyword',
      topK: 50,
      before: 30,
      after: 30,
      followReplies: true,
    })
    assert.ok(large.text.length <= 24500)
    assert.match(large.text, /omitted|truncated/)
  } finally {
    await ctx.cleanup()
  }
})

test('searchArchive validates tool arguments with stable codes', async () => {
  const ctx = await setup()
  try {
    await importFixture(ctx)
    await assert.rejects(
      () => ctx.service.searchArchive({ chat: 'missing', query: 'x' }),
      (error) => error.code === 'chat_not_found' && /Available:/.test(error.message),
    )
    await assert.rejects(
      () => ctx.service.searchArchive({ chat: 'testovyy-topik', query: '   ' }),
      (error) => error.code === 'invalid_tool_args',
    )
    await assert.rejects(
      () => ctx.service.searchArchive({ chat: 'testovyy-topik', query: 'x', mode: 'fuzzy' }),
      (error) => error.code === 'invalid_tool_args',
    )
    await assert.rejects(
      () => ctx.service.searchArchive({ chat: 'testovyy-topik', query: 'x', fromDate: 'not-a-date' }),
      (error) => error.code === 'invalid_tool_args',
    )
    await assert.rejects(
      () => ctx.service.searchArchive({
        chat: 'testovyy-topik',
        query: 'x',
        fromDate: '2026-01-02',
        toDate: '2026-01-01',
      }),
      (error) => error.code === 'invalid_tool_args',
    )
    const clamped = await ctx.service.searchArchive({
      chat: 'testovyy-topik',
      query: 'кириллицей',
      mode: 'keyword',
      topK: 0,
      before: -1,
      after: -1,
    })
    assert.equal(clamped.limits.topK, 1)
    assert.equal(clamped.limits.before, 0)
    assert.equal(clamped.limits.after, 0)
  } finally {
    await ctx.cleanup()
  }
})

test('getMessageContext returns the target, neighbours, reply chains and tool output', async () => {
  const ctx = await setup()
  try {
    await importFixture(ctx)
    const result = await ctx.service.getMessageContext({
      chat: 'testovyy-topik',
      msgId: 1001,
      before: 1,
      after: 1,
    })
    assert.equal(result.message.tgId, 1001)
    assert.equal(result.message.text, MESSAGE.text)
    assert.ok(result.context.before.some((message) => message.tgId === 1000))
    assert.ok(result.context.after.some((message) => message.tgId === 1002))
    assert.ok(result.replies.children.some((message) => message.tgId === 1002))
    assert.equal(result.message.link, 'https://t.me/c/9900000001/1000/1001')

    const [, , contextTool] = createArchiveTools(ctx.service)
    const output = await contextTool.execute({
      chat: 'testovyy-topik',
      msgId: 1001,
      before: 2,
      after: 2,
    })
    assert.match(output.text, /Telegram Vector Search context/)
    assert.match(output.text, /Text: Привет/)
    assert.match(output.text, /Reply chain:/)
    assert.match(output.text, /https:\/\/t\.me\/c\//)

    await assert.rejects(
      () => ctx.service.getMessageContext({ chat: 'testovyy-topik', msgId: 999999 }),
      (error) => error.code === 'message_not_found',
    )
    await assert.rejects(
      () => ctx.service.getMessageContext({ chat: 'testovyy-topik', msgId: 0 }),
      (error) => error.code === 'invalid_tool_args',
    )
  } finally {
    await ctx.cleanup()
  }
})

test('keyword and exact work without an API key; semantic and hybrid fail explicitly', async () => {
  const ctx = await setup()
  try {
    await importFixture(ctx)
    ctx.credentials.record = undefined

    const keyword = await ctx.service.searchArchive({
      chat: 'testovyy-topik',
      query: 'кириллицей',
      mode: 'keyword',
      topK: 3,
      before: 0,
      after: 0,
    })
    assert.ok(keyword.hits.length > 0)

    const exact = await ctx.service.searchArchive({
      chat: 'testovyy-topik',
      query: 'кириллицей',
      mode: 'exact',
      topK: 3,
      before: 0,
      after: 0,
    })
    assert.ok(exact.hits.length > 0)

    await assert.rejects(
      () => ctx.service.searchArchive({
        chat: 'testovyy-topik',
        query: 'кириллицей',
        mode: 'semantic',
      }),
      (error) => error.code === 'api_key_missing',
    )
    await assert.rejects(
      () => ctx.service.searchArchive({
        chat: 'testovyy-topik',
        query: 'кириллицей',
        mode: 'hybrid',
      }),
      (error) => error.code === 'api_key_missing',
    )

    const listed = await ctx.service.listToolChats()
    assert.equal(listed.capabilities.semantic, false)
    assert.match(listed.capabilities.reason, /API key/i)
    assert.deepEqual(listed.capabilities.modes, ['keyword', 'exact'])

    const [, searchTool] = createArchiveTools(ctx.service)
    await assert.rejects(
      () => searchTool.execute({
        chat: 'testovyy-topik',
        query: 'кириллицей',
        mode: 'hybrid',
      }),
      (error) => error.code === 'api_key_missing' &&
        error.message.startsWith('api_key_missing:'),
    )
    const ok = await searchTool.execute({
      chat: 'testovyy-topik',
      query: 'кириллицей',
      mode: 'keyword',
    })
    assert.match(ok.text, /Mode: keyword/)
  } finally {
    await ctx.cleanup()
  }
})

test('a disabled vector index still supports keyword search and reports the reason', async () => {
  const ctx = await setup()
  try {
    await importFixture(ctx)
    const config = configFor(ctx.dir, ctx.mock, {
      lance: {
        enabled: false,
        dataDir: join(ctx.dir, 'lance'),
        index: { minRows: 100000, distanceType: 'cosine', numPartitions: 0, numSubVectors: 0 },
        oversampleFactor: 10,
        refineFactor: 5,
      },
    })
    const service = new TelegramArchiveService({ config, credentials: ctx.credentials })
    try {
      const keyword = await service.searchArchive({
        chat: 'testovyy-topik',
        query: 'кириллицей',
        mode: 'keyword',
        topK: 3,
        before: 0,
        after: 0,
      })
      assert.ok(keyword.hits.length > 0)
      const listed = await service.listToolChats()
      assert.equal(listed.capabilities.semantic, false)
      assert.match(listed.capabilities.reason, /disabled/)
      await assert.rejects(
        () => service.searchArchive({
          chat: 'testovyy-topik',
          query: 'кириллицей',
          mode: 'semantic',
        }),
        (error) => error.code === 'lance_unavailable',
      )
    } finally {
      await service.dispose()
    }
  } finally {
    await ctx.cleanup()
  }
})

test('tool definitions expose names, schemas and a text renderer', () => {
  const ctx = createArchiveTools({})
  assert.deepEqual(ctx.map((tool) => tool.name), [
    'tg_archive_list_chats',
    'tg_archive_search',
    'tg_archive_context',
  ])
  for (const tool of ctx) {
    assert.equal(typeof tool.description, 'string')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.execute, 'function')
    assert.deepEqual(tool.output.render({}, { text: 'hello' }), [{ type: 'text', text: 'hello' }])
    assert.equal(tool.output.schema.properties.text.type, 'string')
  }
  const search = ctx.find((tool) => tool.name === 'tg_archive_search')
  assert.deepEqual(search.parameters.required, ['chat', 'query'])
  assert.deepEqual(search.parameters.properties.mode.enum, ['hybrid', 'semantic', 'keyword', 'exact'])
  assert.equal(search.parameters.additionalProperties, false)
})
