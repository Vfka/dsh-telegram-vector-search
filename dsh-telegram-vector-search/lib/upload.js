/**
 * Streaming raw upload intake for Telegram export JSON files.
 *
 * The HTTP route receives `application/octet-stream`; bytes are written to a
 * unique temp file with an enforced size limit. The caller owns the returned
 * path and must schedule its cleanup (peek deletes immediately, import hands
 * ownership to the job queue).
 */
import { mkdir, readdir, rm, stat, open } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AppError } from './errors.js'
import { resolveDbPath } from './db.js'

/** Directory for upload temp files, beside the SQLite archive. */
export function resolveTempDir(config = {}, env = process.env) {
  const dbPath = resolveDbPath(config, env)
  if (dbPath === ':memory:') {
    throw new Error('temp uploads require a file-backed database, not :memory:')
  }
  return join(dirname(resolve(dbPath)), 'tmp')
}

function contentLength(request) {
  const raw = request.headers.get('content-length')
  if (raw === null || raw === '') return null
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Validate the upload request and write its body to a temp file.
 * @returns {Promise<{ path: string, bytes: number, dir: string }>}
 */
export async function receiveUpload(request, options) {
  if (request.method !== 'POST') {
    throw new AppError('method_not_allowed', 'Upload requires POST', 405)
  }
  const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/octet-stream') {
    throw new AppError('invalid_content_type', 'content-type must be application/octet-stream', 415)
  }
  const maxBytes = Number(options?.maxBytes)
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error('receiveUpload: maxBytes must be a positive number')
  }
  const declared = contentLength(request)
  if (declared !== null && declared > maxBytes) {
    throw new AppError('file_too_large', `file exceeds the ${maxBytes} byte limit`, 413)
  }
  const dir = options.tempDir ?? resolveTempDir(options.config ?? {}, options.env)
  await mkdir(dir, { recursive: true })
  const path = join(dir, `upload-${randomUUID()}.json`)
  const handle = await open(path, 'wx', 0o600)
  let bytes = 0
  const reader = request.body?.getReader()
  try {
    if (reader === undefined) {
      throw new AppError('empty_body', 'request body is empty', 400)
    }
    while (true) {
      if (request.signal?.aborted) {
        const error = new Error('upload aborted')
        error.code = 'ABORTED'
        throw error
      }
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) {
        throw new AppError('file_too_large', `file exceeds the ${maxBytes} byte limit`, 413)
      }
      await handle.write(value)
    }
    await handle.close()
    if (bytes === 0) {
      await rm(path, { force: true })
      throw new AppError('empty_body', 'request body is empty', 400)
    }
    return { path, bytes, dir }
  } catch (error) {
    try {
      await handle.close()
    } catch {
      // Closing may fail after an aborted write; the temp file is removed below.
    }
    try {
      reader?.cancel?.().catch?.(() => {})
    } catch {
      // Best-effort stream cancellation.
    }
    await rm(path, { force: true })
    throw error
  }
}

/** Remove one temp upload (safe to call more than once). */
export async function cleanupUpload(path) {
  if (typeof path !== 'string' || path === '') return
  await rm(path, { force: true })
}

/** Remove stale temp uploads older than `maxAgeMs` (best effort). */
export async function cleanupOldUploads(tempDir, options = {}) {
  const maxAgeMs = Number(options.maxAgeMs ?? 60 * 60 * 1000)
  const now = options.now ?? Date.now()
  let entries
  try {
    entries = await readdir(tempDir, { withFileTypes: true })
  } catch {
    return 0
  }
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (!entry.name.startsWith('upload-')) continue
    const path = join(tempDir, entry.name)
    try {
      const info = await stat(path)
      if (now - info.mtimeMs >= maxAgeMs) {
        await rm(path, { force: true })
        removed += 1
      }
    } catch {
      // Ignore files that disappear concurrently.
    }
  }
  return removed
}

/** Read and parse an uploaded export JSON, translating syntax errors. */
export async function parseUploadedJson(path) {
  const { readFile } = await import('node:fs/promises')
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw new AppError('upload_read_failed', `cannot read uploaded file: ${error.message}`, 500)
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new AppError('invalid_export', `file is not valid JSON: ${error.message}`, 400)
  }
}
