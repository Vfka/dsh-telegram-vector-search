import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createTestDb } from './helpers.mjs'
import { runImport, slugifyMnemonic } from '../dsh-telegram-vector-search/lib/import.js'

const topicExport = JSON.parse(readFileSync(new URL('../fixtures/result-topic.json', import.meta.url)))
const fullExport = JSON.parse(readFileSync(new URL('../fixtures/full-export.json', import.meta.url)))

function getMessage(db, chatId, tgId) {
  return db.prepare('SELECT * FROM messages WHERE chat_id = ? AND tg_id = ?').get(chatId, tgId)
}

function ftsHits(db, query) {
  return db.prepare('SELECT tg_id FROM messages_fts WHERE messages_fts MATCH ? ORDER BY tg_id').all(query)
    .map((row) => Number(row.tg_id))
}

test('slugifyMnemonic transliterates and normalizes Cyrillic titles', () => {
  assert.equal(slugifyMnemonic('Тестовый топик'), 'testovyy-topik')
  assert.equal(slugifyMnemonic('  Чат Шерегеша ( болтаем обо всём)  '), 'chat-sheregesha-boltaem-obo-vsem')
  assert.equal(slugifyMnemonic('Ёжик и Щука'), 'ezhik-i-shchuka')
  assert.equal(slugifyMnemonic('!!!'), 'chat')
})

test('runImport imports the topic fixture, FTS, topic ids and stats', async () => {
  const { db, cleanup } = createTestDb()
  try {
    const result = await runImport(db, topicExport, { batchSize: 20 })
    assert.equal(result.status, 'done')
    assert.equal(result.created, true)
    assert.equal(result.mnemonic, 'testovyy-topik')
    assert.equal(result.topicId, 1000)
    assert.equal(result.added, 100)
    assert.equal(result.updated, 0)
    assert.equal(result.skipped, 0)
    assert.equal(result.messageCount, 100)
    assert.equal(result.processed, 100)
    assert.equal(result.embedded, 0)
    assert.equal(result.firstDate, Math.floor(Date.parse('2025-01-01T10:00:00Z') / 1000))
    assert.equal(result.lastDate, Math.floor(Date.parse('2025-01-01T11:40:00Z') / 1000))

    const chat = db.prepare('SELECT * FROM chats').get()
    assert.equal(chat.tg_id, 9900000001)
    assert.equal(chat.topic_id, 1000)
    assert.equal(chat.title, 'Тестовый топик')
    assert.equal(chat.message_count, 100)
    assert.equal(chat.dim, 0)
    assert.equal(chat.first_date, result.firstDate)
    assert.equal(chat.last_date, result.lastDate)

    const m1001 = getMessage(db, chat.id, 1001)
    assert.equal(m1001.topic_id, 1000)
    assert.equal(m1001.reply_to_msg_id, null)
    assert.equal(m1001.author, 'Анна')
    assert.equal(m1001.author_id, 'user2')
    assert.equal(m1001.type, 'message')
    assert.equal(m1001.has_media, 0)
    assert.equal(m1001.chunk_count, 1)

    const m1002 = getMessage(db, chat.id, 1002)
    assert.equal(m1002.reply_to_msg_id, 1001)

    const service = getMessage(db, chat.id, 1000)
    assert.equal(service.type, 'service')
    assert.equal(service.chunk_count, 0)

    const m1003 = getMessage(db, chat.id, 1003)
    assert.equal(m1003.has_media, 1)
    assert.equal(m1003.media_type, 'photo')

    const m1016 = getMessage(db, chat.id, 1016)
    assert.ok(m1016.chunk_count > 1)
    assert.ok(m1016.chunk_count < 20)

    const m1017 = getMessage(db, chat.id, 1017)
    assert.equal(m1017.chunk_count, 0)
    assert.equal(m1017.text, '')

    assert.equal(JSON.parse(getMessage(db, chat.id, 1013).raw).reactions[0].emoji, '👍')

    assert.ok(ftsHits(db, 'кириллицей').includes(1001))
    assert.equal(ftsHits(db, 'text_entities').includes(1015), true)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages_fts WHERE tg_id = 1000').get().count, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages_fts').get().count, 91)

    const run = db.prepare('SELECT * FROM import_runs WHERE id = ?').get(result.runId)
    assert.equal(run.chat_id, chat.id)
    assert.equal(run.status, 'done')
    assert.equal(run.phase, 'finalize')
    assert.equal(run.added, 100)
    assert.equal(run.updated, 0)
    assert.equal(run.skipped, 0)
    assert.equal(run.embedded, 0)
    assert.equal(run.error, null)
    assert.ok(run.finished_at !== null)
    assert.equal(JSON.parse(run.summary).messageCount, 100)
  } finally {
    cleanup()
  }
})

