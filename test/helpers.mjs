import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../dsh-telegram-archive/lib/db.js'

export function createTestDb() {
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-test-'))
  const path = join(dir, 'archive.sqlite')
  const db = openDatabase(path)
  return {
    db,
    path,
    cleanup() {
      try { db.close() } catch {}
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
