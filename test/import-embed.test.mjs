import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createArchiveWorkspace } from './helpers.mjs'
import { createFakeEmbeddingClient } from './fake-embedding.mjs'
import {
  deleteChat,
  rebuildChatIndex,
  reembedChat,
  runImport,
} from '../dsh-telegram-vector-search/lib/import.js'
import { LanceStore } from '../dsh-telegram-vector-search/lib/lance.js'

const topicExport = JSON.parse(readFileSync(new URL('../fixtures/result-topic.json', import.meta.url)))

function chunkTotal(db, chatId) {
  return Number(db.prepare(
    'SELECT COALESCE(SUM(chunk_count), 0) AS n FROM messages WHERE chat_id = ?',
  ).get(chatId).n)
}

function addMessage(exportData, id, text) {
  exportData.messages.push({
    id,
    type: 'message',
    date: '2025-01-01T12:00:00Z',
    date_unixtime: '1735732800',
    from: 'Анна',
    from_id: 'user2',
    reply_to_message_id: 1000,
    text,
    text_entities: [{ type: 'plain', text }],
  })
}

test('import forwards the abort signal to the embedding client', async () => {
  const workspace = createArchiveWorkspace()
  try {
    const config = workspace.config()
    const fake = createFakeEmbeddingClient({ dimensions: 16 })
    const received = []
    const client = {
      ...fake,
      async embedTexts(texts, options) {
        received.push(options)
        return fake.embedTexts(texts)
      },
    }
    const controller = new AbortController()
    const result = await runImport(workspace.db, topicExport, {
      config,
      embeddingClient: client,
      batchSize: 20,
      signal: controller.signal,
    })
    assert.equal(result.status, 'done', result.error ?? '')
    assert.ok(received.length > 0)
    for (const options of received) {
      assert.equal(options.signal, controller.signal)
    }
  } finally {
    workspace.cleanup()
  }
})

test('import embeds chunks and stores usage metadata', async () => {
  const workspace = createArchiveWorkspace()
  try {
    const config = workspace.config()
    const client = createFakeEmbeddingClient({ dimensions: 16 })
    const result = await runImport(workspace.db, topicExport, {
      config,
      embeddingClient: client,
      batchSize: 20,
    })
    assert.equal(result.status, 'done', result.error ?? '')
    assert.ok(result.embedded > 0)
    assert.ok(result.tokens > 0)
    const chat = workspace.db.prepare('SELECT * FROM chats').get()
    assert.equal(chat.dim, 16)
    assert.equal(chat.embedding_model, 'fake/embed-v1')
    assert.match(chat.chunker_version, /c1:none$/)
    const meta = Object.fromEntries(
      workspace.db.prepare('SELECT key, value FROM meta').all().map((row) => [row.key, row.value]),
    )
    assert.equal(meta.chunker_version, chat.chunker_version)
    assert.equal(meta.embed_context_version, 'c1:none')
    const run = workspace.db.prepare('SELECT * FROM import_runs WHERE id = ?').get(result.runId)
    assert.equal(run.embedded, result.embedded)
    assert.equal(run.tokens, result.tokens)
    assert.ok(run.tokens > 0)
    const message = workspace.db.prepare('SELECT * FROM messages WHERE tg_id = 1001').get()
    assert.equal(message.text_lc, message.text.toLowerCase())
    const store = new LanceStore({ config })
    try {
      assert.equal(await store.countRows(chat.id), chunkTotal(workspace.db, chat.id))
      const status = await store.indexStatus(chat.id)
      assert.equal(status.tableExists, true)
      assert.equal(status.indexExists, false)
    } finally {
      store.close()
    }
  } finally {
    workspace.cleanup()
  }
})

test('embedding reports index phases and a final index snapshot', async () => {
  const workspace = createArchiveWorkspace()
  try {
    const config = workspace.config()
    const client = createFakeEmbeddingClient({ dimensions: 16 })
    const phases = []
    const result = await runImport(workspace.db, topicExport, {
      config,
      embeddingClient: client,
      batchSize: 20,
      onProgress: (patch) => phases.push(patch.phase),
    })
    assert.equal(result.status, 'done', result.error ?? '')
    assert.ok(phases.includes('index'))
    assert.ok(phases.includes('optimize'))
    assert.equal(phases.at(-1), 'verify')
    assert.ok(phases.indexOf('index') < phases.indexOf('optimize'))
    assert.ok(phases.indexOf('optimize') < phases.indexOf('verify'))
    assert.equal(result.index.tableExists, true)
    assert.equal(result.index.rows, result.embedded)
  } finally {
    workspace.cleanup()
  }
})

