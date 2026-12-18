import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LanceStore, MIN_INDEX_ROWS, chunkSchema, chunkTableName } from '../dsh-telegram-vector-search/lib/lance.js'

function vector(dim, seed) {
  return Array.from({ length: dim }, (_, index) => Math.sin((seed + 1) * (index + 1)))
}

function chunkRow(tgId, chunkIndex, dim = 16, date = 1000) {
  return {
    tg_id: tgId,
    chunk_index: chunkIndex,
    start_char: 0,
    end_char: 10,
    embed_text_hash: `hash-${tgId}-${chunkIndex}`,
    date,
    has_media: 0,
    topic_id: null,
    author: 'Анна',
    author_id: 'u1',
    vector: vector(dim, tgId + chunkIndex),
  }
}

function withStore(configOverrides, run) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-lance-test-'))
  const store = new LanceStore({
    dataDir: dir,
    config: {
      lance: {
        enabled: true,
        dataDir: dir,
        index: { minRows: 100000, distanceType: 'cosine', ...configOverrides?.index },
        ...configOverrides,
      },
    },
  })
  return Promise.resolve(run(store, dir)).finally(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
}

test('LanceStore writes an explicit schema, replaces chunks and reconciles', async () => {
  await withStore({}, async (store) => {
    const { table } = await store.ensureTable(1, 16)
    const schema = await table.schema()
    assert.equal(schema.fields.find((field) => field.name === 'vector').type.listSize, 16)
    assert.equal(schema.fields.some((field) => field.name === 'text'), false)
    assert.equal(chunkSchema(16).fields.some((field) => field.name === 'text'), false)

    await store.addChunks(1, [chunkRow(1, 0), chunkRow(1, 1)], { dim: 16 })
    assert.equal(await store.countRows(1), 2)
    await store.replaceChunks(1, [1], [chunkRow(1, 0, 16, 2000)], { dim: 16 })
    assert.equal(await store.countRows(1), 1)
    let reconcile = await store.reconcile(1, { expectedRows: 1, dim: 16, checkDuplicates: true })
    assert.equal(reconcile.ok, true)
    reconcile = await store.reconcile(1, { expectedRows: 2, dim: 16 })
    assert.equal(reconcile.ok, false)
    assert.ok(reconcile.problems.some((problem) => problem.startsWith('row-mismatch')))

    await store.addChunks(1, [chunkRow(1, 0)], { dim: 16 })
    const duplicates = await store.findDuplicateKeys(1)
    assert.equal(duplicates.duplicates.length, 1)
    const bad = await store.reconcile(1, { expectedRows: 2, dim: 16, checkDuplicates: true })
    assert.ok(bad.problems.some((problem) => problem.startsWith('duplicate-keys')))
  })
})

test('adaptive vector index waits for threshold and MIN_INDEX_ROWS, then updates after optimize', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-lance-index-'))
  const store = new LanceStore({
    dataDir: dir,
    config: { lance: { enabled: true, dataDir: dir, index: { minRows: 0, distanceType: 'cosine' } } },
  })
  try {
    assert.equal(MIN_INDEX_ROWS, 256)
    const rows = Array.from({ length: 10 }, (_, index) => chunkRow(index + 1, 0))
    await store.addChunks(9, rows, { dim: 16 })
    const below = await store.ensureVectorIndex(9, { dim: 16 })
    assert.equal(below.created, false)
    assert.equal(below.reason, 'below-threshold')
    assert.equal((await store.indexStatus(9)).indexExists, false)

    const many = Array.from({ length: 300 }, (_, index) => chunkRow(index + 1, 0, 16, 1000 + index))
    await store.overwriteChunks(9, many, { dim: 16 })
    const created = await store.ensureVectorIndex(9, { dim: 16 })
    assert.equal(created.created, true)
    await store.optimize(9)
    const status = await store.indexStatus(9)
    assert.equal(status.indexExists, true)
    assert.equal(status.numIndexedRows, 300)
    assert.equal(status.numUnindexedRows, 0)
    assert.equal(status.distanceType, 'cosine')

    // New rows added after the index build are found by the default query
    // without calling optimize() or fastSearch().
    const fresh = chunkRow(9999, 0, 16, 9999)
    await store.addChunks(9, [fresh], { dim: 16 })
    const table = await store.openTable(9)
    const freshHits = await table.query().nearestTo(fresh.vector).distanceType('cosine')
      .limit(1).select(['tg_id']).toArray()
    assert.equal(Number(freshHits[0].tg_id), 9999)

    await store.dropVectorIndex(9)
    assert.equal((await store.indexStatus(9)).indexExists, false)
    const rebuilt = await store.rebuildIndex(9, { dim: 16 })
    assert.equal(rebuilt.rebuilt, true)
    assert.equal((await store.indexStatus(9)).indexExists, true)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('LanceStore can overwrite and drop a table', async () => {
  await withStore({}, async (store) => {
    assert.equal(chunkTableName(12), 'chunks_12')
    await store.addChunks(12, [chunkRow(1, 0)], { dim: 16 })
    await store.overwriteChunks(12, [chunkRow(2, 0), chunkRow(3, 0)], { dim: 16 })
    assert.equal(await store.countRows(12), 2)
    assert.equal((await store.dropTable(12)).dropped, true)
    assert.equal(await store.tableExists(12), false)
    assert.equal((await store.dropTable(12)).dropped, false)
  })
})
