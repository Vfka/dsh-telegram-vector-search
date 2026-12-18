import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CHUNKER_VERSION,
  EMBED_CONTEXT_VERSION,
  buildEmbedText,
  chunkerVersion,
  normalizeContext,
} from '../dsh-telegram-vector-search/lib/chunk.js'

test('chunkerVersion includes chunker and context version', () => {
  assert.equal(chunkerVersion({ context: 'none' }), `${CHUNKER_VERSION}+${EMBED_CONTEXT_VERSION}:none`)
  assert.notEqual(chunkerVersion({ context: 'none' }), chunkerVersion({ context: 'chat' }))
  assert.equal(normalizeContext(undefined), 'none')
  assert.throws(() => normalizeContext('unknown'), /unsupported/)
})

test('buildEmbedText adds context prefix only when configured', () => {
  assert.equal(buildEmbedText('текст', { context: 'none' }), 'текст')
  assert.equal(
    buildEmbedText('текст', { context: 'chat', chatTitle: 'Чат Шерегеша' }),
    'Чат: Чат Шерегеша\nтекст',
  )
  const topic = buildEmbedText('текст', {
    context: 'topic-author',
    chatTitle: 'Вопросы',
    author: 'Анна',
  })
  assert.match(topic, /Чат: Вопросы/)
  assert.match(topic, /Автор: Анна/)
  const prev = buildEmbedText('текст', {
    context: 'chat-prev',
    chatTitle: 'Чат',
    previousText: 'предыдущее сообщение',
  })
  assert.match(prev, /Предыдущее сообщение: предыдущее сообщение/)
})
