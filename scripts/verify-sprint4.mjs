#!/usr/bin/env node
// Sprint 4 verification: routes + service + jobs + streaming uploads with a
// local mock embeddings endpoint and temporary SQLite/LanceDB directories.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TelegramArchiveService } from '../dsh-telegram-vector-search/lib/service.js'
import { createRoutes } from '../dsh-telegram-vector-search/lib/routes.js'
import { fakeVector } from '../test/fake-embedding.mjs'

const root = new URL('..', import.meta.url)
const exportBytes = readFileSync(new URL('fixtures/result-topic.json', root))

function wait(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms))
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
        prompt_tokens: inputs.reduce((sum, text) => sum + Math.ceil(text.length / 4), 0),
        total_tokens: inputs.reduce((sum, text) => sum + Math.ceil(text.length / 4), 0),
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
  let record
  return {
    get record() { return record },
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

function createEditor() {
  const entry = { options: { id: 'telegram-chat-archive', config: {} } }
  const edits = []
  return {
    entry,
    edits,
    editor: {
      async edit(target, change) {
        const next = change(target.options.config ?? {})
        target.options.config = next
        edits.push(next)
      },
    },
  }
}

function routeFor(routes, path, method) {
  const base = path.split('?', 1)[0]
  const found = routes.find((route) => route.path === base && route.methods.includes(method))
  assert.ok(found, `missing route ${method} ${path}`)
  return found
}

async function call(routes, path, method, options = {}) {
  const headers = {}
  if (options.json !== undefined) headers['content-type'] = 'application/json'
  if (options.bytes !== undefined) headers['content-type'] = 'application/octet-stream'
  const request = new Request(`http://localhost${path}`, {
    method,
    headers: { ...headers, ...(options.headers ?? {}) },
    body: options.json === undefined
      ? (options.bytes === undefined ? undefined : options.bytes)
      : JSON.stringify(options.json),
  })
  const response = await routeFor(routes, path, method).fetch(request)
  return { status: response.status, body: await response.json() }
}

function tempFiles(dir) {
  try {
    return readdirSync(join(dir, 'tmp'))
  } catch {
    return []
  }
}

async function waitJob(routes, jobId) {
  while (true) {
    const result = await call(routes, `/api/tg-archive/job?id=${encodeURIComponent(jobId)}`, 'GET')
    assert.equal(result.status, 200)
    if (['done', 'failed', 'cancelled'].includes(result.body.job.status)) return result.body.job
    await wait(25)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'tg-archive-verify4-'))
const mock = await startMockEmbeddings()
const credentials = createCredentials()
const { entry, editor, edits } = createEditor()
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
  toolDefaults: { topK: 20, before: 10, after: 20 },
}
const service = new TelegramArchiveService({ config, credentials, configEditor: editor, entry })
const routes = createRoutes(service)
const report = {}

try {
  const settings = await call(routes, '/api/tg-archive/settings', 'GET')
  assert.equal(settings.status, 200)
  assert.equal(settings.body.apiKey.configured, false)

  const peek = await call(routes, '/api/tg-archive/peek', 'POST', { bytes: exportBytes })
  assert.equal(peek.status, 200)
  assert.equal(peek.body.sources[0].suggestedMnemonic, 'testovyy-topik')
  assert.deepEqual(tempFiles(dir), [])

  const noKey = await call(routes, '/api/tg-archive/import?chat=single', 'POST', { bytes: exportBytes })
  assert.equal(noKey.status, 400)
  assert.equal(noKey.body.error.code, 'api_key_missing')
  assert.deepEqual(tempFiles(dir), [])

  const saved = await call(routes, '/api/tg-archive/settings', 'POST', {
    json: { apiKey: 'verify-secret', batchSize: 32, queryInstruction: 'find messages' },
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.apiKey.configured, true)
  assert.equal(JSON.stringify(saved.body).includes('verify-secret'), false)
  assert.equal(edits.length, 1)

  const check = await call(routes, '/api/tg-archive/settings/check', 'POST', { json: {} })
  assert.equal(check.status, 200)
  assert.equal(check.body.check.model, 'fake/embed-v1')

  const imported = await call(routes, '/api/tg-archive/import?chat=single&mnemonic=verify-chat', 'POST', {
    bytes: exportBytes,
  })
  assert.equal(imported.status, 200)
  const importJob = await waitJob(routes, imported.body.jobId)
  assert.equal(importJob.status, 'done', importJob.error ?? '')
  assert.equal(importJob.result.added, 100)
  assert.deepEqual(tempFiles(dir), [])

  const chats = await call(routes, '/api/tg-archive/chats', 'GET')
  assert.equal(chats.body.chats.length, 1)
  const chat = chats.body.chats[0]
  assert.equal(chat.messageCount, 100)
  assert.equal(chat.index.tableExists, true)

  const before = mock.requests.length
  const reimport = await call(routes, '/api/tg-archive/import?chat=single&mnemonic=verify-chat', 'POST', {
    bytes: exportBytes,
  })
  const reimportJob = await waitJob(routes, reimport.body.jobId)
  assert.equal(reimportJob.status, 'done')
  assert.equal(reimportJob.result.added, 0)
  assert.equal(mock.requests.length, before)

  await service.store.dropTable(chat.id)
  const rebuild = await call(routes, '/api/tg-archive/chats/rebuild-index', 'POST', {
    json: { mnemonic: chat.mnemonic },
  })
  const rebuildJob = await waitJob(routes, rebuild.body.jobId)
  assert.equal(rebuildJob.status, 'done', rebuildJob.error ?? '')
  assert.equal(rebuildJob.result.action, 'reembed')
  assert.equal((await call(routes, '/api/tg-archive/chats', 'GET')).body.chats[0].index.tableExists, true)

  const removed = await call(routes, '/api/tg-archive/chats/delete', 'POST', {
    json: { mnemonic: chat.mnemonic },
  })
  const deleteJob = await waitJob(routes, removed.body.jobId)
  assert.equal(deleteJob.status, 'done', deleteJob.error ?? '')
  assert.equal(deleteJob.result.lance.dropped, true)
  assert.deepEqual((await call(routes, '/api/tg-archive/chats', 'GET')).body.chats, [])
  assert.deepEqual(tempFiles(dir), [])

  report.result = {
    status: 'ok',
    routes: routes.length,
    import: {
      added: importJob.result.added,
      embedded: importJob.embedded,
      tokens: importJob.tokens,
    },
    reimport: { added: reimportJob.result.added, skipped: reimportJob.result.skipped },
    settings: { checkModel: check.body.check.model, keyMasked: true },
    rebuild: { action: rebuildJob.result.action, embedded: rebuildJob.result.embedded },
    delete: { chatsRemaining: 0, tempFilesRemaining: 0 },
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
