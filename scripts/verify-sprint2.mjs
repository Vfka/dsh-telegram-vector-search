#!/usr/bin/env node
// Sprint 2 acceptance: imports synthetic fixtures through the real pipeline and
// (when present) smoke-imports the small real Telegram sample.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../dsh-telegram-vector-search/lib/db.js'
import { peek } from '../dsh-telegram-vector-search/lib/parse.js'
import { chunkText } from '../dsh-telegram-vector-search/lib/chunk.js'
import { messageLink } from '../dsh-telegram-vector-search/lib/links.js'
import { runImport } from '../dsh-telegram-vector-search/lib/import.js'

const root = new URL('..', import.meta.url)
const fixture = (name) => JSON.parse(readFileSync(new URL(`fixtures/${name}`, root), 'utf8'))

async function withTempDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-verify-'))
  const db = openDatabase(join(dir, 'archive.sqlite'))
  try {
    return await fn(db)
  } finally {
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

function count(db, sql, ...params) {
  return Number(db.prepare(sql).get(...params).count)
}

function ftsHits(db, query) {
  return db.prepare('SELECT tg_id FROM messages_fts WHERE messages_fts MATCH ? ORDER BY tg_id').all(query)
    .map((row) => Number(row.tg_id))
}

const report = {}

async function verifySynthetic() {
  const topic = fixture('result-topic.json')
  const full = fixture('full-export.json')

  const peeked = peek(topic)
  assert.equal(peeked.length, 1)
  assert.equal(peeked[0].topicId, 1000)
  assert.equal(peeked[0].msgCount, 100)
  const peekedFull = peek(full)
  assert.equal(peekedFull.length, 3)
  assert.equal(peekedFull[1].topicId, null)

  const synthetic = await withTempDb(async (db) => {
    const first = await runImport(db, topic, { batchSize: 20 })
    assert.equal(first.status, 'done')
    assert.equal(first.added, 100)
    assert.equal(first.mnemonic, 'testovyy-topik')
    assert.equal(first.topicId, 1000)
    assert.equal(first.messageCount, 100)

    const chat = db.prepare('SELECT * FROM chats').get()
    const longRaw = topic.messages.find((message) => message.id === 1016)
    const longChunks = chunkText(longRaw.text)
    assert.ok(longChunks.length > 1)
    for (const chunk of longChunks) {
      assert.equal(chunk.text, longRaw.text.slice(chunk.startChar, chunk.endChar))
      assert.ok(chunk.endChar - chunk.startChar <= 600)
    }
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages WHERE tg_id = 1016 AND chunk_count = ?',
      longChunks.length), 1)
    for (let i = 1; i < longChunks.length; i += 1) {
      const previous = longChunks[i - 1]
      const overlap = previous.endChar - longChunks[i].startChar
      assert.ok(overlap > 0)
      const ratio = overlap / (previous.endChar - previous.startChar)
      assert.ok(ratio > 0.1 && ratio < 0.2)
    }

    assert.equal(count(db, "SELECT COUNT(*) AS count FROM messages WHERE type = 'service'"), 3)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages WHERE has_media = 1'), 6)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages WHERE topic_id = 1000'), 100)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages WHERE reply_to_msg_id IS NULL'), 90)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages WHERE tg_id = 1000 AND reply_to_msg_id IS NULL AND type = \'service\''), 1)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages WHERE tg_id = 1002 AND reply_to_msg_id = 1001'), 1)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages WHERE tg_id = 1016'), 1)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages WHERE tg_id = 1017 AND chunk_count = 0'), 1)
    assert.equal(ftsHits(db, 'кириллицей').includes(1001), true)
    assert.equal(ftsHits(db, 'text_entities').includes(1015), true)
    assert.equal(ftsHits(db, '"предложение номер 10"').includes(1016), true)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages_fts'), 91)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages_fts WHERE tg_id = 1000'), 0)

    const reimport = await runImport(db, topic, { batchSize: 30 })
    assert.equal(reimport.added, 0)
    assert.equal(reimport.updated, 0)
    assert.equal(reimport.skipped, 100)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM chats'), 1)

    const modified = structuredClone(topic)
    const edited = modified.messages.find((message) => message.id === 1006)
    edited.text = 'Новый текст после правки.'
    edited.text_entities = [{ type: 'plain', text: edited.text }]
    edited.edited_unixtime = String(Number(edited.edited_unixtime) + 60)
    modified.messages.push({
      id: 1100, type: 'message', date: '2025-01-01T11:41:00Z', date_unixtime: '1735731660',
      from: 'Анна', from_id: 'user2', reply_to_message_id: 1000,
      text: 'Совершенно новое сообщение.', text_entities: [{ type: 'plain', text: 'Совершенно новое сообщение.' }],
    })
    const updated = await runImport(db, modified, { batchSize: 25 })
    assert.equal(updated.added, 1)
    assert.equal(updated.updated, 1)
    assert.equal(updated.skipped, 99)
    assert.equal(ftsHits(db, 'Исходный').length, 0)
    assert.equal(ftsHits(db, 'правки').includes(1006), true)
    assert.equal(ftsHits(db, 'Совершенно').includes(1100), true)

    return {
      chat: { mnemonic: chat.mnemonic, tg_id: chat.tg_id, topic_id: chat.topic_id },
      firstImport: { added: first.added, messageCount: first.messageCount, lastDate: first.lastDate },
      reimport: { added: reimport.added, updated: reimport.updated, skipped: reimport.skipped },
      update: { added: updated.added, updated: updated.updated, skipped: updated.skipped },
      chunks: { longMessage: longChunks.length },
      fts: 91,
      replyNull: 90,
      links: {
        topic: messageLink({ tg_id: 9900000001 }, { tg_id: 1018, topic_id: 1000 }),
        noTopic: messageLink({ tg_id: 9900000001 }, { tg_id: 2001 }),
        username: messageLink({ tg_id: 9900000001, username: 'test_chat' }, { tg_id: 1018, topic_id: 1000 }),
      },
    }
  })

  const cancellation = await withTempDb(async (db) => {
    const controller = new AbortController()
    let aborted = false
    const cancelled = await runImport(db, topic, {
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
    assert.equal(cancelled.messageCount, 14)
    const run = db.prepare('SELECT * FROM import_runs WHERE id = ?').get(cancelled.runId)
    assert.equal(run.status, 'cancelled')
    const completed = await runImport(db, topic, { batchSize: 30 })
    assert.equal(completed.status, 'done')
    assert.equal(completed.added, 86)
    assert.equal(completed.skipped, 14)
    assert.equal(completed.messageCount, 100)
    return {
      cancelled: { status: cancelled.status, processed: cancelled.processed },
      resumed: { added: completed.added, skipped: completed.skipped, messageCount: completed.messageCount },
    }
  })

  const fullExport = await withTempDb(async (db) => {
    const first = await runImport(db, full, { chatKey: 'chats:0', mnemonic: 'same', batchSize: 2 })
    const second = await runImport(db, full, { chatKey: 'chats:1', mnemonic: 'same', batchSize: 2 })
    assert.equal(first.mnemonic, 'same')
    assert.equal(second.mnemonic, 'same-2')
    assert.equal(second.added, 6)
    const chatB = db.prepare('SELECT * FROM chats WHERE mnemonic = ?').get('same-2')
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages WHERE chat_id = ? AND topic_id = 5000', chatB.id), 3)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages WHERE chat_id = ? AND topic_id = 6000', chatB.id), 3)
    return { firstMnemonic: first.mnemonic, secondMnemonic: second.mnemonic, chats: 2 }
  })

  report.synthetic = { ...synthetic, cancellation, fullExport }
}

