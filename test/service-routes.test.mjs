import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TelegramArchiveService } from '../dsh-telegram-vector-search/lib/service.js'
import { createRoutes } from '../dsh-telegram-vector-search/lib/routes.js'
import { fakeVector } from './fake-embedding.mjs'
import { Config } from '../dsh-telegram-vector-search/index.js'
import { materializeConfig } from '../dsh-telegram-vector-search/lib/service.js'

const topicExport = readFileSync(new URL('../fixtures/result-topic.json', import.meta.url))
const topicData = JSON.parse(topicExport.toString('utf8'))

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

function createConfigEditor() {
  const edits = []
  const entry = { options: { id: 'telegram-chat-archive', config: {} } }
  const configEditor = {
    edits,
    async edit(target, change) {
      const next = change(target.options.config ?? {})
      target.options.config = next
      edits.push(next)
    },
  }
  return { entry, configEditor, edits }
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

async function setup(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-service-test-'))
  const mock = await startMockEmbeddings()
  const credentials = createCredentials()
  const { entry, configEditor, edits } = createConfigEditor()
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
    ...overrides,
  }
  const service = new TelegramArchiveService({
    config,
    credentials,
    configEditor,
    entry,
  })
  const routes = createRoutes(service)
  return {
    dir,
    mock,
    credentials,
    config,
    service,
    routes,
    edits,
    cleanup: async () => {
      await service.dispose()
      await mock.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function route(routes, path, method) {
  const basePath = path.split('?', 1)[0]
  const found = routes.find((candidate) => candidate.path === basePath && candidate.methods.includes(method))
  assert.ok(found, `route ${method} ${path}`)
  return found
}

async function callJson(routes, path, method, payload) {
  const request = new Request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  })
  const response = await route(routes, path, method).fetch(request)
  return { status: response.status, body: await response.json() }
}

async function callUpload(routes, path, method, bytes, extraHeaders = {}) {
  const request = new Request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/octet-stream', ...extraHeaders },
    body: bytes,
  })
  const response = await route(routes, path, method).fetch(request)
  return { status: response.status, body: await response.json() }
}

async function callGet(routes, path) {
  const request = new Request(`http://localhost${path}`, { method: 'GET' })
  const response = await route(routes, path, 'GET').fetch(request)
  return { status: response.status, body: await response.json() }
}

function tempFiles(dir) {
  try {
    return readdirSync(join(dir, 'tmp'))
  } catch {
    return []
  }
}

test('volatile embedding fields materialize into plain service config', () => {
  const raw = Config({})
  assert.equal(typeof raw.embedding.model.get, 'function')
  const materialized = materializeConfig(raw)
  assert.equal(materialized.embedding.model, 'qwen/qwen3-embedding-8b')
  assert.equal(materialized.embedding.dimensions, 1024)
  assert.equal(typeof materialized.embedding.queryInstruction, 'string')
  assert.equal(materialized.embedding.maxTokensPerRequest, 300000)
  assert.equal(materialized.embedding.concurrency, 4)
})

test('settings routes persist volatile fields and credentials without leaking the key', async () => {
  const ctx = await setup()
  try {
    const initial = await callGet(ctx.routes, '/api/tg-archive/settings')
    assert.equal(initial.status, 200)
    assert.equal(initial.body.ok, true)
    assert.equal(initial.body.settings.model, 'fake/embed-v1')
    assert.equal(initial.body.apiKey.configured, false)
    assert.equal(initial.body.settings.apiKey, undefined)

    const updated = await callJson(ctx.routes, '/api/tg-archive/settings', 'POST', {
      model: 'fake/embed-v2',
      dimensions: 8,
      queryInstruction: 'find messages',
      batchSize: 32,
      concurrency: 8,
      apiKey: 'super-secret-key',
    })
    assert.equal(updated.status, 200)
    assert.equal(updated.body.ok, true)
    assert.equal(updated.body.settings.model, 'fake/embed-v2')
    assert.equal(updated.body.settings.dimensions, 8)
    assert.equal(updated.body.settings.queryInstruction, 'find messages')
    assert.equal(updated.body.settings.concurrency, 8)
    assert.equal(updated.body.apiKey.configured, true)
    assert.equal(ctx.edits.length, 1)
    assert.equal(ctx.credentials.record.kind, 'api-key')
    assert.equal(ctx.credentials.record.key, 'super-secret-key')
    assert.equal(JSON.stringify(updated.body).includes('super-secret-key'), false)

    const check = await callJson(ctx.routes, '/api/tg-archive/settings/check', 'POST', {})
    assert.equal(check.status, 200)
    assert.equal(check.body.ok, true)
    assert.equal(check.body.check.model, 'fake/embed-v2')
    assert.equal(check.body.check.dimensions, 8)
    assert.equal(typeof check.body.check.latencyMs, 'number')

    const invalid = await callJson(ctx.routes, '/api/tg-archive/settings', 'POST', { dimensions: 0 })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.body.ok, false)
    assert.equal(invalid.body.error.code, 'invalid_settings')

    const invalidConcurrency = await callJson(ctx.routes, '/api/tg-archive/settings', 'POST', { concurrency: 0 })
    assert.equal(invalidConcurrency.status, 400)
    assert.equal(invalidConcurrency.body.error.code, 'invalid_settings')

    const cleared = await callJson(ctx.routes, '/api/tg-archive/settings', 'POST', { apiKey: null })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.apiKey.configured, false)
    assert.equal(ctx.credentials.record, undefined)
  } finally {
    await ctx.cleanup()
  }
})