test('idempotent reimport does not re-embed; edits add only new chunks', async () => {
  const workspace = createArchiveWorkspace()
  try {
    const config = workspace.config()
    const client = createFakeEmbeddingClient({ dimensions: 16 })
    const first = await runImport(workspace.db, topicExport, { config, embeddingClient: client, batchSize: 20 })
    assert.equal(first.status, 'done', first.error ?? '')
    const callsAfterFirst = client.calls.length
    const chat = workspace.db.prepare('SELECT * FROM chats').get()
    const rowsBefore = chunkTotal(workspace.db, chat.id)
    const store = new LanceStore({ config })
    try {
      const again = await runImport(workspace.db, topicExport, { config, embeddingClient: client, batchSize: 20 })
      assert.equal(again.status, 'done', again.error ?? '')
      assert.equal(again.added, 0)
      assert.equal(again.updated, 0)
      assert.equal(again.embedded, 0)
      assert.equal(client.calls.length, callsAfterFirst)
      assert.equal(await store.countRows(chat.id), rowsBefore)

      const modified = structuredClone(topicExport)
      const edited = modified.messages.find((message) => message.id === 1006)
      edited.text = 'Новый текст после правки.'
      edited.text_entities = [{ type: 'plain', text: edited.text }]
      edited.edited_unixtime = String(Number(edited.edited_unixtime) + 60)
      addMessage(modified, 1200, 'Новое сообщение про сноуборд и склоны.')
      const updated = await runImport(workspace.db, modified, { config, embeddingClient: client, batchSize: 20 })
      assert.equal(updated.status, 'done', updated.error ?? '')
      assert.equal(updated.added, 1)
      assert.equal(updated.updated, 1)
      assert.equal(updated.embedded, 2)
      const message = workspace.db.prepare('SELECT * FROM messages WHERE tg_id = 1006').get()
      assert.equal(message.text_lc, 'новый текст после правки.')
      assert.equal(await store.countRows(chat.id), chunkTotal(workspace.db, chat.id))
    } finally {
      store.close()
    }
  } finally {
    workspace.cleanup()
  }
})

test('context, model and dimension changes trigger a full re-embed', async () => {
  const workspace = createArchiveWorkspace()
  try {
    const config = workspace.config()
    const client = createFakeEmbeddingClient({ dimensions: 16 })
    await runImport(workspace.db, topicExport, { config, embeddingClient: client, batchSize: 20 })
    const chat = workspace.db.prepare('SELECT * FROM chats').get()
    const total = chunkTotal(workspace.db, chat.id)

    const contextConfig = workspace.config({ chunk: { context: 'chat' } })
    const contextClient = createFakeEmbeddingClient({ dimensions: 16 })
    const contextResult = await runImport(workspace.db, topicExport, {
      config: contextConfig,
      embeddingClient: contextClient,
      batchSize: 20,
    })
    assert.equal(contextResult.status, 'done', contextResult.error ?? '')
    assert.equal(contextResult.embedded, total)
    const chatAfterContext = workspace.db.prepare('SELECT * FROM chats').get()
    assert.match(chatAfterContext.chunker_version, /c1:chat$/)

    const modelConfig = workspace.config({ embedding: { model: 'fake/embed-v2' } })
    const modelClient = createFakeEmbeddingClient({ dimensions: 16, model: 'fake/embed-v2' })
    const modelResult = await runImport(workspace.db, topicExport, {
      config: modelConfig,
      embeddingClient: modelClient,
      batchSize: 20,
    })
    assert.equal(modelResult.status, 'done', modelResult.error ?? '')
    assert.equal(modelResult.embedded, total)
    const chatAfterModel = workspace.db.prepare('SELECT * FROM chats').get()
    assert.equal(chatAfterModel.embedding_model, 'fake/embed-v2')

    const dimConfig = workspace.config({ embedding: { model: 'fake/embed-v2', dimensions: 8 } })
    const dimClient = createFakeEmbeddingClient({ dimensions: 8, model: 'fake/embed-v2' })
    const dimResult = await runImport(workspace.db, topicExport, {
      config: dimConfig,
      embeddingClient: dimClient,
      batchSize: 20,
    })
    assert.equal(dimResult.status, 'done', dimResult.error ?? '')
    assert.equal(dimResult.embedded, total)
    const chatAfterDim = workspace.db.prepare('SELECT * FROM chats').get()
    assert.equal(chatAfterDim.dim, 8)
    const store = new LanceStore({ config: dimConfig })
    try {
      const status = await store.indexStatus(chat.id)
      assert.equal(status.rows, total)
    } finally {
      store.close()
    }
  } finally {
    workspace.cleanup()
  }
})

