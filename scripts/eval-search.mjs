#!/usr/bin/env node
// Golden-set evaluation for the Telegram Vector Search search layers.
//
// Usage:
//   node scripts/eval-search.mjs --contexts none,chat
//   OPENROUTER_API_KEY=... node scripts/eval-search.mjs
//
// Without an API key the script uses a deterministic hashed bag-of-words
// embedding (pipeline/ranking smoke test, not a semantic-quality benchmark).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../dsh-telegram-vector-search/lib/db.js'
import { runImport } from '../dsh-telegram-vector-search/lib/import.js'
import { LanceStore } from '../dsh-telegram-vector-search/lib/lance.js'
import { analyzeQuery, searchMessages } from '../dsh-telegram-vector-search/lib/search.js'
import { createEmbeddingClient, DEFAULT_QUERY_INSTRUCTION } from '../dsh-telegram-vector-search/lib/embed.js'
import { createFakeEmbeddingClient } from '../test/fake-embedding.mjs'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  if (index === -1) return fallback
  if (index + 1 >= args.length || args[index + 1].startsWith('--')) return true
  return args[index + 1]
}

const queryFile = String(arg('queries', 'eval/queries.json'))
const sampleFile = String(arg('sample', 'samples/sheregesh-questions-small.json'))
const contexts = String(arg('contexts', 'none')).split(',').map((value) => value.trim()).filter(Boolean)
const apiKey = String(arg('api-key', process.env.OPENROUTER_API_KEY ?? ''))
const baseUrl = String(arg('base-url', 'https://openrouter.ai/api/v1'))
const model = String(arg('model', 'qwen/qwen3-embedding-8b'))
const dimensions = Number(arg('dimensions', apiKey === '' ? 16 : 1024))
const topK = Number(arg('top-k', 20))
const outFile = arg('out', '')
const batchSize = Number(arg('batch-size', 1000))

const querySet = JSON.parse(readFileSync(queryFile, 'utf8'))
const sample = JSON.parse(readFileSync(sampleFile, 'utf8'))
const usingFake = apiKey === ''
const embeddingModel = usingFake ? 'fake/embed-v1' : model

function makeClient() {
  if (usingFake) return createFakeEmbeddingClient({ dimensions, model: embeddingModel })
  return createEmbeddingClient({
    baseUrl,
    apiKey,
    model,
    dimensions,
    queryInstruction: String(arg('query-instruction', DEFAULT_QUERY_INSTRUCTION)),
    batchSize: 64,
  })
}

function withQueryCache(client) {
  const cache = new Map()
  return {
    config: client.config,
    embedTexts: (texts) => client.embedTexts(texts),
    async embedQuery(text) {
      if (!cache.has(text)) cache.set(text, await client.embedQuery(text))
      return cache.get(text)
    },
  }
}

function evaluateHits(hits, expected) {
  const ids = hits.map((hit) => Number(hit.tgId))
  const expectedSet = new Set(expected.map(Number))
  const found = ids.filter((id) => expectedSet.has(id)).length
  let reciprocalRank = 0
  for (let index = 0; index < ids.length; index += 1) {
    if (expectedSet.has(ids[index])) {
      reciprocalRank = 1 / (index + 1)
      break
    }
  }
  return {
    recall: expectedSet.size === 0 ? 1 : found / expectedSet.size,
    reciprocalRank,
    ids,
  }
}

