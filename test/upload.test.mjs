import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, writeFileSync, utimesSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanupOldUploads,
  cleanupUpload,
  parseUploadedJson,
  receiveUpload,
} from '../dsh-telegram-vector-search/lib/upload.js'

function uploadRequest(body, contentType = 'application/octet-stream', extraHeaders = {}) {
  return new Request('http://localhost/upload', {
    method: 'POST',
    headers: { 'content-type': contentType, ...extraHeaders },
    body,
  })
}

test('receiveUpload streams bytes to a temp file and cleanup removes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-upload-'))
  const received = await receiveUpload(uploadRequest(Buffer.from('{"ok":true}')), {
    tempDir: dir,
    maxBytes: 1024,
  })
  assert.equal(received.bytes, 11)
  assert.equal(await readFile(received.path, 'utf8'), '{"ok":true}')
  await cleanupUpload(received.path)
  assert.deepEqual(readdirSync(dir), [])
})

test('receiveUpload rejects wrong content type, oversize and empty bodies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-upload-'))
  await assert.rejects(
    () => receiveUpload(uploadRequest('{}', 'application/json'), { tempDir: dir, maxBytes: 10 }),
    (error) => error.code === 'invalid_content_type' && error.status === 415,
  )
  await assert.rejects(
    () => receiveUpload(uploadRequest('x'.repeat(20)), { tempDir: dir, maxBytes: 10 }),
    (error) => error.code === 'file_too_large' && error.status === 413,
  )
  await assert.rejects(
    () => receiveUpload(uploadRequest(Buffer.alloc(0)), { tempDir: dir, maxBytes: 10 }),
    (error) => error.code === 'empty_body',
  )
  assert.deepEqual(readdirSync(dir), [])
})

test('cleanupOldUploads removes only stale upload-* files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-upload-'))
  const old = join(dir, 'upload-old.json')
  const fresh = join(dir, 'upload-fresh.json')
  const other = join(dir, 'notes.txt')
  writeFileSync(old, '{}')
  writeFileSync(fresh, '{}')
  writeFileSync(other, '{}')
  const ancient = new Date(Date.now() - 2 * 60 * 60 * 1000)
  utimesSync(old, ancient, ancient)
  utimesSync(other, ancient, ancient)
  const removed = await cleanupOldUploads(dir, { maxAgeMs: 60 * 60 * 1000 })
  assert.equal(removed, 1)
  assert.deepEqual(readdirSync(dir).sort(), ['notes.txt', 'upload-fresh.json'])
})

test('parseUploadedJson reports invalid JSON as an AppError', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-upload-'))
  const path = join(dir, 'bad.json')
  writeFileSync(path, '{bad')
  await assert.rejects(
    () => parseUploadedJson(path),
    (error) => error.code === 'invalid_export' && error.status === 400,
  )
})
