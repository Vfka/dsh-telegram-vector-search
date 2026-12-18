import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createArchiveWorkspace } from './helpers.mjs'
import { createFakeEmbeddingClient } from './fake-embedding.mjs'
import { runImport } from '../dsh-telegram-vector-search/lib/import.js'
import { LanceStore } from '../dsh-telegram-vector-search/lib/lance.js'
import {
  analyzeQuery,
  buildFtsQuery,
  rrfMerge,
  searchMessages,
} from '../dsh-telegram-vector-search/lib/search.js'

const topicExport = JSON.parse(readFileSync(new URL('../fixtures/result-topic.json', import.meta.url)))

async function setup() {
  const workspace = createArchiveWorkspace()
  const config = workspace.config()
  const client = createFakeEmbeddingClient({ dimensions: 16, model: 'fake/embed-v1' })
  const result = await runImport(workspace.db, topicExport, {
    config,
    embeddingClient: client,
    batchSize: 20,
  })
  assert.equal(result.status, 'done', result.error ?? '')
  const store = new LanceStore({ config })
  return { workspace, config, client, store, result }
}

test('analyzeQuery detects exact-like queries and weights layers', () => {
  const normal = analyzeQuery('где покататься на лыжах')
  assert.equal(normal.quoted, false)
  assert.equal(normal.exactLike, false)
  const quoted = analyzeQuery('"Скипасс Каскада"')
  assert.equal(quoted.quoted, true)
  assert.equal(quoted.text, 'Скипасс Каскада')
  assert.ok(quoted.weights.exact > quoted.weights.semantic)
  assert.equal(buildFtsQuery(['баня', 'пар']), '"баня"* OR "пар"*')
  assert.equal(buildFtsQuery(['Скипасс', 'Каскада'], { phrase: true }), '"Скипасс Каскада"')
})

test('RRF merges ranked lists by rank, not by raw scores', () => {
  const merged = rrfMerge({
    semantic: [{ tgId: 1 }, { tgId: 2 }],
    keyword: [{ tgId: 2 }, { tgId: 3 }],
  }, { semantic: 1, keyword: 1 }, { k: 60 })
  assert.deepEqual(merged.map((entry) => entry.tgId), [2, 1, 3])
  assert.ok(merged[0].layers.semantic)
  assert.ok(merged[0].layers.keyword)
})

test('keyword, exact, semantic and hybrid layers return enriched hits', async () => {
  const { workspace, config, client, store } = await setup()
  try {
    const chat = workspace.db.prepare('SELECT * FROM chats').get()
    assert.ok(chat.dim > 0)
    assert.equal(chat.embedding_model, 'fake/embed-v1')
    assert.match(chat.chunker_version, /none$/)

    const keyword = await searchMessages({
      db: workspace.db,
      chat: chat.mnemonic,
      query: 'кириллицей',
      mode: 'keyword',
      topK: 5,
      includeContext: false,
    })
    assert.ok(keyword.hits.some((hit) => hit.tgId === 1001))
    assert.ok(keyword.hits.every((hit) => hit.matchedBy.includes('keyword')))
    assert.ok(keyword.hits[0].fragment.length > 0)
    assert.ok(keyword.hits[0].link.startsWith('https://t.me/'))

    const exact = await searchMessages({
      db: workspace.db,
      chat: chat.mnemonic,
      query: 'КИРИЛЛИЦЕЙ',
      mode: 'exact',
      topK: 5,
      includeContext: false,
    })
    assert.ok(exact.hits.some((hit) => hit.tgId === 1001))
    assert.ok(exact.hits.every((hit) => hit.matchedBy.includes('exact')))

    const phrase = await searchMessages({
      db: workspace.db,
      chat: chat.mnemonic,
      query: '"предложение номер 10"',
      mode: 'exact',
      topK: 5,
      includeContext: false,
    })
    assert.ok(phrase.hits.some((hit) => hit.tgId === 1016))

    const semantic = await searchMessages({
      db: workspace.db,
      chat: chat.mnemonic,
      query: 'кириллицей',
      mode: 'semantic',
      topK: 5,
      store,
      embeddingClient: client,
      includeContext: false,
    })
    assert.ok(semantic.hits.some((hit) => hit.tgId === 1001))
    assert.ok(semantic.hits.every((hit) => hit.matchedBy.includes('semantic')))
    assert.ok(semantic.hits.every((hit) => Number.isFinite(hit.layers.semantic.similarity)))

    const hybrid = await searchMessages({
      db: workspace.db,
      chat: chat.mnemonic,
      query: 'кириллицей',
      mode: 'hybrid',
      topK: 5,
      store,
      embeddingClient: client,
      includeContext: false,
    })
    assert.ok(hybrid.hits.some((hit) => hit.tgId === 1001))
    assert.ok(Object.keys(hybrid.hits[0].layers).length >= 2)
    assert.ok(hybrid.layerCounts.semantic > 0)
    assert.ok(hybrid.layerCounts.keyword > 0)
    assert.ok(hybrid.layerCounts.exact > 0)
  } finally {
    store.close()
    workspace.cleanup()
  }
})

