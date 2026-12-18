#!/usr/bin/env node
// Sprint 3 verification: real HTTP embeddings mock, SQLite v2, LanceDB writes,
// adaptive index, optimize/reconcile, all search layers, rebuild/delete.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../dsh-telegram-vector-search/lib/db.js'
import { runImport, deleteChat } from '../dsh-telegram-vector-search/lib/import.js'
import { LanceStore } from '../dsh-telegram-vector-search/lib/lance.js'
import { searchMessages } from '../dsh-telegram-vector-search/lib/search.js'
import { createEmbeddingClient } from '../dsh-telegram-vector-search/lib/embed.js'
import { fakeVector } from '../test/fake-embedding.mjs'

const root = new URL('..', import.meta.url)
const topic = JSON.parse(readFileSync(new URL('fixtures/result-topic.json', root), 'utf8'))
const dimensions = 16

function startMockEmbeddings() {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const inputs = Array.isArray(body.input) ? body.input : [body.input]
    requests.push({ count: inputs.length, dimensions: body.dimensions })
    const data = inputs.map((text, index) => ({
      object: 'embedding',
      index,
      embedding: fakeVector(text, body.dimensions ?? dimensions),
    }))
    const tokens = inputs.reduce((sum, text) => sum + Math.ceil(text.length / 2), 0)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      object: 'list',
      model: body.model,
      data,
      usage: { prompt_tokens: tokens, total_tokens: tokens },
    }))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    resolve({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      requests,
      close: () => new Promise((done) => server.close(done)),
    })
  }))
}

function vectorRows(chatId, count) {
  return Array.from({ length: count }, (_, index) => ({
    tg_id: chatId * 1000 + index,
    chunk_index: 0,
    start_char: 0,
    end_char: 10,
    embed_text_hash: `hash-${chatId}-${index}`,
    date: 1000 + index,
    has_media: 0,
    topic_id: null,
    author: 'Анна',
    author_id: 'u1',
    vector: fakeVector(`row ${index} ${chatId}`, dimensions),
  }))
}

function count(db, sql, ...params) {
  return Number(db.prepare(sql).get(...params).n)
}

const report = {}
const dir = mkdtempSync(join(tmpdir(), 'tg-archive-verify3-'))
const db = openDatabase(join(dir, 'archive.sqlite'))
const mock = await startMockEmbeddings()
const client = createEmbeddingClient({
  baseUrl: mock.baseUrl,
  apiKey: 'verify-key',
  model: 'fake/embed-v1',
  dimensions,
  batchSize: 32,
})
const config = {
  embedding: { model: 'fake/embed-v1', dimensions, pricePerMillionTokens: 0.02 },
  chunk: { maxChars: 600, windowChars: 500, overlapRatio: 0.15, context: 'none' },
  lance: {
    enabled: true,
    dataDir: join(dir, 'lance'),
    index: { minRows: 100000, distanceType: 'cosine' },
  },
}
const store = new LanceStore({ config })