test('peek/import/job/chats routes work end-to-end and do not leave temp files', async () => {
  const ctx = await setup()
  try {
    const empty = await callGet(ctx.routes, '/api/tg-archive/chats')
    assert.equal(empty.status, 200)
    assert.deepEqual(empty.body.chats, [])
    assert.equal(empty.body.lance.state, 'ok')

    const peek = await callUpload(ctx.routes, '/api/tg-archive/peek', 'POST', topicExport)
    assert.equal(peek.status, 200)
    assert.equal(peek.body.sources.length, 1)
    assert.equal(peek.body.sources[0].key, 'single')
    assert.equal(peek.body.sources[0].suggestedMnemonic, 'testovyy-topik')
    assert.equal(peek.body.sources[0].existingMnemonic, null)
    assert.deepEqual(tempFiles(ctx.dir), [])

    const noKey = await callUpload(ctx.routes, '/api/tg-archive/import', 'POST', topicExport)
    assert.equal(noKey.status, 400)
    assert.equal(noKey.body.error.code, 'api_key_missing')
    assert.deepEqual(tempFiles(ctx.dir), [])

    const saved = await callJson(ctx.routes, '/api/tg-archive/settings', 'POST', { apiKey: 'test-key' })
    assert.equal(saved.status, 200)

    const imported = await callUpload(
      ctx.routes,
      '/api/tg-archive/import?chat=single&mnemonic=test-chat',
      'POST',
      topicExport,
    )
    assert.equal(imported.status, 200)
    assert.equal(typeof imported.body.jobId, 'string')
    assert.ok(tempFiles(ctx.dir).length <= 1)

    let job
    while (true) {
      const result = await callGet(ctx.routes, `/api/tg-archive/job?id=${encodeURIComponent(imported.body.jobId)}`)
      assert.equal(result.status, 200)
      job = result.body.job
      if (['done', 'failed', 'cancelled'].includes(job.status)) break
      await wait(25)
    }
    assert.equal(job.status, 'done', job.error ?? '')
    assert.equal(job.result.added, 100)
    assert.equal(job.result.embedded, job.embedded)
    assert.ok(job.tokens > 0)
    assert.equal(job.result.index.tableExists, true)
    assert.equal(job.result.index.rows, job.embedded)
    assert.deepEqual(tempFiles(ctx.dir), [])

    const jobs = await callGet(ctx.routes, '/api/tg-archive/jobs')
    assert.equal(jobs.status, 200)
    assert.equal(jobs.body.jobs[0].id, imported.body.jobId)
    assert.equal(jobs.body.jobs[0].status, 'done')

    const chats = await callGet(ctx.routes, '/api/tg-archive/chats')
    assert.equal(chats.body.chats.length, 1)
    const chat = chats.body.chats[0]
    assert.equal(chat.mnemonic, 'test-chat')
    assert.equal(chat.messageCount, 100)
    assert.equal(chat.dim, 16)
    assert.equal(chat.embeddingModel, 'fake/embed-v1')
    assert.equal(chat.index.tableExists, true)
    assert.equal(chat.index.indexExists, false)
    assert.equal(chat.index.rows, 100)
    assert.equal(typeof chat.lastDate, 'number')

    const peekAgain = await callUpload(ctx.routes, '/api/tg-archive/peek', 'POST', topicExport)
    assert.equal(peekAgain.body.sources[0].existingMnemonic, 'test-chat')

    const before = ctx.mock.requests.length
    const again = await callUpload(
      ctx.routes,
      '/api/tg-archive/import?chat=single&mnemonic=test-chat',
      'POST',
      topicExport,
    )
    assert.equal(again.status, 200)
    let againJob
    while (true) {
      const result = await callGet(ctx.routes, `/api/tg-archive/job?id=${encodeURIComponent(again.body.jobId)}`)
      againJob = result.body.job
      if (['done', 'failed', 'cancelled'].includes(againJob.status)) break
      await wait(25)
    }
    assert.equal(againJob.status, 'done', againJob.error ?? '')
    assert.equal(againJob.result.added, 0)
    assert.equal(againJob.result.skipped, 100)
    assert.equal(ctx.mock.requests.length, before)
    const jobsAgain = await callGet(ctx.routes, '/api/tg-archive/jobs')
    assert.equal(jobsAgain.body.jobs[0].id, again.body.jobId)
    assert.ok(jobsAgain.body.jobs.some((candidate) => candidate.id === imported.body.jobId))
  } finally {
    await ctx.cleanup()
  }
})

