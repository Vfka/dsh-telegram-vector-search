/**
 * OpenAI-compatible embeddings client.
 *
 * The client batches inputs by both count and estimated token budget, retries
 * transient failures (429/5xx/network) and rejects malformed responses. It
 * never logs or returns the API key.
 */

const DEFAULT_BATCH_SIZE = 64
const MAX_BATCH_SIZE = 2048
const MAX_INPUT_TOKENS = 8192
const DEFAULT_MAX_TOKENS_PER_REQUEST = 300000
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_TIMEOUT_MS = 30000

/** Default and maximum number of concurrent embedding requests. */
export const DEFAULT_EMBEDDING_CONCURRENCY = 4
export const MAX_EMBEDDING_CONCURRENCY = 32

/** Default query-side instruction for instruction-aware retrieval models (Qwen3). */
export const DEFAULT_QUERY_INSTRUCTION =
  'Given a web search query, retrieve relevant passages that answer the query'

/**
 * Conservative token estimate without a tokenizer dependency:
 * roughly two characters per token for mixed Russian/English chat text.
 * @param {string} text
 */
export function estimateTokens(text) {
  const value = typeof text === 'string' ? text : ''
  return Math.max(1, Math.ceil(value.length / 2))
}

function clampInteger(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function normalizeBaseUrl(value) {
  const base = typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
  if (base === '') throw new Error('embedding.baseUrl is empty')
  return base.replace(/\/+$/, '')
}

function abortError(signal) {
  const reason = signal?.reason
  if (reason !== undefined && reason !== null) return reason
  const error = new Error('embedding aborted')
  error.name = 'AbortError'
  error.code = 'ABORTED'
  return error
}

function requestSignal(timeoutMs, signal) {
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null
  if (timeout !== null && signal !== undefined && signal !== null) {
    return AbortSignal.any([signal, timeout])
  }
  return signal ?? timeout
}

function retryAfterMs(response) {
  const header = response?.headers?.get?.('retry-after')
  if (header === undefined || header === null || header === '') return null
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const date = Date.parse(header)
  if (Number.isFinite(date)) return Math.max(0, date - Date.now())
  return null
}

function isTokenLimitError(status, message) {
  if (status !== 400 && status !== 413 && status !== 422) return false
  return /token|context|too long|maximum|limit|too many|length/i.test(message)
}

function decodeEmbedding(value) {
  if (Array.isArray(value)) return value
  if (value instanceof Float32Array || value instanceof Float64Array) return Array.from(value)
  if (typeof value === 'string' && value !== '') {
    const bytes = Buffer.from(value, 'base64')
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const out = []
    for (let offset = 0; offset + 4 <= bytes.byteLength; offset += 4) {
      out.push(view.getFloat32(offset, true))
    }
    return out
  }
  return null
}

function validateVector(vector, expectedDimension) {
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error('embedding response contains an empty vector')
  }
  for (const value of vector) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error('embedding response contains a non-finite number')
    }
  }
  if (expectedDimension !== undefined && expectedDimension !== null && vector.length !== expectedDimension) {
    throw new Error(
      `embedding dimension mismatch: expected ${expectedDimension}, got ${vector.length}`,
    )
  }
  return vector
}

function normalizeResponse(json, textCount, expectedDimension) {
  const raw = json?.data
  const items = Array.isArray(raw) ? raw : (raw === undefined || raw === null ? [] : [raw])
  if (items.length !== textCount) {
    throw new Error(
      `embedding response count mismatch: requested ${textCount}, received ${items.length}`,
    )
  }
  const ordered = new Array(items.length)
  for (let position = 0; position < items.length; position += 1) {
    const item = items[position]
    if (item === null || typeof item !== 'object') {
      throw new Error(`embedding response item ${position} is not an object`)
    }
    const index = item.index === undefined || item.index === null ? position : Number(item.index)
    if (!Number.isInteger(index) || index < 0 || index >= textCount) {
      throw new Error(`embedding response has an invalid index: ${JSON.stringify(item.index)}`)
    }
    if (ordered[index] !== undefined) {
      throw new Error(`embedding response has a duplicate index: ${index}`)
    }
    ordered[index] = validateVector(decodeEmbedding(item.embedding), expectedDimension)
  }
  const usage = json?.usage ?? {}
  return {
    vectors: ordered,
    promptTokens: Number.isFinite(Number(usage.prompt_tokens)) ? Number(usage.prompt_tokens) : 0,
    totalTokens: Number.isFinite(Number(usage.total_tokens)) ? Number(usage.total_tokens) : 0,
  }
}

