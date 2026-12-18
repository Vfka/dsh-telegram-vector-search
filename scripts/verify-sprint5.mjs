#!/usr/bin/env node
// Sprint 5 verification: read-only agent tools over a real temp SQLite/Lance
// archive with a local mock embeddings endpoint.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TelegramArchiveService } from '../dsh-telegram-vector-search/lib/service.js'
import { createArchiveTools } from '../dsh-telegram-vector-search/lib/tools.js'
import { fakeVector } from '../test/fake-embedding.mjs'

const root = new URL('..', import.meta.url)
const fixturePath = new URL('fixtures/result-topic.json', root).pathname

function wait(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, timeoutMs = 10000) {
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

function createCredentials() {
  let record = { kind: 'api-key', key: 'verify-sprint5-key' }
  return {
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
    clear() { record = undefined },
  }
}

const report = {
  sprint: 5,
  startedAt: new Date().toISOString(),
  result: null,
}

const dir = mkdtempSync(join(tmpdir(), 'tg-verify5-'))
const mock = await startMockEmbeddings()
const credentials = createCredentials()
const config = {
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
}
const service = new TelegramArchiveService({ config, credentials })

try {
  const uploadPath = join(dir, 'upload.json')
  copyFileSync(fixturePath, uploadPath)
  const job = await service.enqueueImport({
    filePath: uploadPath,
    chatKey: 'single',
    mnemonic: 'testovyy-topik',
  })
  await waitFor(() => {
    const current = service.getJob(job.id)
    return current.status === 'done' || current.status === 'failed' || current.status === 'cancelled'
  })
  const finished = service.getJob(job.id)
  assert.equal(finished.status, 'done', finished.error ?? '')

  const tools = createArchiveTools(service)
  const [listTool, searchTool, contextTool] = tools
  assert.deepEqual(tools.map((tool) => tool.name), [
    'tg_archive_list_chats',
    'tg_archive_search',
    'tg_archive_context',
  ])

  const listed = await listTool.execute({})
  assert.match(listed.text, /testovyy-topik/)
  assert.match(listed.text, /messages: 100/)
  assert.match(listed.text, /Search modes available:/)
  assert.equal(listed.text.includes('verify-sprint5-key'), false)

  const keyword = await searchTool.execute({
    chat: 'testovyy-topik',
    query: 'кириллицей',
    mode: 'keyword',
    topK: 3,
    before: 1,
    after: 1,
  })
  assert.match(keyword.text, /Mode: keyword/)
  assert.match(keyword.text, /msg 1001/)
  assert.match(keyword.text, /https:\/\/t\.me\/c\//)
  assert.equal(keyword.text.includes('verify-sprint5-key'), false)
  assert.equal(keyword.text.includes('scoreRaw'), false)

  const hybrid = await searchTool.execute({
    chat: 'testovyy-topik',
    query: 'кириллицей',
    mode: 'hybrid',
    topK: 3,
    before: 0,
    after: 0,
  })
  assert.match(hybrid.text, /Mode: hybrid/)
  assert.match(hybrid.text, /hits: [1-9]/)

  const context = await contextTool.execute({
    chat: 'testovyy-topik',
    msgId: 1001,
    before: 1,
    after: 1,
  })
  assert.match(context.text, /Telegram Vector Search context/)
  assert.match(context.text, /Text: Привет/)
  assert.match(context.text, /Reply chain:/)
  assert.match(context.text, /https:\/\/t\.me\/c\//)

  await assert.rejects(
    () => contextTool.execute({ chat: 'testovyy-topik', msgId: 999999 }),
    (error) => error.code === 'message_not_found',
  )

  credentials.clear()
  const keywordWithoutKey = await searchTool.execute({
    chat: 'testovyy-topik',
    query: 'кириллицей',
    mode: 'keyword',
  })
  assert.match(keywordWithoutKey.text, /msg 1001/)
  await assert.rejects(
    () => searchTool.execute({ chat: 'testovyy-topik', query: 'кириллицей', mode: 'hybrid' }),
    (error) => error.code === 'api_key_missing',
  )

  report.result = {
    status: 'ok',
    tools: tools.map((tool) => tool.name),
    imported: {
      added: finished.result.added,
      messages: finished.result.messageCount,
    },
    search: {
      keywordCharacters: keyword.text.length,
      hybridCharacters: hybrid.text.length,
      contextCharacters: context.text.length,
      telegramLinks: /https:\/\/t\.me\/c\//.test(keyword.text),
    },
    noKey: { keywordWorks: true, hybridError: 'api_key_missing' },
    embeddingRequests: mock.requests.length,
  }
} catch (error) {
  report.result = { status: 'failed', error: String(error?.stack ?? error) }
  process.exitCode = 1
} finally {
  await service.dispose()
  await mock.close()
  rmSync(dir, { recursive: true, force: true })
}

console.log(JSON.stringify(report, null, 2))