try {
  const imported = await runImport(db, topic, { config, embeddingClient: client, batchSize: 20 })
  assert.equal(imported.status, 'done', imported.error ?? '')
  assert.ok(imported.embedded > 0)
  const chat = db.prepare('SELECT * FROM chats').get()
  const expectedChunks = count(db, 'SELECT COALESCE(SUM(chunk_count),0) AS n FROM messages WHERE chat_id = ?', chat.id)
  assert.equal(await store.countRows(chat.id), expectedChunks)
  assert.equal(chat.dim, dimensions)
  assert.equal(chat.embedding_model, 'fake/embed-v1')
  assert.match(chat.chunker_version, /c1:none$/)
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM messages WHERE text_lc IS NULL'), 0)

  const schema = await (await store.openTable(chat.id)).schema()
  assert.equal(schema.fields.some((field) => field.name === 'text'), false)
  assert.equal(schema.fields.find((field) => field.name === 'vector').type.listSize, dimensions)

  const run = db.prepare('SELECT * FROM import_runs WHERE id = ?').get(imported.runId)
  assert.ok(run.tokens > 0)
  assert.ok(run.embedded > 0)

  const modes = {}
  for (const mode of ['semantic', 'keyword', 'exact', 'hybrid']) {
    const result = await searchMessages({
      db,
      chat: chat.mnemonic,
      query: mode === 'exact' ? 'КИРИЛЛИЦЕЙ' : 'кириллицей',
      mode,
      topK: 5,
      store,
      embeddingClient: client,
      includeContext: false,
    })
    assert.ok(result.hits.some((hit) => hit.tgId === 1001), mode)
    assert.ok(result.hits.every((hit) => hit.fragment !== undefined), mode)
    modes[mode] = { hits: result.hits.length, layerCounts: result.layerCounts }
  }

  for (const mode of ['keyword', 'exact', 'semantic', 'hybrid']) {
    const filtered = await searchMessages({
      db,
      chat: chat.mnemonic,
      query: 'кириллицей',
      mode,
      topK: 10,
      author: 'Анна',
      store,
      embeddingClient: client,
      includeContext: false,
    })
    assert.ok(filtered.hits.length > 0, mode)
    assert.ok(filtered.hits.every((hit) => hit.author === 'Анна'), mode)
  }

  // Incremental update: one new message, only its chunks are embedded.
  const modified = structuredClone(topic)
  modified.messages.push({
    id: 1200,
    type: 'message',
    date: '2025-01-01T12:00:00Z',
    date_unixtime: '1735732800',
    from: 'Анна',
    from_id: 'user2',
    reply_to_message_id: 1000,
    text: 'Новое сообщение про сноуборд и склоны.',
    text_entities: [{ type: 'plain', text: 'Новое сообщение про сноуборд и склоны.' }],
  })
  const updated = await runImport(db, modified, { config, embeddingClient: client, batchSize: 20 })
  assert.equal(updated.status, 'done', updated.error ?? '')
  assert.equal(updated.added, 1)
  assert.equal(updated.embedded, 1)
  assert.equal(
    await store.countRows(chat.id),
    count(db, 'SELECT COALESCE(SUM(chunk_count),0) AS n FROM messages WHERE chat_id = ?', chat.id),
  )

  // Adaptive index: below the threshold (and below MIN_INDEX_ROWS) no index.
  const below = await store.ensureVectorIndex(chat.id, { dim: dimensions })
  assert.equal(below.created, false)
  assert.equal(below.reason, 'below-threshold')

  // 300 vectors in a separate chat table => IVF_PQ is created and optimized.
  const indexChatId = 777
  const indexConfig = {
    ...config,
    lance: { ...config.lance, index: { minRows: 0, distanceType: 'cosine' } },
  }
  const indexStore = new LanceStore({ config: indexConfig })
  await indexStore.overwriteChunks(indexChatId, vectorRows(indexChatId, 300), { dim: dimensions })
  const created = await indexStore.ensureVectorIndex(indexChatId, { dim: dimensions })
  assert.equal(created.created, true)
  await indexStore.optimize(indexChatId)
  const indexStatus = await indexStore.indexStatus(indexChatId)
  assert.equal(indexStatus.indexExists, true)
  assert.equal(indexStatus.numIndexedRows, 300)
  assert.equal(indexStatus.numUnindexedRows, 0)
  const reconciled = await indexStore.reconcile(indexChatId, { expectedRows: 300, dim: dimensions })
  assert.equal(reconciled.ok, true)
  const rebuilt = await indexStore.rebuildIndex(indexChatId, { dim: dimensions })
  assert.equal(rebuilt.rebuilt, true)
  assert.equal((await indexStore.indexStatus(indexChatId)).indexExists, true)
  indexStore.close()

  // Table loss on the main chat: a no-change import re-embeds all chunks.
  const beforeLoss = mock.requests.length
  await store.dropTable(chat.id)
  const restored = await runImport(db, modified, { config, embeddingClient: client, batchSize: 20 })
  assert.equal(restored.status, 'done', restored.error ?? '')
  assert.ok(restored.embedded > 0)
  assert.equal(
    await store.countRows(chat.id),
    count(db, 'SELECT COALESCE(SUM(chunk_count),0) AS n FROM messages WHERE chat_id = ?', chat.id),
  )

  const deleted = await deleteChat(db, chat.id, { config })
  assert.equal(deleted.lance.dropped, true)
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM chats'), 0)
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM messages'), 0)
  assert.equal(await store.tableExists(chat.id), false)

  report.result = {
    status: 'ok',
    chat: { mnemonic: chat.mnemonic, dim: chat.dim, chunkerVersion: chat.chunker_version },
    chunks: expectedChunks,
    modes,
    incremental: { added: updated.added, embedded: updated.embedded },
    index: {
      belowThreshold: below.reason,
      created: created.created,
      indexedRows: indexStatus.numIndexedRows,
      rebuilt: rebuilt.rebuilt,
    },
    restored: { embedded: restored.embedded },
    deleted: { chats: 0, messages: 0, table: false },
    embeddingRequests: mock.requests.length,
    beforeLoss,
  }
} catch (error) {
  report.result = { status: 'failed', error: String(error?.stack ?? error) }
  process.exitCode = 1
} finally {
  store.close()
  try { db.close() } catch {}
  await mock.close()
  rmSync(dir, { recursive: true, force: true })
}

console.log(JSON.stringify(report, null, 2))
