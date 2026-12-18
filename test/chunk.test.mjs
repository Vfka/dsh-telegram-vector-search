import test from 'node:test'
import assert from 'node:assert/strict'
import { chunkText } from '../dsh-telegram-vector-search/lib/chunk.js'

function assertValidChunks(text, chunks) {
  assert.ok(chunks.length > 0)
  chunks.forEach((chunk, index) => {
    assert.equal(chunk.chunkIndex, index)
    assert.equal(chunk.text, text.slice(chunk.startChar, chunk.endChar))
    assert.ok(chunk.endChar > chunk.startChar)
    assert.ok(chunk.endChar - chunk.startChar <= 600)
  })
  assert.equal(chunks[0].startChar, 0)
  assert.equal(chunks[chunks.length - 1].endChar, text.length)
  for (let i = 1; i < chunks.length; i += 1) {
    assert.ok(chunks[i].startChar <= chunks[i - 1].endChar, 'chunks must not have gaps')
  }
}

test('empty or whitespace-only text produces no chunks', () => {
  assert.deepEqual(chunkText(''), [])
  assert.deepEqual(chunkText('   \n\t'), [])
})

test('text up to maxChars stays a single chunk', () => {
  const text = 'Короткое сообщение.'
  const chunks = chunkText(text)
  assert.equal(chunks.length, 1)
  assert.deepEqual(chunks[0], { chunkIndex: 0, startChar: 0, endChar: text.length, text })

  const exact = 'a'.repeat(600)
  assert.equal(chunkText(exact).length, 1)
  const over = 'a'.repeat(601)
  const split = chunkText(over)
  assert.equal(split.length, 2)
  assertValidChunks(over, split)
})

test('long text splits at sentence boundaries with overlap and valid offsets', () => {
  const sentences = []
  for (let i = 1; i <= 40; i += 1) {
    sentences.push(`Предложение номер ${i} с довольно длинным текстом для проверки границ чанкинга. `)
  }
  const text = sentences.join('')
  const chunks = chunkText(text)
  assert.ok(chunks.length > 1)
  assertValidChunks(text, chunks)
  for (let i = 1; i < chunks.length; i += 1) {
    const previous = chunks[i - 1]
    const overlap = previous.endChar - chunks[i].startChar
    assert.ok(overlap > 0, 'default overlap must be positive')
    const ratio = overlap / (previous.endChar - previous.startChar)
    assert.ok(ratio > 0.1 && ratio < 0.2, `overlap ratio ${ratio}`)
  }
  for (const chunk of chunks.slice(0, -1)) {
    const length = chunk.endChar - chunk.startChar
    assert.ok(length >= 400 && length <= 600, `non-final chunk length ${length}`)
  }
})

test('text without punctuation or spaces is hard-split within the limit', () => {
  const text = 'abcdefghij'.repeat(100)
  const chunks = chunkText(text)
  assert.ok(chunks.length >= 2)
  assertValidChunks(text, chunks)
})

test('surrogate pairs are never split between chunks', () => {
  const text = '😀'.repeat(400)
  const chunks = chunkText(text)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) {
    const first = chunk.text.charCodeAt(0)
    const last = chunk.text.charCodeAt(chunk.text.length - 1)
    assert.ok(!(first >= 0xdc00 && first <= 0xdfff), 'chunk starts with a lone low surrogate')
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), 'chunk ends with a lone high surrogate')
  }
})

test('overlapRatio 0 disables overlap', () => {
  const text = 'a'.repeat(1200)
  const chunks = chunkText(text, { overlapRatio: 0 })
  assert.ok(chunks.length >= 2)
  for (let i = 1; i < chunks.length; i += 1) {
    assert.equal(chunks[i].startChar, chunks[i - 1].endChar)
  }
})

test('invalid chunk options are rejected', () => {
  assert.throws(() => chunkText('x'.repeat(700), { maxChars: 600, windowChars: 700 }), /windowChars/)
  assert.throws(() => chunkText('x'.repeat(700), { overlapRatio: 1 }), /overlapRatio/)
  assert.throws(() => chunkText('x'.repeat(700), { maxChars: 0 }), /maxChars/)
})
