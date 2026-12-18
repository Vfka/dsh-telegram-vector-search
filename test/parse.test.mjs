import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  contentHash, isFullExport, listChatSources, normalizeMessage, normalizeMessages, normalizeText, peek,
  selectChatSource,
} from '../dsh-telegram-vector-search/lib/parse.js'

const topicExport = JSON.parse(readFileSync(new URL('../fixtures/result-topic.json', import.meta.url)))
const fullExport = JSON.parse(readFileSync(new URL('../fixtures/full-export.json', import.meta.url)))

test('peek summarizes a single-topic export', () => {
  const rows = peek(topicExport)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].key, 'single')
  assert.equal(rows[0].tgId, 9900000001)
  assert.equal(rows[0].name, 'Тестовый топик')
  assert.equal(rows[0].topicId, 1000)
  assert.equal(rows[0].msgCount, 100)
  assert.equal(rows[0].minDate, Math.floor(Date.parse('2025-01-01T10:00:00Z') / 1000))
  assert.ok(rows[0].maxDate > rows[0].minDate)
})

test('peek lists chats.list and left_chats.list from a full export', () => {
  assert.equal(isFullExport(topicExport), false)
  assert.equal(isFullExport(fullExport), true)
  const rows = peek(fullExport)
  assert.deepEqual(rows.map((row) => row.key), ['chats:0', 'chats:1', 'left_chats:0'])
  assert.equal(rows[0].name, 'Первый чат')
  assert.equal(rows[1].name, 'Второй чат')
  assert.equal(rows[1].topicId, null)
  assert.equal(rows[1].msgCount, 6)
  assert.equal(rows[2].name, 'Покинутый чат')
})

test('selectChatSource resolves by key and defaults to a single source', () => {
  assert.equal(selectChatSource(topicExport).key, 'single')
  assert.equal(selectChatSource(fullExport, 'chats:1').name, 'Второй чат')
  assert.throws(() => selectChatSource(fullExport, 'nope'), /Unknown chat key/)
})

test('topic membership is separated from real replies', () => {
  const normalized = normalizeMessages(topicExport.messages)
  assert.equal(normalized.singleTopicId, 1000)
  assert.deepEqual(normalized.topicRoots, [1000])
  assert.equal(normalized.messages.length, 100)
  const byId = new Map(normalized.messages.map((message) => [message.tgId, message]))

  assert.equal(byId.get(1000).type, 'service')
  assert.equal(byId.get(1000).topicId, 1000)
  assert.equal(byId.get(1000).replyToMsgId, null)
  assert.equal(byId.get(1000).author, 'Администратор')
  assert.equal(byId.get(1000).authorId, 'user1')

  assert.equal(byId.get(1001).topicId, 1000)
  assert.equal(byId.get(1001).replyToMsgId, null, 'reply to topic root is topic membership')
  assert.equal(byId.get(1002).topicId, 1000)
  assert.equal(byId.get(1002).replyToMsgId, 1001, 'real reply is preserved')
  assert.equal(byId.get(1018).replyToMsgId, 1006)
  assert.equal(byId.get(1019).replyToMsgId, 1018)
})

test('media, text and author normalization covers sample attributes', () => {
  const normalized = normalizeMessages(topicExport.messages)
  const byId = new Map(normalized.messages.map((message) => [message.tgId, message]))

  assert.equal(byId.get(1001).hasMedia, false)
  assert.equal(byId.get(1001).mediaType, null)
  assert.equal(byId.get(1003).hasMedia, true)
  assert.equal(byId.get(1003).mediaType, 'photo')
  assert.equal(byId.get(1004).mediaType, 'voice_message')
  assert.equal(byId.get(1005).mediaType, 'sticker')
  assert.equal(byId.get(1008).mediaType, 'poll')
  assert.equal(byId.get(1009).mediaType, 'location')
  assert.equal(byId.get(1010).mediaType, 'contact')

  assert.equal(
    byId.get(1002).text,
    'Это важный ответ с ссылкой, спойлером: секрет, упоминанием @test и кодом npm test.',
  )
  assert.equal(byId.get(1015).text, 'Текст только в text_entities.')
  assert.equal(byId.get(1020).text, 'Массив строк: проверка склейки без сущностей.')
  assert.ok(byId.get(1016).text.length > 3000)
  assert.equal(byId.get(1017).text, '')

  assert.equal(normalizeText({ text: '', text_entities: [{ type: 'plain', text: 'abc' }] }), 'abc')
  assert.equal(normalizeText({ text: ['a', { type: 'bold', text: 'b' }] }), 'ab')
  assert.equal(normalizeText({ text: [], text_entities: [{ type: 'plain', text: 'fallback' }] }), 'fallback')
})

test('contentHash changes with editable content but is stable otherwise', () => {
  const raw = topicExport.messages.find((message) => message.id === 1006)
  const first = normalizeMessage(raw, { topicId: 1000 })
  const second = normalizeMessage({ ...raw }, { topicId: 1000 })
  assert.equal(first.contentHash, second.contentHash)
  assert.equal(first.contentHash.length, 64)

  const editedText = normalizeMessage({ ...raw, text: `${raw.text}!` }, { topicId: 1000 })
  assert.notEqual(first.contentHash, editedText.contentHash)
  const editedTime = normalizeMessage({ ...raw, edited_unixtime: '9999999999' }, { topicId: 1000 })
  assert.notEqual(first.contentHash, editedTime.contentHash)
  assert.equal(contentHash(raw), first.contentHash)
})

test('a full export chat with multiple topics resolves each message topic', () => {
  const chatB = selectChatSource(fullExport, 'chats:1')
  const normalized = normalizeMessages(chatB.messages)
  assert.equal(normalized.singleTopicId, null)
  assert.deepEqual(normalized.topicRoots.sort((a, b) => a - b), [5000, 6000])
  const byId = new Map(normalized.messages.map((message) => [message.tgId, message]))
  assert.equal(byId.get(5000).topicId, 5000)
  assert.equal(byId.get(5001).topicId, 5000)
  assert.equal(byId.get(5002).topicId, 5000)
  assert.equal(byId.get(5002).replyToMsgId, 5001)
  assert.equal(byId.get(6000).topicId, 6000)
  assert.equal(byId.get(6001).topicId, 6000)
  assert.equal(byId.get(6002).topicId, 6000)
  assert.equal(byId.get(6002).replyToMsgId, 6001)
})

test('a non-forum chat keeps replies and has no topic id', () => {
  const chatA = selectChatSource(fullExport, 'chats:0')
  const normalized = normalizeMessages(chatA.messages)
  assert.equal(normalized.singleTopicId, null)
  const byId = new Map(normalized.messages.map((message) => [message.tgId, message]))
  assert.equal(byId.get(2001).topicId, null)
  assert.equal(byId.get(2002).topicId, null)
  assert.equal(byId.get(2002).replyToMsgId, 2001)
  assert.equal(byId.get(2003).replyToMsgId, null)
})

test('listChatSources keeps message references for non-summary callers', () => {
  const sources = listChatSources(fullExport)
  assert.equal(sources.length, 3)
  assert.equal(sources[1].messages.length, 6)
  assert.equal(sources[1].section, 'chats')
  assert.equal(sources[1].index, 1)
})