test('re-import is idempotent and updates only changed or new messages', async () => {
  const { db, cleanup } = createTestDb()
  try {
    await runImport(db, topicExport, { batchSize: 25 })
    const chat = db.prepare('SELECT * FROM chats').get()
    const ftsBefore = db.prepare('SELECT COUNT(*) AS count FROM messages_fts').get().count

    const again = await runImport(db, topicExport, { batchSize: 30 })
    assert.equal(again.status, 'done')
    assert.equal(again.created, false)
    assert.equal(again.added, 0)
    assert.equal(again.updated, 0)
    assert.equal(again.skipped, 100)
    assert.equal(again.mnemonic, 'testovyy-topik')
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM chats').get().count, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages').get().count, 100)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages_fts').get().count, ftsBefore)

    const modified = structuredClone(topicExport)
    const edited = modified.messages.find((message) => message.id === 1006)
    edited.text = 'Новый текст после правки.'
    edited.text_entities = [{ type: 'plain', text: edited.text }]
    edited.edited_unixtime = String(Number(edited.edited_unixtime) + 60)
    modified.messages.push(
      {
        id: 1100, type: 'message', date: '2025-01-01T11:41:00Z', date_unixtime: '1735731660',
        from: 'Анна', from_id: 'user2', reply_to_message_id: 1000,
        text: 'Совершенно новое сообщение.', text_entities: [{ type: 'plain', text: 'Совершенно новое сообщение.' }],
      },
      {
        id: 1101, type: 'message', date: '2025-01-01T11:42:00Z', date_unixtime: '1735731720',
        from: 'Борис', from_id: 'user3', reply_to_message_id: 1000,
        text: 'Ещё одно новое сообщение.', text_entities: [{ type: 'plain', text: 'Ещё одно новое сообщение.' }],
      },
    )
    const updated = await runImport(db, modified, { batchSize: 25 })
    assert.equal(updated.status, 'done')
    assert.equal(updated.added, 2)
    assert.equal(updated.updated, 1)
    assert.equal(updated.skipped, 99)
    assert.equal(updated.messageCount, 102)
    assert.equal(updated.lastDate, 1735731720)
    assert.equal(getMessage(db, chat.id, 1006).text, 'Новый текст после правки.')
    assert.equal(ftsHits(db, 'Исходный').length, 0)
    assert.ok(ftsHits(db, 'правки').includes(1006))
    assert.equal(ftsHits(db, 'Совершенно').includes(1100), true)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages_fts').get().count, ftsBefore + 2)
  } finally {
    cleanup()
  }
})

test('full export imports chats, handles topic roots and mnemonic conflicts', async () => {
  const { db, cleanup } = createTestDb()
  try {
    const first = await runImport(db, fullExport, { chatKey: 'chats:0', mnemonic: 'same', batchSize: 2 })
    assert.equal(first.status, 'done')
    assert.equal(first.mnemonic, 'same')
    assert.equal(first.topicId, null)
    assert.equal(first.added, 3)

    const second = await runImport(db, fullExport, { chatKey: 'chats:1', mnemonic: 'same', batchSize: 2 })
    assert.equal(second.status, 'done')
    assert.equal(second.mnemonic, 'same-2')
    assert.equal(second.topicId, null)
    assert.equal(second.added, 6)

    const chatB = db.prepare('SELECT * FROM chats WHERE mnemonic = ?').get('same-2')
    assert.equal(getMessage(db, chatB.id, 5001).topic_id, 5000)
    assert.equal(getMessage(db, chatB.id, 5002).topic_id, 5000)
    assert.equal(getMessage(db, chatB.id, 6001).topic_id, 6000)
    assert.equal(getMessage(db, chatB.id, 6002).topic_id, 6000)
    assert.equal(getMessage(db, chatB.id, 6002).reply_to_msg_id, 6001)

    const again = await runImport(db, fullExport, { chatKey: 'chats:0', mnemonic: 'other', batchSize: 2 })
    assert.equal(again.status, 'done')
    assert.equal(again.created, false)
    assert.equal(again.mnemonic, 'same')
    assert.equal(again.added, 0)
    assert.equal(again.updated, 0)
    assert.equal(again.skipped, 3)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM chats').get().count, 2)
  } finally {
    cleanup()
  }
})

test('cancellation stops between batches and a later import completes the rest', async () => {
  const { db, cleanup } = createTestDb()
  try {
    const controller = new AbortController()
    let aborted = false
    const cancelled = await runImport(db, topicExport, {
      batchSize: 7,
      signal: controller.signal,
      onProgress(progress) {
        if (!aborted && progress.processed >= 14) {
          aborted = true
          controller.abort()
        }
      },
    })
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.processed, 14)
    assert.equal(cancelled.added, 14)
    assert.equal(cancelled.messageCount, 14)
    const run = db.prepare('SELECT * FROM import_runs WHERE id = ?').get(cancelled.runId)
    assert.equal(run.status, 'cancelled')
    assert.ok(run.finished_at !== null)
    assert.equal(run.error, null)

    const completed = await runImport(db, topicExport, { batchSize: 30 })
    assert.equal(completed.status, 'done')
    assert.equal(completed.added, 86)
    assert.equal(completed.updated, 0)
    assert.equal(completed.skipped, 14)
    assert.equal(completed.messageCount, 100)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM chats').get().count, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages').get().count, 100)
  } finally {
    cleanup()
  }
})

test('an import error is recorded and the batch is rolled back', async () => {
  const { db, cleanup } = createTestDb()
  try {
    const result = await runImport(db, topicExport, {
      batchSize: 5,
      chunk: { maxChars: 600, windowChars: 700, overlapRatio: 0.15 },
    })
    assert.equal(result.status, 'failed')
    assert.match(result.error, /windowChars/)
    const run = db.prepare('SELECT * FROM import_runs WHERE id = ?').get(result.runId)
    assert.equal(run.status, 'failed')
    assert.match(run.error, /windowChars/)
    assert.equal(result.messageCount, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages').get().count, 0)
  } finally {
    cleanup()
  }
})
