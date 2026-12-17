import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createEmbeddingClient, estimateTokens } from '../dsh-telegram-archive/lib/embed.js'

async function withServer(handler, run) {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requests.push({ headers: req.headers, body })
    try {
      const response = await handler(body, requests)
      res.writeHead(response.status ?? 200, {
        'content-type': 'application/json',
        ...(response.headers ?? {}),
      })
      res.end(JSON.stringify(response.body ?? {}))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(error) }))
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await run({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      requests,
    })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

function embeddings(body, dims = 4) {
  const inputs = Array.isArray(body.input) ? body.input : [body.input]
  return {
    status: 200,
    body: {
      object: 'list',
      model: body.model,
      data: inputs.map((text, index) => ({
        object: 'embedding',
        index,
        embedding: Array.from({ length: dims }, (_, offset) => (text.length + index + offset) / 10),
      })),
      usage: { prompt_tokens: inputs.length * 3, total_tokens: inputs.length * 3 },
    },
  }
}

test('embedding client batches by count and token budget', async () => {
  await withServer((body) => embeddings(body), async ({ baseUrl, requests }) => {
    const client = createEmbeddingClient({
      baseUrl,
      apiKey: 'test-key',
      model: 'test/model',
      dimensions: 4,
      batchSize: 2,
      maxTokensPerRequest: 10,
    })
    const texts = ['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee']
    const result = await client.embedTexts(texts)
    assert.equal(result.vectors.length, 5)
    assert.equal(result.requests, 3)
    assert.equal(requests.length, 3)
    for (const request of requests) {
      assert.ok(request.body.input.length <= 2)
      const tokens = request.body.input.reduce((sum, text) => sum + estimateTokens(text), 0)
      assert.ok(tokens <= 10)
      assert.equal(request.headers.authorization, 'Bearer test-key')
      assert.equal(request.body.model, 'test/model')
      assert.equal(request.body.dimensions, 4)
    }
  })
})

test('embedding client respects response index order and usage', async () => {
  await withServer((body) => {
    const inputs = Array.isArray(body.input) ? body.input : [body.input]
    return {
      status: 200,
      body: {
        data: inputs.map((text, index) => ({
          index,
          embedding: [index, index + 1, index + 2, index + 3],
        })).reverse(),
        usage: { prompt_tokens: 11, total_tokens: 12 },
      },
    }
  }, async ({ baseUrl }) => {
    const client = createEmbeddingClient({
      baseUrl,
      apiKey: 'k',
      model: 'm',
      dimensions: 4,
    })
    const result = await client.embedTexts(['first', 'second', 'third'])
    assert.deepEqual(result.vectors[0], [0, 1, 2, 3])
    assert.deepEqual(result.vectors[1], [1, 2, 3, 4])
    assert.deepEqual(result.vectors[2], [2, 3, 4, 5])
    assert.equal(result.promptTokens, 11)
    assert.equal(result.totalTokens, 12)
  })
})

test('embedding client applies queryInstruction only to embedQuery', async () => {
  await withServer((body) => embeddings(body), async ({ baseUrl, requests }) => {
    const client = createEmbeddingClient({
      baseUrl,
      apiKey: 'k',
      model: 'qwen/qwen3-embedding-8b',
      dimensions: 4,
      queryInstruction: 'Given a web search query, retrieve relevant passages that answer the query',
    })
    await client.embedQuery('какой сектор выбрать')
    await client.embedTexts(['документ для индексации'])
    assert.equal(
      requests[0].body.input[0],
      'Instruct: Given a web search query, retrieve relevant passages that answer the query\n' +
        'Query: какой сектор выбрать',
    )
    assert.equal(requests[1].body.input[0], 'документ для индексации')
  })
})

test('embedding client retries 429 with Retry-After and 5xx', async () => {
  let calls = 0
  await withServer((body) => {
    calls += 1
    if (calls === 1) return { status: 429, headers: { 'retry-after': '0' }, body: { error: 'slow down' } }
    if (calls === 2) return { status: 503, body: { error: 'unavailable' } }
    return embeddings(body)
  }, async ({ baseUrl }) => {
    const delays = []
    const client = createEmbeddingClient({
      baseUrl,
      apiKey: 'k',
      model: 'm',
      dimensions: 4,
      maxRetries: 3,
      sleepImpl: async (ms) => { delays.push(ms) },
    })
    const result = await client.embedTexts(['hello'])
    assert.equal(result.vectors.length, 1)
    assert.equal(calls, 3)
    assert.equal(delays[0], 0)
    assert.ok(delays.length === 2)
  })
})

test('embedding client splits a batch on token-limit errors', async () => {
  let first = true
  await withServer((body) => {
    if (first && body.input.length > 1) {
      first = false
      return { status: 400, body: { error: 'maximum context length exceeded' } }
    }
    return embeddings(body)
  }, async ({ baseUrl, requests }) => {
    const client = createEmbeddingClient({
      baseUrl,
      apiKey: 'k',
      model: 'm',
      dimensions: 4,
      batchSize: 4,
    })
    const result = await client.embedTexts(['one', 'two', 'three'])
    assert.equal(result.vectors.length, 3)
    assert.ok(requests.length >= 3)
  })
})

test('embedding client rejects empty input and malformed response', async () => {
  await withServer((body) => {
    if (body.input.length === 2) {
      return { status: 200, body: { data: [] } }
    }
    return {
      status: 200,
      body: { data: [{ index: 0, embedding: [1, 2] }] },
    }
  }, async ({ baseUrl }) => {
    const client = createEmbeddingClient({
      baseUrl,
      apiKey: 'k',
      model: 'm',
      dimensions: 4,
    })
    await assert.rejects(() => client.embedTexts(['']), /non-empty/)
    await assert.rejects(() => client.embedTexts(['a', 'b']), /count mismatch/)
    await assert.rejects(() => client.embedTexts(['a']), /dimension mismatch/)
  })
})