/**
 * Create an embeddings client.
 *
 * @param {{
 *   baseUrl: string,
 *   apiKey?: string,
 *   model: string,
 *   dimensions?: number|null,
 *   batchSize?: number,
 *   maxTokensPerRequest?: number,
 *   maxRetries?: number,
 *   timeoutMs?: number,
 *   queryInstruction?: string,
 *   concurrency?: number,
 *   fetchImpl?: typeof fetch,
 *   sleepImpl?: (ms: number) => Promise<void>,
 *   onUsage?: (usage: { promptTokens: number, totalTokens: number, requests: number }) => void,
 * }} options
 */
export function createEmbeddingClient(options) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createEmbeddingClient: options are required')
  }
  const baseUrl = normalizeBaseUrl(options.baseUrl)
  const apiKey = typeof options.apiKey === 'string' ? options.apiKey : ''
  const model = typeof options.model === 'string' && options.model.trim() !== ''
    ? options.model.trim()
    : 'qwen/qwen3-embedding-8b'
  const dimensions = options.dimensions === undefined || options.dimensions === null
    ? null
    : clampInteger(options.dimensions, null, 1, 100000)
  const batchSize = clampInteger(options.batchSize, DEFAULT_BATCH_SIZE, 1, MAX_BATCH_SIZE)
  const maxTokensPerRequest = clampInteger(
    options.maxTokensPerRequest,
    DEFAULT_MAX_TOKENS_PER_REQUEST,
    1,
    DEFAULT_MAX_TOKENS_PER_REQUEST,
  )
  const maxRetries = clampInteger(options.maxRetries, DEFAULT_MAX_RETRIES, 0, 10)
  const timeoutMs = clampInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1, 600000)
  const concurrency = clampInteger(
    options.concurrency,
    DEFAULT_EMBEDDING_CONCURRENCY,
    1,
    MAX_EMBEDDING_CONCURRENCY,
  )
  const queryInstruction = typeof options.queryInstruction === 'string'
    ? options.queryInstruction.trim()
    : ''
  const fetchImpl = options.fetchImpl ?? fetch
  const sleepImpl = options.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const onUsage = typeof options.onUsage === 'function' ? options.onUsage : null

  // Shared 429 gate: one rate-limited request pauses every worker.
  let pauseUntil = 0

  async function waitForPause(signal) {
    for (;;) {
      if (signal?.aborted) throw abortError(signal)
      const delay = pauseUntil - Date.now()
      if (delay <= 0) return
      await sleepImpl(delay)
    }
  }

  function pauseAll(ms) {
    const until = Date.now() + Math.max(0, Number(ms) || 0)
    if (until > pauseUntil) pauseUntil = until
  }

  async function callBatch(texts, signal) {
    if (apiKey === '') throw new Error('embedding API key is not configured')
    const payload = { model, input: texts, encoding_format: 'float' }
    if (dimensions !== null) payload.dimensions = dimensions
    const combined = requestSignal(timeoutMs, signal)
    const response = await fetchImpl(`${baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: combined,
    })
    if (!response.ok) {
      let body = ''
      try {
        body = await response.text()
      } catch {
        body = ''
      }
      const error = new Error(
        `embedding request failed with HTTP ${response.status}${body === '' ? '' : `: ${body.slice(0, 300)}`}`,
      )
      error.status = response.status
      error.retryAfterMs = retryAfterMs(response)
      error.retryable = response.status === 429 || response.status >= 500
      error.tokenLimit = isTokenLimitError(response.status, body)
      throw error
    }
    let json
    try {
      json = await response.json()
    } catch (error) {
      const wrapped = new Error(`embedding response is not valid JSON: ${error.message}`)
      wrapped.retryable = false
      throw wrapped
    }
    return normalizeResponse(json, texts.length, dimensions)
  }

  async function embedBatchWithRetry(texts, signal) {
    let attempt = 0
    for (;;) {
      if (signal?.aborted) throw abortError(signal)
      await waitForPause(signal)
      try {
        return await callBatch(texts, signal)
      } catch (error) {
        if (signal?.aborted) throw abortError(signal)
        if (error?.tokenLimit === true && texts.length > 1) {
          const middle = Math.floor(texts.length / 2)
          const left = await embedBatchWithRetry(texts.slice(0, middle), signal)
          const right = await embedBatchWithRetry(texts.slice(middle), signal)
          return {
            vectors: [...left.vectors, ...right.vectors],
            promptTokens: left.promptTokens + right.promptTokens,
            totalTokens: left.totalTokens + right.totalTokens,
          }
        }
        const retryable = error?.retryable === true ||
          (error?.name === 'TimeoutError') ||
          (error?.name === 'AbortError') ||
          (error?.name === 'TypeError' && /fetch failed/i.test(String(error?.message ?? ''))) ||
          error?.cause !== undefined ||
          error?.code === 'ECONNRESET' ||
          error?.cause?.code === 'ECONNRESET'
        if (!retryable || attempt >= maxRetries) throw error
        const delay = error.retryAfterMs ?? Math.min(30000, 500 * 2 ** attempt)
        if (error?.status === 429) {
          pauseAll(delay)
          if (delay > 0) await waitForPause(signal)
          else await sleepImpl(0)
        } else {
          await sleepImpl(delay)
        }
        attempt += 1
      }
    }
  }

  function makeBatches(texts) {
    const batches = []
    let current = []
    let currentTokens = 0
    for (const text of texts) {
      if (typeof text !== 'string' || text.trim() === '') {
        throw new Error('embedding input must be a non-empty string')
      }
      const tokens = estimateTokens(text)
      if (tokens > MAX_INPUT_TOKENS) {
        throw new Error(`embedding input exceeds the ${MAX_INPUT_TOKENS}-token limit (estimated ${tokens})`)
      }
      if (current.length > 0 && (
        current.length >= batchSize || currentTokens + tokens > maxTokensPerRequest
      )) {
        batches.push(current)
        current = []
        currentTokens = 0
      }
      current.push(text)
      currentTokens += tokens
    }
    if (current.length > 0) batches.push(current)
    return batches
  }

  /**
   * Embed an array of non-empty strings, preserving input order. Batches are
   * sent through a fixed-size worker pool; one 429 pauses the whole pool.
   * @param {string[]} texts
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<{ vectors: number[][], promptTokens: number, totalTokens: number, requests: number }>}
   */
  async function embedTexts(texts, options = {}) {
    if (!Array.isArray(texts)) throw new TypeError('embedTexts: expected an array of strings')
    if (texts.length === 0) return { vectors: [], promptTokens: 0, totalTokens: 0, requests: 0 }
    const signal = options?.signal
    if (signal?.aborted) throw abortError(signal)
    const batches = makeBatches(texts)

    const results = new Array(batches.length)
    const failure = new AbortController()
    const combined = signal !== undefined && signal !== null
      ? AbortSignal.any([signal, failure.signal])
      : failure.signal
    let nextIndex = 0
    let firstError = null

    async function worker() {
      for (;;) {
        if (combined.aborted) throw abortError(combined)
        const index = nextIndex
        nextIndex += 1
        if (index >= batches.length) return
        try {
          results[index] = await embedBatchWithRetry(batches[index], combined)
        } catch (error) {
          if (firstError === null && !signal?.aborted) firstError = error
          if (!failure.signal.aborted) failure.abort()
          throw error
        }
      }
    }

    const workerCount = Math.min(concurrency, batches.length)
    await Promise.allSettled(Array.from({ length: workerCount }, () => worker()))
    if (signal?.aborted) throw abortError(signal)
    if (firstError !== null) throw firstError

    const vectors = []
    let promptTokens = 0
    let totalTokens = 0
    for (const result of results) {
      vectors.push(...result.vectors)
      promptTokens += result.promptTokens
      totalTokens += result.totalTokens
    }
    const usage = { promptTokens, totalTokens, requests: batches.length }
    if (onUsage !== null) onUsage(usage)
    return { vectors, ...usage }
  }

  async function embedQuery(text) {
    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error('embedQuery: query must be a non-empty string')
    }
    const input = queryInstruction === ''
      ? text
      : `Instruct: ${queryInstruction}\nQuery: ${text}`
    const result = await embedTexts([input])
    return result.vectors[0]
  }

  return {
    config: {
      baseUrl,
      model,
      dimensions,
      batchSize,
      maxTokensPerRequest,
      maxRetries,
      concurrency,
      timeoutMs,
      queryInstruction,
    },
    embedTexts,
    embedQuery,
    apiKeyConfigured: apiKey !== '',
  }
}