async function evaluateQueries({ db, chat, store, client, modes }) {
  const perQuery = []
  for (const query of querySet.queries) {
    const entry = { id: query.id, type: query.type, query: query.query, modes: {} }
    for (const mode of modes) {
      const started = performance.now()
      const result = await searchMessages({
        db,
        chat: chat.mnemonic,
        query: query.query,
        mode,
        topK,
        store,
        embeddingClient: client,
        includeContext: false,
      })
      const latencyMs = performance.now() - started
      const evaluation = evaluateHits(result.hits, query.expected)
      entry.modes[mode] = {
        recall: evaluation.recall,
        reciprocalRank: evaluation.reciprocalRank,
        latencyMs,
        ids: evaluation.ids,
      }
    }
    perQuery.push(entry)
  }
  const summary = {}
  for (const mode of modes) {
    const rows = perQuery.map((entry) => entry.modes[mode])
    summary[mode] = {
      recallAtK: rows.reduce((sum, row) => sum + row.recall, 0) / rows.length,
      mrrAtK: rows.reduce((sum, row) => sum + row.reciprocalRank, 0) / rows.length,
      avgLatencyMs: rows.reduce((sum, row) => sum + row.latencyMs, 0) / rows.length,
      p95LatencyMs: [...rows.map((row) => row.latencyMs)].sort((a, b) => a - b)[
        Math.min(rows.length - 1, Math.floor(rows.length * 0.95))
      ],
    }
  }
  const byType = {}
  for (const entry of perQuery) {
    const bucket = byType[entry.type] ?? (byType[entry.type] = { queries: 0, recall: {}, mrr: {} })
    bucket.queries += 1
    for (const mode of modes) {
      bucket.recall[mode] = (bucket.recall[mode] ?? 0) + entry.modes[mode].recall
      bucket.mrr[mode] = (bucket.mrr[mode] ?? 0) + entry.modes[mode].reciprocalRank
    }
  }
  for (const bucket of Object.values(byType)) {
    for (const mode of modes) {
      bucket.recall[mode] /= bucket.queries
      bucket.mrr[mode] /= bucket.queries
    }
  }
  return { summary, byType, perQuery }
}

async function runVariant(context) {
  const dir = mkdtempSync(join(tmpdir(), `tg-eval-${context}-`))
  const db = openDatabase(join(dir, 'archive.sqlite'))
  const client = withQueryCache(makeClient())
  const config = {
    embedding: { model: embeddingModel, dimensions, pricePerMillionTokens: 0 },
    chunk: { maxChars: 600, windowChars: 500, overlapRatio: 0.15, context },
    lance: {
      enabled: true,
      dataDir: join(dir, 'lance'),
      index: { minRows: 100000, distanceType: 'cosine' },
    },
  }
  const store = new LanceStore({ config })
  try {
    const imported = await runImport(db, sample, {
      config,
      embeddingClient: client,
      batchSize,
    })
    if (imported.status !== 'done') throw new Error(imported.error ?? 'import failed')
    const chat = db.prepare('SELECT * FROM chats').get()
    // Warm the query-embedding cache so measured semantic latency reflects
    // LanceDB search only, not the external embeddings API.
    for (const query of querySet.queries) {
      await client.embedQuery(analyzeQuery(query.query).text)
    }
    const before = await evaluateQueries({
      db,
      chat,
      store,
      client,
      modes: ['semantic', 'keyword', 'exact', 'hybrid'],
    })
    const annStore = new LanceStore({
      config: {
        ...config,
        lance: { ...config.lance, index: { minRows: 0, distanceType: 'cosine' } },
      },
    })
    try {
      const indexResult = await annStore.ensureVectorIndex(chat.id, { dim: dimensions })
      await annStore.optimize(chat.id)
      const after = await evaluateQueries({
        db,
        chat,
        store,
        client,
        modes: ['semantic', 'hybrid'],
      })
      const overlap = after.perQuery.map((entry) => {
        const exactIds = new Set(entry.modes.semantic.ids)
        const annIds = before.perQuery.find((old) => old.id === entry.id).modes.semantic.ids
        const intersection = annIds.filter((id) => exactIds.has(id)).length
        return exactIds.size === 0 ? 1 : intersection / exactIds.size
      })
      const annVsExactTopK = overlap.reduce((sum, value) => sum + value, 0) / overlap.length
      const status = await store.indexStatus(chat.id)
      return {
        context,
        usingFake,
        model: embeddingModel,
        dimensions,
        imported: {
          status: imported.status,
          added: imported.added,
          embedded: imported.embedded,
          tokens: imported.tokens,
        },
        chunks: status.rows,
        beforeIndex: before.summary,
        byType: before.byType,
        index: {
          created: indexResult.created,
          indexedRows: status.numIndexedRows,
          unindexedRows: status.numUnindexedRows,
        },
        afterIndex: after.summary,
        annVsExactTopK,
      }
    } finally {
      annStore.close()
    }
  } finally {
    store.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  queryFile,
  sampleFile,
  queryCount: querySet.queries.length,
  topK,
  usingFake,
  model: embeddingModel,
  dimensions,
  variants: [],
}
for (const context of contexts) {
  report.variants.push(await runVariant(context))
}
if (outFile !== '' && outFile !== true) {
  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`)
}
console.log(JSON.stringify(report, null, 2))
