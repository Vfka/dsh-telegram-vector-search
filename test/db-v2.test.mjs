import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, SCHEMA_VERSION } from '../dsh-telegram-vector-search/lib/db.js'

function createV1Database(path) {
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE chats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mnemonic TEXT NOT NULL UNIQUE,
      tg_id INTEGER, title TEXT NOT NULL, type TEXT, topic_id INTEGER,
      dim INTEGER NOT NULL DEFAULT 0, embedding_model TEXT,
      message_count INTEGER DEFAULT 0, first_date INTEGER, last_date INTEGER,
      imported_at INTEGER, updated_at INTEGER, source_path TEXT, meta TEXT
    );
    CREATE TABLE messages (
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      tg_id INTEGER NOT NULL, type TEXT NOT NULL DEFAULT 'message',
      date INTEGER NOT NULL, author TEXT, author_id TEXT, text TEXT,
      has_media INTEGER NOT NULL DEFAULT 0, media_type TEXT,
      reply_to_msg_id INTEGER, topic_id INTEGER, content_hash TEXT, raw TEXT,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (chat_id, tg_id)
    );
    CREATE TABLE import_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
      started_at INTEGER NOT NULL, finished_at INTEGER,
      status TEXT NOT NULL, phase TEXT,
      added INTEGER DEFAULT 0, updated INTEGER DEFAULT 0,
      skipped INTEGER DEFAULT 0, embedded INTEGER DEFAULT 0,
      error TEXT, summary TEXT
    );
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO meta (key, value) VALUES ('schema_version', '1');
    INSERT INTO chats (mnemonic, tg_id, title, type, topic_id, dim, embedding_model, message_count)
      VALUES ('legacy-chat', 42, 'Старый чат', 'private_supergroup', NULL, 0, NULL, 1);
    INSERT INTO messages (chat_id, tg_id, type, date, author, text, chunk_count)
      VALUES (1, 7, 'message', 100, 'Анна', 'Привет, КИРИЛЛИЦА!', 1);
    INSERT INTO import_runs (chat_id, started_at, status, phase)
      VALUES (1, 100, 'done', 'finalize');
  `)
  db.close()
}

test('schema v1 migrates to v2 with text_lc backfill and new usage columns', () => {
  assert.equal(SCHEMA_VERSION, 2)
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-v1-'))
  const path = join(dir, 'archive.sqlite')
  try {
    createV1Database(path)
    const db = openDatabase(path)
    try {
      const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value
      assert.equal(Number(version), 2)
      const columns = (table) => new Set(
        db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name),
      )
      assert.ok(columns('chats').has('chunker_version'))
      assert.ok(columns('messages').has('text_lc'))
      assert.ok(columns('import_runs').has('tokens'))
      assert.ok(columns('import_runs').has('cost_usd'))

      const message = db.prepare('SELECT * FROM messages WHERE tg_id = 7').get()
      assert.equal(message.text, 'Привет, КИРИЛЛИЦА!')
      assert.equal(message.text_lc, 'привет, кириллица!')
      const chat = db.prepare('SELECT * FROM chats').get()
      assert.equal(chat.mnemonic, 'legacy-chat')
      assert.equal(chat.chunker_version, null)
      const run = db.prepare('SELECT * FROM import_runs').get()
      assert.equal(run.tokens, 0)
      assert.equal(run.cost_usd, 0)
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fresh database starts at schema v2 with all new columns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-v2-'))
  const db = openDatabase(join(dir, 'archive.sqlite'))
  try {
    const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value
    assert.equal(Number(version), 2)
    const columns = new Set(db.prepare('PRAGMA table_info(messages)').all().map((row) => row.name))
    assert.ok(columns.has('text_lc'))
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
