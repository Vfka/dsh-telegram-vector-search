# Telegram: атрибуты сообщений и наша схема БД

Справочник по фактической структуре экспорта Telegram Desktop и по схеме хранения
плагина «Telegram Vector Search». Основано на двух реальных выгрузках в `samples/`
(форум `public_supergroup`, `id = 1353979417`, экспорты отдельных топиков) и
официальной схеме `core.telegram.org/import-export`.

## 1. Корень экспорта

Наши примеры — **single-chat export**: один чат/топик, сообщения лежат в корне.

| Поле | Тип | Значение |
|---|---|---|
| `name` | string | название чата/топика |
| `type` | string | `public_supergroup`, `private_supergroup`, `personal_chat`, … |
| `id` | number | id чата (для супергруппы — положительное число) |
| `messages` | array | массив сообщений |

Полный экспорт аккаунта (не в примерах) имеет корень
`{ about, personal_information, chats: { list: [...] }, left_chats: { list: [...] } }`;
элемент `chats.list` — такой же объект чата с `name`/`type`/`id`/`messages`.

Важно: в наших примерах `id` у двух файлов **одинаковый** (`1353979417`), а названия
разные — это разные топики одного форума. В БД `chats.tg_id` поэтому не уникален;
уникален `mnemonic`.

## 2. Сообщение: общий вид

Всего в примерах встретилось **45** различных атрибутов. Ни один атрибут не является
обязательным, кроме `id`, `type`, `date`, `date_unixtime`; набор зависит от типа
сообщения (обычное/сервисное) и вложений.

```json
{
  "id": 4148,
  "type": "message",                 // или "service"
  "date": "2022-11-14T14:08:37",     // локальное время
  "date_unixtime": "1668422409",     // строкой!
  "from": "Александр Баканов",
  "from_id": "user614882363",        // user… / channel…
  "reply_to_message_id": 3780,       // корень топика или реальный ответ
  "edited": "2023-01-09T20:16:50",   // необязательно
  "edited_unixtime": "1673284610",
  "text": "Тут есть кто?",           // строка или массив строк/сущностей
  "text_entities": [ { "type": "plain", "text": "Тут есть кто?" } ],
  "reactions": [ /* … */ ],
  "forwarded_from": "…", "forwarded_from_id": "user…",
  "photo": "(File not included…) ", "file": "…", "media_type": "video_file"
}
```

### 2.1. Группы атрибутов

Частота — число сообщений с атрибутом в большом примере (`373 907` сообщений).

**Идентификация и время**

| Атрибут | Тип | Частота | Смысл |
|---|---|---|---|
| `id` | number | 373907 | id сообщения в чате |
| `type` | string | 373907 | `message` или `service` |
| `date` | string | 373907 | локальная дата/время (ISO-подобно) |
| `date_unixtime` | string | 373907 | Unix-время строкой |
| `edited` | string | 126203 | время правки (локальное) |
| `edited_unixtime` | string | 126203 | время правки (Unix) |

**Автор и пересылка**

| Атрибут | Тип | Частота | Смысл |
|---|---|---|---|
| `from` | string | 373752 | имя отправителя |
| `from_id` | string | 373752 | `user…` или `channel…` |
| `actor` / `actor_id` | string | 155 | автор сервисного сообщения |
| `author` | string | 12 | запасное поле имени (например, «Администратор») |
| `forwarded_from` / `_id` | string | 2184 / 2123 | оригинальный автор пересылки |
| `via_bot` | string | 7 | бот, через которого отправлено |

**Ответы и топики**

| Атрибут | Тип | Частота | Смысл |
|---|---|---|---|
| `reply_to_message_id` | number | 373752 | id сообщения-цели; в экспорте топика для всех сообщений равен корню топика, если это не ответ |
| `reply_to_peer_id` | string | 190 | канал/чат, на сообщение которого ответ |
| `message_id` | number | 137 | id закреплённого сообщения (в service `action=pin_message`) |
| `title` | string | 70 | название топика (в `topic_created` / `topic_edit`) |

Корень топика — сервисное сообщение с `action: "topic_created"`; в примерах его `id`
= `3780` и `387014`. Парсер будет писать его в `messages.topic_id` и обнулять
`reply_to_msg_id`, если он равен корню топика.

**Текст**

| Атрибут | Тип | Частота | Смысл |
|---|---|---|---|
| `text` | string \| array | 373897 | строка или массив строк/сущностей |
| `text_entities` | array | 373897 | те же сущности отдельным массивом |
| `rich_message` | object | 10 | структурированный rich-текст |

