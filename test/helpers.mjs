import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../dsh-telegram-vector-search/lib/db.js'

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

export function createArchiveWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-ws-'))
  const dbPath = join(dir, 'archive.sqlite')
  const lanceDir = join(dir, 'lance')
  const db = openDatabase(dbPath)
  return {
    dir,
    dbPath,
    lanceDir,
    db,
    config(overrides = {}) {
      const { embedding = {}, chunk = {}, lance = {}, ...rest } = overrides
      return {
        ...rest,
        embedding: {
          model: 'fake/embed-v1',
          dimensions: 16,
          pricePerMillionTokens: 0,
          ...embedding,
        },
        chunk: {
          maxChars: 600,
          windowChars: 500,
          overlapRatio: 0.15,
          context: 'none',
          ...chunk,
        },
        lance: {
          enabled: true,
          dataDir: lanceDir,
          ...lance,
          index: { minRows: 100000, distanceType: 'cosine', ...(lance.index ?? {}) },
        },
      }
    },
    cleanup() {
      try { db.close() } catch {}
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