test('embedding failure leaves SQLite intact and a retry repairs the index', async () => {
  const workspace = createArchiveWorkspace()
  try {
    const config = workspace.config()
    const failing = {
      config: { model: 'fake/embed-v1', dimensions: 16 },
      async embedTexts() {
        throw new Error('embeddings API is down')
      },
      async embedQuery() {
        throw new Error('embeddings API is down')
      },
    }
    const failed = await runImport(workspace.db, topicExport, {
      config,
      embeddingClient: failing,
      batchSize: 20,
    })
    assert.equal(failed.status, 'failed')
    assert.match(failed.error, /embeddings API is down/)
    assert.equal(workspace.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 100)
    const chat = workspace.db.prepare('SELECT * FROM chats').get()
    assert.equal(chat.dim, 0)

    const working = createFakeEmbeddingClient({ dimensions: 16 })
    const retried = await runImport(workspace.db, topicExport, {
      config,
      embeddingClient: working,
      batchSize: 20,
    })
    assert.equal(retried.status, 'done', retried.error ?? '')
    assert.ok(retried.embedded > 0)
    const chatAfter = workspace.db.prepare('SELECT * FROM chats').get()
    assert.equal(chatAfter.dim, 16)
  } finally {
    workspace.cleanup()
  }
})

test('reembed, rebuild and delete operate on the Lance table', async () => {
  const workspace = createArchiveWorkspace()
  try {
    const config = workspace.config()
    const client = createFakeEmbeddingClient({ dimensions: 16 })
    const imported = await runImport(workspace.db, topicExport, {
      config,
      embeddingClient: client,
      batchSize: 20,
    })
    const chat = workspace.db.prepare('SELECT * FROM chats').get()
    const total = chunkTotal(workspace.db, chat.id)
    const store = new LanceStore({ config })
    try {
      const reembedded = await reembedChat(workspace.db, chat.id, { config, embeddingClient: client })
      assert.equal(reembedded.embedded, total)

      const rebuilt = await rebuildChatIndex(workspace.db, chat.id, { config })
      assert.equal(rebuilt.reason, 'below-threshold')
      assert.equal(rebuilt.rebuilt, false)
      assert.equal(rebuilt.index.tableExists, true)

      const phases = []
      await rebuildChatIndex(workspace.db, chat.id, {
        config,
        onProgress: (patch) => phases.push(patch.phase),
      })
      assert.deepEqual(phases, ['index', 'optimize'])

      const dropped = await store.dropTable(chat.id)
      assert.equal(dropped.dropped, true)
      const missing = await rebuildChatIndex(workspace.db, chat.id, { config })
      assert.equal(missing.reason, 'missing-table')
      assert.equal(missing.rebuilt, false)

      const rebuiltWithClient = await rebuildChatIndex(workspace.db, chat.id, {
        config,
        embeddingClient: client,
      })
      assert.equal(rebuiltWithClient.action, 'reembed')
      assert.equal(rebuiltWithClient.embedded, total)
      assert.equal(await store.tableExists(chat.id), true)

      const deleted = await deleteChat(workspace.db, chat.id, { config })
      assert.equal(deleted.lance.dropped, true)
      assert.equal(workspace.db.prepare('SELECT COUNT(*) AS n FROM chats').get().n, 0)
      assert.equal(workspace.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0)
      assert.equal(workspace.db.prepare('SELECT COUNT(*) AS n FROM messages_fts').get().n, 0)
      assert.equal(await store.tableExists(chat.id), false)
    } finally {
      store.close()
    }
  } finally {
    workspace.cleanup()
  }
})