Типы сущностей `text_entities` в примере: `plain`, `custom_emoji`, `text_link`
(с `href`), `mention_name`, `code`, `mention`, `bold`, `link`, `phone`, `hashtag`,
`spoiler`, `strikethrough`, `italic`, `blockquote`, `underline`, `bot_command`,
`email`, `bank_card`. У `custom_emoji` есть `document_id`; у `text_link` — `href`.

**Медиа**

| Атрибут | Тип | Частота | Смысл |
|---|---|---|---|
| `photo` / `photo_file_size` | string/number | 16825 | файл фото (или заглушка «File not included…») и размер |
| `file` / `file_size` | string/number | 11373 | файл вложения и размер |
| `mime_type` | string | 11373 | MIME-тип |
| `media_type` | string | 11277 | `video_file`, `sticker`, `animation`, `video_message`, `audio_file`, `voice_message` |
| `thumbnail` / `thumbnail_file_size` | string/number | 9870 | превью и размер |
| `file_name` | string | 8325 | имя файла |
| `width` / `height` | number | 27994 | размеры медиа |
| `duration_seconds` | number | 8831 | длительность аудио/видео |
| `sticker_emoji` | string | 2724 | эмодзи стикера |
| `media_spoiler` | boolean | 30 | медиа под спойлером |
| `performer` | string | 67 | исполнитель аудио |

**Реакции и прочие вложения**

| Атрибут | Тип | Частота | Смысл |
|---|---|---|---|
| `reactions` | array | 110890 | реакции: `{type, count, emoji \| document_id, recent[]}` |
| `poll` | object | 43 | `{question, closed, total_voters, answers[{text, voters, chosen}]}` |
| `location_information` | object | 16 | `{latitude, longitude}` |
| `contact_information` | object | 209 | `{first_name, last_name, phone_number}` |
| `contact_vcard` / `_file_size` | string/number | 72 | vCard-файл (или заглушка) |
| `inline_bot_buttons` | array | 1 | массив рядов кнопок `{type, text, data}` |
| `new_icon_emoji_id` | number | 3 | id эмодзи новой иконки топика |

**Сервисные сообщения**

У `type: "service"` текста обычно нет (`text: ""`), но есть `actor`/`actor_id`,
`action` и иногда `title`/`message_id`. В примере `action`: `pin_message` (137),
`topic_created` (1), `topic_edit` (3), `poll_append_answer` (14). Такие сообщения
храним, но не чанкуем и не эмбеддим.

## 3. Ссылки на сообщения

После разбора топика:

- для сообщения в топике: `https://t.me/c/<chat.tg_id>/<topic_id>/<tg_id>`;
- для чата без топика: `https://t.me/c/<chat.tg_id>/<tg_id>`;
- при известном `username` чата возможна форма `https://t.me/<username>/...`.

Примеры проверены: `t.me/c/1353979417/3780/4148`, `t.me/c/1353979417/387014/440554`.
`t.me/c/...` открывается у участника чата (страница предлагает **Open Message**).

## 4. Наша БД

Хранилище гибридное: **SQLite** — система записи и поиска по ключевым словам,
**LanceDB** — векторный индекс. Полный исходный JSON сообщения сохраняется в
`messages.raw`; в колонки выносятся только поля, нужные для поиска, фильтров, окон,
цепочек ответов, ссылок и статистики.

### 4.1. SQLite: сообщения и чаты

