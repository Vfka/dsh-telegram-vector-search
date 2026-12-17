/**
 * In-memory, single-writer job queue for imports and maintenance operations.
 *
 * SQLite and LanceDB Embedded expect one writer; the queue serializes every
 * mutating operation. Jobs are intentionally not persisted across a DSH
 * restart: import is idempotent, and a repeated import catches up the rest.
 */
import { randomUUID } from 'node:crypto'

const DEFAULT_MAX_JOBS = 50

function nowMs() {
  return Date.now()
}

function errorMessage(error) {
  return String(error?.message ?? error)
}

/** Public, JSON-safe view of a job (no AbortController or cleanup functions). */
export function jobSnapshot(job) {
  if (job === undefined || job === null) return null
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    phase: job.phase,
    processed: job.processed,
    total: job.total,
    embedded: job.embedded,
    tokens: job.tokens,
    error: job.error,
    result: job.result,
    meta: job.meta,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  }
}

/**
 * @typedef {{
 *   id: string,
 *   type: string,
 *   status: 'queued'|'running'|'done'|'failed'|'cancelled',
 *   phase: string,
 *   processed: number, total: number, embedded: number, tokens: number,
 *   error: string|null, result: unknown, meta: unknown,
 *   createdAt: number, startedAt: number|null, finishedAt: number|null,
 *   abort: AbortController, cancelRequested: boolean,
 *   cleanups: (() => Promise<void>|void)[],
 *   run: (context: { job: object, signal: AbortSignal, progress: (patch: object) => void }) => Promise<unknown>,
 *   addCleanup: (fn: () => Promise<void>|void) => void,
 *   update: (patch: object) => void,
 * }} Job
 */
export class JobQueue {
  constructor(options = {}) {
    this.maxJobs = Number.isInteger(options.maxJobs) && options.maxJobs > 0
      ? options.maxJobs
      : DEFAULT_MAX_JOBS
    this.now = typeof options.now === 'function' ? options.now : nowMs
    /** @type {Map<string, Job>} */
    this.jobs = new Map()
    /** @type {Job[]} */
    this.queue = []
    this.draining = false
    this.drainPromise = null
    this.disposed = false
  }

  /**
   * Add a job. `run` receives an AbortSignal and a progress updater.
   * @param {{ type: string, run: Function, meta?: unknown }} request
   * @returns {Job}
   */
  enqueue(request) {
    if (this.disposed) throw new Error('job queue is disposed')
    const job = {
      id: randomUUID(),
      type: String(request.type ?? 'job'),
      status: 'queued',
      phase: 'queued',
      processed: 0,
      total: 0,
      embedded: 0,
      tokens: 0,
      error: null,
      result: null,
      meta: request.meta ?? null,
      createdAt: this.now(),
      startedAt: null,
      finishedAt: null,
      abort: new AbortController(),
      cancelRequested: false,
      cleanups: [],
      run: request.run,
      addCleanup(fn) {
        if (typeof fn === 'function') this.cleanups.push(fn)
      },
      update(patch) {
        if (patch === null || typeof patch !== 'object') return
        if (typeof patch.phase === 'string') job.phase = patch.phase
        for (const field of ['processed', 'total', 'embedded', 'tokens']) {
          if (Number.isFinite(Number(patch[field]))) job[field] = Number(patch[field])
        }
      },
    }
    this.jobs.set(job.id, job)
    this.queue.push(job)
    this.#pump()
    return job
  }

  get(id) {
    return this.jobs.get(id)
  }

  list() {
    return [...this.jobs.values()].map(jobSnapshot)
  }

  /**
   * Request cancellation. A queued job is cancelled immediately; a running
   * job is aborted and finishes as `cancelled` when its operation unwinds.
   */
  async cancel(id) {
    const job = this.jobs.get(id)
    if (job === undefined) return undefined
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
      return jobSnapshot(job)
    }
    job.cancelRequested = true
    job.abort.abort()
    if (job.status === 'queued') {
      this.queue = this.queue.filter((candidate) => candidate !== job)
      await this.#finalize(job, 'cancelled', null)
    } else {
      job.phase = 'cancelling'
    }
    return jobSnapshot(job)
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    const pendingCleanups = []
    for (const job of this.jobs.values()) {
      if (job.status === 'queued') {
        job.cancelRequested = true
        job.abort.abort()
        pendingCleanups.push(this.#finalize(job, 'cancelled', null))
      } else if (job.status === 'running') {
        job.cancelRequested = true
        job.abort.abort()
      }
    }
    this.queue = []
    await Promise.all(pendingCleanups)
    if (this.drainPromise !== null) {
      await Promise.race([
        this.drainPromise.catch(() => {}),
        new Promise((resolve) => {
          const timer = setTimeout(resolve, 5000)
          timer.unref?.()
        }),
      ])
    }
  }

  #pump() {
    if (this.draining || this.disposed) return
    this.draining = true
    this.drainPromise = (async () => {
      while (this.queue.length > 0 && !this.disposed) {
        const job = this.queue.shift()
        if (job.status !== 'queued') continue
        if (job.cancelRequested || job.abort.signal.aborted) {
          await this.#finalize(job, 'cancelled', null)
          continue
        }
        job.status = 'running'
        job.phase = 'running'
        job.startedAt = this.now()
        let status = 'done'
        let error = null
        try {
          const result = await job.run({
            job,
            signal: job.abort.signal,
            progress: (patch) => job.update(patch),
          })
          job.result = result === undefined ? null : result
          if (job.cancelRequested || job.abort.signal.aborted || result?.status === 'cancelled') {
            status = 'cancelled'
          } else if (result?.status === 'failed') {
            status = 'failed'
            error = result.error === null || result.error === undefined
              ? 'job failed'
              : String(result.error)
          }
        } catch (caught) {
          if (job.cancelRequested || job.abort.signal.aborted || caught?.code === 'ABORTED') {
            status = 'cancelled'
          } else {
            status = 'failed'
            error = errorMessage(caught)
          }
        }
        await this.#finalize(job, status, error)
      }
    })().finally(() => {
      this.draining = false
      this.drainPromise = null
      if (this.queue.length > 0 && !this.disposed) this.#pump()
    })
  }

  async #runCleanups(job) {
    const cleanups = job.cleanups.splice(0)
    for (const cleanup of cleanups) {
      try {
        await cleanup()
      } catch {
        // Cleanup failure must not hide the job outcome.
      }
    }
  }

  async #finalize(job, status, error) {
    await this.#runCleanups(job)
    job.status = status
    job.error = status === 'failed' ? (error ?? 'job failed') : null
    job.finishedAt = this.now()
    if (status === 'done') job.phase = 'done'
    else if (status === 'failed') job.phase = 'failed'
    else if (status === 'cancelled') job.phase = 'cancelled'
    this.#prune()
  }

  #prune() {
    if (this.jobs.size <= this.maxJobs) return
    const finished = [...this.jobs.values()]
      .filter((job) => job.status !== 'queued' && job.status !== 'running')
      .sort((a, b) => (a.finishedAt ?? a.createdAt) - (b.finishedAt ?? b.createdAt))
    for (const job of finished) {
      if (this.jobs.size <= this.maxJobs) break
      this.jobs.delete(job.id)
    }
  }
}

export { errorMessage }
