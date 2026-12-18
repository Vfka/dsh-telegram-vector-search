/**
 * SQLite storage for the Telegram Vector Search.
 *
 * The database is the source of truth for chats, messages, and full-text
 * search. Embeddings and chunks are not stored here: they belong to the
 * derived LanceDB index.
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * Current schema version stored in `meta.schema_version`.
 * v2 (Sprint 3): chats.chunker_version, import_runs.tokens/cost_usd,
 * messages.text_lc (for exact substring search), meta chunker/context keys.
 */
export const SCHEMA_VERSION = 2

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mnemonic TEXT NOT NULL UNIQUE,
  tg_id INTEGER,
  title TEXT NOT NULL,
  type TEXT,
  topic_id INTEGER,
  chunker_version TEXT,
  dim INTEGER NOT NULL DEFAULT 0,
  embedding_model TEXT,
  message_count INTEGER DEFAULT 0,
  first_date INTEGER,
  last_date INTEGER,
  imported_at INTEGER,
  updated_at INTEGER,
  source_path TEXT,
  meta TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_chats_source
  ON chats(tg_id, COALESCE(topic_id, 0))
  WHERE tg_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS messages (
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  tg_id INTEGER NOT NULL,
  type TEXT NOT NULL DEFAULT 'message',
  date INTEGER NOT NULL,
  author TEXT,
  author_id TEXT,
  text TEXT,
  text_lc TEXT,
  has_media INTEGER NOT NULL DEFAULT 0,
  media_type TEXT,
  reply_to_msg_id INTEGER,
  topic_id INTEGER,
  content_hash TEXT,
  raw TEXT,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, tg_id)
);

CREATE INDEX IF NOT EXISTS idx_msg_date   ON messages(chat_id, date);
CREATE INDEX IF NOT EXISTS idx_msg_author ON messages(chat_id, author);
CREATE INDEX IF NOT EXISTS idx_msg_media  ON messages(chat_id, has_media);
CREATE INDEX IF NOT EXISTS idx_msg_reply  ON messages(chat_id, reply_to_msg_id);
CREATE INDEX IF NOT EXISTS idx_msg_topic  ON messages(chat_id, topic_id);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  chat_id UNINDEXED,
  tg_id UNINDEXED,
  text,
  tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS import_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL,
  phase TEXT,
  added INTEGER DEFAULT 0,
  updated INTEGER DEFAULT 0,
  skipped INTEGER DEFAULT 0,
  embedded INTEGER DEFAULT 0,
  tokens INTEGER DEFAULT 0,
  cost_usd REAL DEFAULT 0,
  error TEXT,
  summary TEXT
);

CREATE INDEX IF NOT EXISTS idx_import_runs_chat ON import_runs(chat_id);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
`

/**
 * Resolve the configured database path. An empty `dbPath` means the default
 * location under the profile data directory.
 * @param {{ dbPath?: string }} [config]
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function resolveDbPath(config = {}, env = process.env) {
  if (typeof config.dbPath === 'string' && config.dbPath.trim() !== '') {
    return resolve(config.dbPath)
  }
  const profileDir = env.DSH_PROFILE_DIR
  if (typeof profileDir !== 'string' || profileDir.trim() === '') {
    throw new Error('dbPath is empty and DSH_PROFILE_DIR is not set')
  }
  return join(profileDir, 'data', 'telegram-chat-archive', 'archive.sqlite')
}

/**
 * Open (and, if needed, migrate) the archive database.
 * @param {string} dbPath absolute path or ':memory:'
 * @returns {DatabaseSync}
 */
export function openDatabase(dbPath) {
  if (typeof dbPath !== 'string' || dbPath.trim() === '') {
    throw new TypeError('openDatabase: dbPath must be a non-empty string')
  }
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true })
  }
  const db = new DatabaseSync(dbPath)
  try {
    migrateDatabase(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/**
 * Apply the schema when needed and verify the stored version.
 * @param {DatabaseSync} db
 */
export function migrateDatabase(db) {
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')

  let currentVersion = null
  const metaExists = db.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
  ).get()
  if (metaExists) {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()
    if (row !== undefined) {
      const version = Number(row.value)
      if (!Number.isInteger(version) || version < 1) {
        throw new Error(`meta.schema_version is invalid: ${JSON.stringify(row.value)}`)
      }
      if (version > SCHEMA_VERSION) {
        throw new Error(
          `database schema version ${version} is newer than supported version ${SCHEMA_VERSION}`,
        )
      }
      currentVersion = version
      if (version === SCHEMA_VERSION) return
    }
  }

  transaction(db, () => {
    db.exec(SCHEMA_SQL)
    if (currentVersion === 1) {
      addColumnIfMissing(db, 'chats', 'chunker_version', 'TEXT')
      addColumnIfMissing(db, 'import_runs', 'tokens', 'INTEGER DEFAULT 0')
      addColumnIfMissing(db, 'import_runs', 'cost_usd', 'REAL DEFAULT 0')
      addColumnIfMissing(db, 'messages', 'text_lc', 'TEXT')
      backfillTextLc(db)
    }
    db.prepare(
      "INSERT INTO meta (key, value) VALUES ('schema_version', ?) " +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(String(SCHEMA_VERSION))
  })
}

function columnNames(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name))
}

function addColumnIfMissing(db, table, column, definition) {
  if (columnNames(db, table).has(column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

function backfillTextLc(db) {
  const rows = db.prepare(
    "SELECT chat_id, tg_id, text FROM messages WHERE text_lc IS NULL AND text IS NOT NULL",
  ).all()
  const update = db.prepare(
    'UPDATE messages SET text_lc = ? WHERE chat_id = ? AND tg_id = ?',
  )
  for (const row of rows) {
    update.run(String(row.text).toLowerCase(), row.chat_id, row.tg_id)
  }
}

/** Look up a chat row by its mnemonic. */
export function getChatByMnemonic(db, mnemonic) {
  return db.prepare('SELECT * FROM chats WHERE mnemonic = ?').get(mnemonic)
}

/** Look up a chat row by its numeric id. */
export function getChatById(db, chatId) {
  return db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId)
}

/**
 * Run a synchronous function inside a write transaction.
 * @template T
 * @param {DatabaseSync} db
 * @param {() => T} fn
 * @returns {T}
 */
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Rollback failure must not hide the original error.
    }
    throw error
  }
}

/** Read the stored schema version, or `null` for an empty database. */
export function getSchemaVersion(db) {
  const metaExists = db.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
  ).get()
  if (!metaExists) return null
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()
  return row === undefined ? null : Number(row.value)
}

/** Close a database connection, if it is open. */
export function closeDatabase(db) {
  if (db !== undefined && db !== null) db.close()
}