```sql
PRAGMA journal_mode=WAL;

CREATE TABLE chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mnemonic TEXT NOT NULL UNIQUE,      -- slug названия; по нему ищет агент
  tg_id INTEGER, title TEXT NOT NULL, type TEXT,
  topic_id INTEGER,                   -- корень топика для single-topic экспорта
  dim INTEGER NOT NULL DEFAULT 0, embedding_model TEXT,
  message_count INTEGER DEFAULT 0,
  first_date INTEGER, last_date INTEGER,
  imported_at INTEGER, updated_at INTEGER,
  source_path TEXT, meta TEXT
);

-- Один источник = чат + топик; tg_id сам по себе не уникален.
CREATE UNIQUE INDEX idx_chats_source ON chats(tg_id, COALESCE(topic_id, 0)) WHERE tg_id IS NOT NULL;

CREATE TABLE messages (
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  tg_id INTEGER NOT NULL,             -- исходный id сообщения
  type TEXT NOT NULL DEFAULT 'message', -- message | service
  date INTEGER NOT NULL,              -- из date_unixtime
  author TEXT, author_id TEXT,        -- from/actor/author и from_id/actor_id
  text TEXT,                          -- нормализованный текст
  text_lc TEXT,                       -- text.toLowerCase() (JS) для exact-подстроки
  has_media INTEGER NOT NULL DEFAULT 0,
  media_type TEXT,
  reply_to_msg_id INTEGER,            -- реальный ответ; NULL для привязки к топику
  topic_id INTEGER,                   -- корень топика (id topic_created)
  content_hash TEXT,                  -- SHA-256 для детекта правок
  raw TEXT,                           -- полный исходный JSON
  chunk_count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (chat_id, tg_id)
);

CREATE INDEX idx_msg_date   ON messages(chat_id, date);
CREATE INDEX idx_msg_author ON messages(chat_id, author);
CREATE INDEX idx_msg_media  ON messages(chat_id, has_media);
CREATE INDEX idx_msg_reply  ON messages(chat_id, reply_to_msg_id);
CREATE INDEX idx_msg_topic  ON messages(chat_id, topic_id);

CREATE VIRTUAL TABLE messages_fts USING fts5(
  chat_id UNINDEXED, tg_id UNINDEXED, text, tokenize='unicode61'
);

CREATE TABLE import_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
  started_at INTEGER NOT NULL, finished_at INTEGER,
  status TEXT NOT NULL,               -- running | done | failed | cancelled
  phase TEXT,
  added INTEGER DEFAULT 0, updated INTEGER DEFAULT 0,
  skipped INTEGER DEFAULT 0, embedded INTEGER DEFAULT 0,
  error TEXT, summary TEXT
);

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); -- schema_version = 1 (v2 — Sprint 3)
```

> **Плановые поля Sprint 3 (миграция schema v2, см. SPRINT3.md):**
> `chats.chunker_version`, `import_runs.tokens`, `import_runs.cost_usd`,
> `messages.text_lc` (+бэкфилл), `meta.chunker_version`, `meta.embed_context_version`.
> В коде после Sprint 2 — schema v1; поля добавляются миграцией в Sprint 3.

### 4.2. Соответствие JSON → SQLite

| Атрибуты JSON | Колонка |
|---|---|
| `id` | `messages.tg_id` |
| `type` | `messages.type` |
| `date_unixtime` | `messages.date` |
| `from`, `actor`, `author` | `messages.author` (по приоритету) |
| `from_id`, `actor_id` | `messages.author_id` |
| `text` + `text_entities` | `messages.text` (нормализованная склейка) |
| `photo`, `file`, `media_type`, `thumbnail`, … | `messages.has_media`, `messages.media_type` |
| `reply_to_message_id` | `messages.reply_to_msg_id` (кроме корня топика) |
| `topic_created.id` / корень single-topic экспорта | `messages.topic_id`, `chats.topic_id` |
| `edited_unixtime`, `text`, `media_type`, `photo`, `file`, `poll` | участвуют в `content_hash` |
| все остальные атрибуты (`reactions`, `poll`, `forwarded_from`, `reply_to_peer_id`, `message_id`, …) | `messages.raw` (полный JSON) |

Для поиска и ссылок дополнительно нужны `chats.tg_id` и `messages.topic_id`.

### 4.3. LanceDB (векторный индекс)

Отдельная таблица на чат — `chunks_<chatId>`:
`{ tg_id, chunk_index, start_char, end_char, embed_text_hash, date, has_media,
topic_id, author, author_id, vector: [dim] }`.
Текст чанка в LanceDB **не хранится** — он восстанавливается из
`messages.text.slice(start_char, end_char)`; `embed_text_hash` — SHA-256 от текста,
который ушёл в модель (с контекстным префиксом, если он включён). Векторы хранятся
**только** в LanceDB; SQLite их не дублирует. Чанки детерминированно выводятся из
`messages.text`.

Индекс IVF_PQ/cosine строится **адаптивно**: только при числе чанков чата
≥ `lance.indexMinRows` (старт 100 000) или явном включении; ниже порога — точный скан.
После записи вызывается `table.optimize()`; `fastSearch()` не используется.

Поиск: `nearestTo` с oversample ~200 кандидатов + `refineFactor` (LanceDB пересчитывает
`_distance` по полным векторам), поле `vector` не выбирается → агрегация чанков до
сообщений → контекст из SQLite.

Поиск — четыре слоя: semantic (LanceDB), keyword (FTS5 BM25), exact (FTS5 phrase +
`instr` по `text_lc`), structured-фильтры (префильтр `where()` в LanceDB по скалярным
колонкам-дублям). Режим `hybrid` по умолчанию объединяет списки по рангам (RRF).

Пересборка: если таблица LanceDB цела — пересоздание индекса по её векторам без API;
если таблица потеряна — переэмбеддинг текстов из SQLite (вызовы API). Поиск в обход
LanceDB не выполняется.
