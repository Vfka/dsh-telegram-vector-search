import test from 'node:test'
import assert from 'node:assert/strict'
import { JobQueue, jobSnapshot } from '../dsh-telegram-vector-search/lib/jobs.js'

function wait(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await wait(10)
  }
}

test('JobQueue runs jobs serially and records progress/results', async () => {
  const queue = new JobQueue()
  const order = []
  const first = queue.enqueue({
    type: 'one',
    run: async ({ progress }) => {
      order.push('one:start')
      progress({ phase: 'work', processed: 1, total: 2, embedded: 3, tokens: 4 })
      await wait(30)
      order.push('one:end')
      return { value: 1 }
    },
  })
  const second = queue.enqueue({
    type: 'two',
    run: async () => {
      order.push('two')
      return { value: 2 }
    },
  })
  await waitFor(() => queue.get(first.id).status === 'done' && queue.get(second.id).status === 'done')
  assert.deepEqual(order, ['one:start', 'one:end', 'two'])
  const snapshot = jobSnapshot(queue.get(first.id))
  assert.equal(snapshot.status, 'done')
  assert.equal(snapshot.processed, 1)
  assert.equal(snapshot.total, 2)
  assert.equal(snapshot.embedded, 3)
  assert.equal(snapshot.tokens, 4)
  assert.deepEqual(snapshot.result, { value: 1 })
  assert.equal('abort' in snapshot, false)
  await queue.dispose()
})

test('JobQueue cancels queued and running jobs and runs cleanups', async () => {
  const queue = new JobQueue()
  const cleaned = []
  let release
  const blocker = queue.enqueue({
    type: 'block',
    run: () => new Promise((resolve) => {
      release = resolve
    }),
  })
  const queued = queue.enqueue({
    type: 'queued',
    run: async () => ({ value: 'never' }),
  })
  queued.addCleanup(() => cleaned.push('queued'))
  await waitFor(() => queue.get(blocker.id).status === 'running')
  await queue.cancel(queued.id)
  assert.equal(jobSnapshot(queue.get(queued.id)).status, 'cancelled')
  assert.deepEqual(cleaned, ['queued'])
  release({ value: 'released' })
  await waitFor(() => queue.get(blocker.id).status === 'done')

  const cancellable = queue.enqueue({
    type: 'cancellable',
    run: async ({ signal }) => {
      await new Promise((resolve) => {
        signal.addEventListener('abort', resolve, { once: true })
      })
      return { status: 'cancelled' }
    },
  })
  cancellable.addCleanup(() => cleaned.push('cancellable'))
  await waitFor(() => queue.get(cancellable.id).status === 'running')
  await queue.cancel(cancellable.id)
  await waitFor(() => queue.get(cancellable.id).status === 'cancelled')
  assert.ok(cleaned.includes('cancellable'))
  await queue.dispose()
})

test('JobQueue marks failures and prunes old finished jobs', async () => {
  const queue = new JobQueue({ maxJobs: 2 })
  const first = queue.enqueue({
    type: 'fail',
    run: async () => {
      throw new Error('boom')
    },
  })
  await waitFor(() => queue.get(first.id).status === 'failed')
  assert.equal(jobSnapshot(queue.get(first.id)).error, 'boom')
  const second = queue.enqueue({ type: 'ok', run: async () => ({}) })
  const third = queue.enqueue({ type: 'ok', run: async () => ({}) })
  await waitFor(() => queue.get(third.id).status === 'done')
  assert.equal(queue.jobs.size, 2)
  assert.equal(queue.get(first.id), undefined)
  await queue.dispose()
})

test('JobQueue result status failed/cancelled is reflected in job status', async () => {
  const queue = new JobQueue()
  const failed = queue.enqueue({
    type: 'import',
    run: async () => ({ status: 'failed', error: 'bad input' }),
  })
  const cancelled = queue.enqueue({
    type: 'import',
    run: async () => ({ status: 'cancelled' }),
  })
  await waitFor(() => queue.get(failed.id).status === 'failed' && queue.get(cancelled.id).status === 'cancelled')
  assert.equal(jobSnapshot(queue.get(failed.id)).error, 'bad input')
  await queue.dispose()
})