test('structured filters are prefilters for keyword, exact and semantic', async () => {
  const { workspace, client, store } = await setup()
  try {
    const chat = workspace.db.prepare('SELECT * FROM chats').get()
    for (const mode of ['keyword', 'exact', 'semantic', 'hybrid']) {
      const result = await searchMessages({
        db: workspace.db,
        chat: chat.mnemonic,
        query: 'кириллицей',
        mode,
        topK: 10,
        author: 'Анна',
        store,
        embeddingClient: client,
        includeContext: false,
      })
      assert.ok(result.hits.length > 0, mode)
      assert.ok(result.hits.every((hit) => hit.author === 'Анна'), mode)
    }
    const media = await searchMessages({
      db: workspace.db,
      chat: chat.mnemonic,
      query: 'склон',
      mode: 'semantic',
      topK: 10,
      hasMedia: true,
      store,
      embeddingClient: client,
      includeContext: false,
    })
    assert.ok(media.hits.length > 0)
    assert.ok(media.hits.every((hit) => hit.hasMedia === true))
    const fromDate = await searchMessages({
      db: workspace.db,
      chat: chat.mnemonic,
      query: 'кириллицей',
      mode: 'keyword',
      topK: 10,
      fromDate: Math.floor(Date.parse('2030-01-01T00:00:00Z') / 1000),
      includeContext: false,
    })
    assert.equal(fromDate.hits.length, 0)
  } finally {
    store.close()
    workspace.cleanup()
  }
})

test('context windows and reply chains are attached to hits', async () => {
  const { workspace, client, store } = await setup()
  try {
    const chat = workspace.db.prepare('SELECT * FROM chats').get()
    const result = await searchMessages({
      db: workspace.db,
      chat: chat.mnemonic,
      query: 'важный',
      mode: 'keyword',
      topK: 5,
      before: 2,
      after: 2,
      followReplies: true,
      store,
      embeddingClient: client,
    })
    const hit = result.hits.find((candidate) => candidate.tgId === 1002)
    assert.ok(hit)
    assert.ok(Array.isArray(hit.context.before))
    assert.ok(Array.isArray(hit.context.after))
    assert.ok(hit.replies.parents.some((parent) => parent.tgId === 1001))

    const children = await searchMessages({
      db: workspace.db,
      chat: chat.mnemonic,
      query: 'кириллицей',
      mode: 'keyword',
      topK: 10,
      followReplies: true,
      includeContext: true,
      store,
      embeddingClient: client,
    })
    const parent = children.hits.find((candidate) => candidate.tgId === 1001)
    assert.ok(parent)
    assert.ok(parent.replies.children.some((child) => child.tgId === 1002))
  } finally {
    store.close()
    workspace.cleanup()
  }
})

test('semantic search reports explicit errors and keyword keeps working', async () => {
  const { workspace, store } = await setup()
  try {
    const chat = workspace.db.prepare('SELECT * FROM chats').get()
    await assert.rejects(
      () => searchMessages({
        db: workspace.db,
        chat: chat.mnemonic,
        query: 'кириллицей',
        mode: 'semantic',
        store: null,
        embeddingClient: null,
        includeContext: false,
      }),
      /LanceDB store|embedding client/,
    )
    await assert.rejects(
      () => searchMessages({
        db: workspace.db,
        chat: chat.mnemonic,
        query: 'кириллицей',
        mode: 'hybrid',
        store: null,
        embeddingClient: null,
        includeContext: false,
      }),
      /LanceDB store|embedding client/,
    )
    const keyword = await searchMessages({
      db: workspace.db,
      chat: chat.mnemonic,
      query: 'кириллицей',
      mode: 'keyword',
      includeContext: false,
    })
    assert.ok(keyword.hits.length > 0)
  } finally {
    store.close()
    workspace.cleanup()
  }
})