async function verifyRealSample() {
  const samplePath = new URL('../samples/sheregesh-questions-small.json', import.meta.url)
  if (!existsSync(samplePath)) {
    report.realSample = { skipped: true, reason: 'samples/sheregesh-questions-small.json not found' }
    return
  }
  const data = JSON.parse(readFileSync(samplePath, 'utf8'))
  const peeked = peek(data)
  assert.equal(peeked.length, 1)
  assert.equal(peeked[0].msgCount, 4734)
  assert.equal(peeked[0].topicId, 387014)
  report.realSample = await withTempDb(async (db) => {
    const result = await runImport(db, data, { batchSize: 1000 })
    assert.equal(result.status, 'done')
    assert.equal(result.added, 4734)
    assert.equal(result.mnemonic, 'voprosy-po-kurortu')
    assert.equal(result.topicId, 387014)
    assert.equal(result.messageCount, 4734)
    assert.equal(result.firstDate, 1765769597)
    assert.equal(result.lastDate, 1797519622)
    assert.equal(count(db, "SELECT COUNT(*) AS count FROM messages WHERE type = 'service'"), 4)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages WHERE has_media = 1'), 312)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages WHERE topic_id = 387014'), 4734)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages WHERE reply_to_msg_id IS NULL'), 1661)
    assert.equal(count(db, 'SELECT COUNT(*) AS count FROM messages_fts'), 4572)
    return {
      added: result.added,
      mnemonic: result.mnemonic,
      topicId: result.topicId,
      firstDate: result.firstDate,
      lastDate: result.lastDate,
      service: 4,
      media: 312,
      fts: 4572,
      topicRoot: 387014,
    }
  })
}

try {
  await verifySynthetic()
  await verifyRealSample()
  report.status = 'ok'
  console.log(JSON.stringify(report, null, 2))
} catch (error) {
  report.status = 'failed'
  report.error = String(error?.stack ?? error)
  console.log(JSON.stringify(report, null, 2))
  process.exitCode = 1
}
