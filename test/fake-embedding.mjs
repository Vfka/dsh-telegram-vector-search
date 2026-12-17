/**
 * Deterministic local embedding used by unit tests and verification scripts.
 * It is a hashed bag-of-words vector: useful for exercising the pipeline and
 * exact/lexical ranking, not a replacement for a real semantic model.
 */
import { createHash } from 'node:crypto'

function tokens(text) {
  return (String(text).match(/[\p{L}\p{N}_]+/gu) ?? []).map((token) => token.toLowerCase())
}

export function fakeVector(text, dimensions = 16) {
  const vector = new Array(dimensions).fill(0)
  for (const token of tokens(text)) {
    const digest = createHash('sha256').update(token).digest()
    const bucket = digest.readUInt32BE(0) % dimensions
    const sign = (digest.readUInt32BE(4) & 1) === 0 ? 1 : -1
    vector[bucket] += sign
  }
  let norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
  if (norm === 0) return vector
  return vector.map((value) => value / norm)
}

export function createFakeEmbeddingClient(options = {}) {
  const dimensions = options.dimensions ?? 16
  const model = options.model ?? 'fake/embed-v1'
  const vectors = new Map()
  const calls = []
  const client = {
    config: { model, dimensions, batchSize: options.batchSize ?? 64 },
    calls,
    async embedTexts(texts) {
      if (!Array.isArray(texts)) throw new TypeError('embedTexts expects an array')
      const out = []
      let totalTokens = 0
      for (const text of texts) {
        if (typeof text !== 'string' || text.trim() === '') {
          throw new Error('embedding input must be a non-empty string')
        }
        const cacheKey = `${model}:${dimensions}:${text}`
        let vector = vectors.get(cacheKey)
        if (vector === undefined) {
          vector = fakeVector(text, dimensions)
          vectors.set(cacheKey, vector)
        }
        out.push(vector.slice())
        totalTokens += Math.ceil(text.length / 4)
      }
      calls.push({ count: texts.length, totalTokens })
      if (typeof options.onCall === 'function') options.onCall({ texts, count: texts.length })
      return { vectors: out, promptTokens: totalTokens, totalTokens, requests: 1 }
    },
    async embedQuery(text) {
      const result = await client.embedTexts([text])
      return result.vectors[0]
    },
  }
  return client
}