test('reembed/rebuild/delete jobs and Lance recovery work through routes', async () => {
  const ctx = await setup()
  try {
    await callJson(ctx.routes, '/api/tg-archive/settings', 'POST', { apiKey: 'test-key' })
    const imported = await callUpload(
      ctx.routes,
      '/api/tg-archive/import?chat=single&mnemonic=test-chat',
      'POST',
      topicExport,
    )
    const waitJob = async (jobId) => {
      while (true) {
        const result = await callGet(ctx.routes, `/api/tg-archive/job?id=${encodeURIComponent(jobId)}`)
        if (['done', 'failed', 'cancelled'].includes(result.body.job.status)) return result.body.job
        await wait(25)
      }
    }
    const importJob = await waitJob(imported.body.jobId)
    assert.equal(importJob.status, 'done', importJob.error ?? '')
    const chat = (await callGet(ctx.routes, '/api/tg-archive/chats')).body.chats[0]

    const reembed = await callJson(ctx.routes, '/api/tg-archive/chats/reembed', 'POST', { mnemonic: chat.mnemonic })
    assert.equal(reembed.status, 200)
    const reembedJob = await waitJob(reembed.body.jobId)
    assert.equal(reembedJob.status, 'done', reembedJob.error ?? '')
    assert.equal(reembedJob.result.embedded, 100)
    assert.equal(reembedJob.result.index.tableExists, true)

    const rebuild = await callJson(ctx.routes, '/api/tg-archive/chats/rebuild-index', 'POST', { mnemonic: chat.mnemonic })
    assert.equal(rebuild.status, 200)
    const rebuildJob = await waitJob(rebuild.body.jobId)
    assert.equal(rebuildJob.status, 'done', rebuildJob.error ?? '')
    assert.equal(rebuildJob.result.rebuilt, false)
    assert.equal(rebuildJob.result.index.tableExists, true)

    await ctx.service.store.dropTable(chat.id)
    const restored = await callJson(ctx.routes, '/api/tg-archive/chats/rebuild-index', 'POST', { mnemonic: chat.mnemonic })
    const restoredJob = await waitJob(restored.body.jobId)
    assert.equal(restoredJob.status, 'done', restoredJob.error ?? '')
    assert.equal(restoredJob.result.action, 'reembed')
    assert.ok(restoredJob.result.embedded > 0)
    const afterRestore = (await callGet(ctx.routes, '/api/tg-archive/chats')).body.chats[0]
    assert.equal(afterRestore.index.tableExists, true)

    const removed = await callJson(ctx.routes, '/api/tg-archive/chats/delete', 'POST', { mnemonic: chat.mnemonic })
    assert.equal(removed.status, 200)
    const deleteJob = await waitJob(removed.body.jobId)
    assert.equal(deleteJob.status, 'done', deleteJob.error ?? '')
    assert.equal(deleteJob.result.lance.dropped, true)
    assert.deepEqual((await callGet(ctx.routes, '/api/tg-archive/chats')).body.chats, [])
    assert.equal(await ctx.service.store.tableExists(chat.id), false)
  } finally {
    await ctx.cleanup()
  }
})

test('upload limit and missing job/chats errors use stable HTTP envelopes', async () => {
  const ctx = await setup({
    import: { maxFileBytes: 64, batchSize: 20 },
  })
  try {
    const tooLarge = await callUpload(ctx.routes, '/api/tg-archive/peek', 'POST', topicExport)
    assert.equal(tooLarge.status, 413)
    assert.equal(tooLarge.body.ok, false)
    assert.equal(tooLarge.body.error.code, 'file_too_large')
    assert.deepEqual(tempFiles(ctx.dir), [])

    const missingJob = await callGet(ctx.routes, '/api/tg-archive/job?id=missing')
    assert.equal(missingJob.status, 404)
    assert.equal(missingJob.body.error.code, 'job_not_found')

    const missingChat = await callJson(ctx.routes, '/api/tg-archive/chats/reembed', 'POST', { mnemonic: 'nope' })
    assert.equal(missingChat.status, 404)
    assert.equal(missingChat.body.error.code, 'chat_not_found')
  } finally {
    await ctx.cleanup()
  }
})
