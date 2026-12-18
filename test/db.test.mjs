import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SCHEMA_VERSION, closeDatabase, getSchemaVersion, migrateDatabase, openDatabase, resolveDbPath, transaction,
} from '../dsh-telegram-vector-search/lib/db.js'

test('openDatabase creates the current schema version and reopens idempotently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-db-'))
  const path = join(dir, 'archive.sqlite')
  try {
    const db = openDatabase(path)
    assert.equal(getSchemaVersion(db), SCHEMA_VERSION)
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name")
      .all().map((row) => row.name)
    for (const table of ['chats', 'messages', 'messages_fts', 'import_runs', 'meta']) {
      assert.ok(tables.includes(table), `missing table ${table}`)
    }
    closeDatabase(db)

    const reopened = openDatabase(path)
    assert.equal(getSchemaVersion(reopened), SCHEMA_VERSION)
    migrateDatabase(reopened)
    assert.equal(getSchemaVersion(reopened), SCHEMA_VERSION)
    closeDatabase(reopened)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('foreign keys cascade messages when a chat is deleted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-db-'))
  const db = openDatabase(join(dir, 'archive.sqlite'))
  try {
    db.prepare("INSERT INTO chats (mnemonic, title) VALUES ('chat', 'Chat')").run()
    const chatId = Number(db.prepare("SELECT id FROM chats WHERE mnemonic = 'chat'").get().id)
    db.prepare('INSERT INTO messages (chat_id, tg_id, type, date, text) VALUES (?, ?, ?, ?, ?)')
      .run(chatId, 1, 'message', 100, 'hello')
    db.prepare('DELETE FROM chats WHERE id = ?').run(chatId)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages').get().count, 0)
  } finally {
    closeDatabase(db)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unique source identity is (tg_id, topic_id)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-db-'))
  const db = openDatabase(join(dir, 'archive.sqlite'))
  try {
    const insert = db.prepare('INSERT INTO chats (mnemonic, tg_id, title, topic_id) VALUES (?, ?, ?, ?)')
    insert.run('a', 777, 'A', 100)
    insert.run('b', 777, 'B', 200)
    assert.throws(() => insert.run('c', 777, 'C', 100), /UNIQUE/)
    insert.run('d', 888, 'D', null)
    assert.throws(() => insert.run('e', 888, 'E', null), /UNIQUE/)
  } finally {
    closeDatabase(db)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('transaction rolls back on error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-db-'))
  const db = openDatabase(join(dir, 'archive.sqlite'))
  try {
    assert.throws(() => transaction(db, () => {
      db.prepare("INSERT INTO chats (mnemonic, title) VALUES ('tx', 'TX')").run()
      throw new Error('boom')
    }), /boom/)
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM chats WHERE mnemonic = 'tx'").get().count, 0)
  } finally {
    closeDatabase(db)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveDbPath uses explicit path or the profile data directory', () => {
  assert.equal(resolveDbPath({ dbPath: '/tmp/archive.sqlite' }), '/tmp/archive.sqlite')
  const resolved = resolveDbPath({}, { DSH_PROFILE_DIR: '/data/profiles/web' })
  assert.equal(resolved, '/data/profiles/web/data/telegram-chat-archive/archive.sqlite')
  assert.throws(() => resolveDbPath({}, {}), /DSH_PROFILE_DIR/)
})

test('openDatabase creates missing parent directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-db-'))
  const path = join(dir, 'nested', 'deep', 'archive.sqlite')
  try {
    const db = openDatabase(path)
    assert.ok(existsSync(path))
    closeDatabase(db)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
