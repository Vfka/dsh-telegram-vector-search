import test from 'node:test'
import assert from 'node:assert/strict'
import { chatLink, messageLink } from '../dsh-telegram-vector-search/lib/links.js'

test('forum-topic message link uses chat, topic and message ids', () => {
  assert.equal(
    messageLink({ tg_id: 1353979417 }, { tg_id: 4148, topic_id: 3780 }),
    'https://t.me/c/1353979417/3780/4148',
  )
  assert.equal(
    messageLink({ tgId: 1353979417 }, { tgId: 387015, topicId: 387014 }),
    'https://t.me/c/1353979417/387014/387015',
  )
})

test('message without a topic omits the topic segment', () => {
  assert.equal(
    messageLink({ tg_id: 1353979417 }, { tg_id: 4148, topic_id: null }),
    'https://t.me/c/1353979417/4148',
  )
  assert.equal(
    messageLink({ tg_id: 1353979417 }, { tg_id: 4148 }),
    'https://t.me/c/1353979417/4148',
  )
})

test('known username prefers the public t.me form', () => {
  assert.equal(
    messageLink({ tg_id: 1353979417, username: '@sheregesh_chat' }, { tg_id: 4148, topic_id: 3780 }),
    'https://t.me/sheregesh_chat/3780/4148',
  )
  assert.equal(
    messageLink({ tg_id: 1353979417, username: 'sheregesh_chat' }, { tg_id: 4148 }),
    'https://t.me/sheregesh_chat/4148',
  )
})

test('chat links and invalid ids are handled', () => {
  assert.equal(chatLink({ tg_id: 1353979417 }), 'https://t.me/c/1353979417')
  assert.equal(chatLink({ tg_id: 1353979417, username: 'test_chat' }), 'https://t.me/test_chat')
  assert.throws(() => messageLink({}, { tg_id: 1 }), /tg_id/)
  assert.throws(() => messageLink({ tg_id: 1 }, {}), /tg_id/)
})

test('sample examples match the checked Telegram URLs', () => {
  const chat = { tg_id: 1353979417 }
  assert.equal(messageLink(chat, { tg_id: 387015, topic_id: 387014 }), 'https://t.me/c/1353979417/387014/387015')
  assert.equal(messageLink(chat, { tg_id: 440554, topic_id: 387014 }), 'https://t.me/c/1353979417/387014/440554')
  assert.equal(messageLink(chat, { tg_id: 551514, topic_id: 3780 }), 'https://t.me/c/1353979417/3780/551514')
})
