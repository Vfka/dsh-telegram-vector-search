# План: плагин DSH «Telegram Vector Search» (SQLite + LanceDB) + локальный рендерер mermaid

> Версия плана от 2026-12-17, согласована в чате (план-режим). Этапы 1–6 выполнены
> (Sprint 1–5, 2026-12-18); текущий статус и приёмка — в SPRINT1.md — SPRINT5.md.
> Правки от 2026-12-18 (по итогам исследования LanceDB): адаптивный векторный индекс,
> `optimize()` вместо пересборки на Finalize, `refineFactor` вместо ручного re-rank,
> текст чанка без дублирования в LanceDB, контекстный префикс `embed_text`, golden-оценка
> качества. Подробности — `docs/lancedb-embedding-research.md`; задачи — SPRINT3.md.

## Часть 1. Плагин «Telegram Vector Search»

### Цель

DSH-плагин (bundle), который импортирует JSON-архивы чатов Telegram (экспорт Telegram Desktop),
раскладывает сообщения в локальную БД с индексами по дате / автору / наличию медиа /
reply-ссылкам, эмбеддирует каждое сообщение через OpenAI-совместимое API
(решение пользователя: только API) и даёт:

1. **UI в настройках DSH** (слот `settings.section`): импорт JSON, «мнемоника» из названия чата,
   список чатов с **датой последнего сообщения**, прогресс импорта.
2. **Инструменты агента**: `tg_archive_list_chats`, `tg_archive_search` (семантический + ключевой,
   контекст «10 до / 20 после», reply-цепочки) — агент ищет по мнемонике.
3. Устойчивое **обновление чата** (апсерт новых/изменённых сообщений).

Скилл агента (пункт 4 ТЗ: стратегия «20 релевантных + окно контекста + переход по ответам») —
вне этого плана; инструменты спроектированы так, чтобы скилл был тонкой обвязкой.

### Архитектура хранения — гибрид: SQLite (система записи) + LanceDB (векторный индекс)

- **SQLite** (`archive.sqlite`, по умолчанию `$DSH_PROFILE_DIR/data/telegram-chat-archive/`):
  `chats`, `messages` (индексы date/author/has_media/reply_to_msg_id/topic_id), FTS5 (`unicode61`),
  `import_runs`, `meta`. Векторы в SQLite **не хранятся**.
- **LanceDB** (`<dataDir>/lance/`, одна таблица на чат `chunks_<chatId>`:
  `{tg_id, chunk_index, start_char, end_char, embed_text_hash, date, has_media, topic_id,
  author, author_id, vector: [dim]}`). Текст чанка не хранится — он детерминированно
  восстанавливается из SQLite по `start_char`/`end_char`; скалярные колонки-дубли фильтров
  нужны для **prefilter** в LanceDB (`where()`), а не для поиска. Векторный индекс IVF_PQ/cosine
  строится **адаптивно**: только когда число чанков чата ≥ `lance.indexMinRows` (старт 100 000)
  или индекс включён явно; ниже порога поиск идёт точным сканом (100% recall). На пустой
  таблице индекс не создаётся; эффективный минимум — 256 строк (ниже IVF_PQ индексирует
  0 строк). RAM поиска ~100–300 МБ; векторы на диске (Lance-формат, mmap).
- **Роль хранилищ:** SQLite — источник истины по сообщениям (тексты, автор, даты, ответы,
  топики); чанки детерминированно выводятся из `messages.text`. LanceDB — производный
  векторный индекс: хранит ключи, offsets, хэш и векторы; других копий векторов нет, текст
  чанка в LanceDB не дублируется. Поиск в обход LanceDB **не выполняется**.
- **Поиск — четыре слоя:** `semantic` (LanceDB: `nearestTo` + `refineFactor`, `vector` не
  выбирается), `keyword` (SQLite FTS5 BM25), `exact` (FTS5 phrase + буквальная подстрока по
  `messages.text_lc` через `instr`), `structured` (фильтры автора/даты/медиа/топика — всегда
  префильтр). Режимы: `semantic|keyword|exact|hybrid`; `hybrid` — по умолчанию, слияние
  списков по рангам RRF (`Σ w/(k+rank)`, k=60), без сложения `_distance` и BM25.
  Semantic: oversample `max(topK×10, 200)` → агрегация чанков до сообщений (лучший чанк) →
  обогащение из SQLite (фрагмент по offsets, окна ±10/±20, reply-цепочки, ссылки).
  Ручной re-rank с возвратом `vector` — только отладочный режим. `fastSearch()` не
  используется: свежие строки до `optimize()` должны находиться. SQLite-BLOB не нужен.
- **Синхронизация:** сначала SQLite (сообщения), затем LanceDB (чанки и векторы). После
  импорта/переэмбеддинга/удаления — `table.optimize()` (compaction + cleanup + обновление
  существующих индексов). При старте и после каждого job — reconciliation: наличие таблицы,
  число строк, покрытие индексом (`numIndexedRows + numUnindexedRows` при наличии индекса),
  отсутствие дублей ключа; расхождение/порча → пересборка LanceDB. Если таблица цела —
  пересоздание индекса по её векторам (без API); если таблица потеряна — переэмбеддинг из
  `messages.text` (API). Удаление чата = SQLite CASCADE + drop таблицы Lance; переэмбеддинг
  пишет только в LanceDB. Массовые delete/upsert перепроверяют `listIndices()` (известная
  особенность mergeInsert, стирающего индексы на пустой таблице).

**Чанкинг:** текст ≤ `chunk.maxChars` (default 600) → 1 чанк = сообщение; длиннее — разбивка
по границам предложений на окна 400–600 символов, перекрытие ~15%. Ищем по чанкам, агрегируем
до сообщений, в выдаче — **совпавший фрагмент**. Накладные расходы на эмбеддинги +5–15%.
**Контекст эмбеддинга:** `embed_text` = текст чанка + опциональный префикс (`chunk.context`:
`none` по умолчанию, `chat`, `topic-author`, для коротких сообщений — предыдущее сообщение;
LLM-контекст — только после замера). `display_text` (показ и FTS5) — сам текст. Конфиг
префикса версионируется (`chunker_version`): его смена → перечанковка и переэмбеддинг.

### Отказоустойчивость LanceDB — жёсткая, без костылей

- **Сбой загрузки** (не загрузился нативный модуль, не открылось соединение): плагин остаётся
  активным, но в состоянии `lance: error`; в секции настроек — красный баннер с причиной
  (модуль, Node/архитектура, путь); `tg_archive_search` в режимах semantic/hybrid возвращает
  **явную ошибку** «векторный индекс недоступен: <причина>». Никакого тихого деградирования.
- **Исключение:** чисто keyword-режим (FTS5 в SQLite) — независимый индекс, работает и при ошибке Lance.
- **Сбой в операции** (импорт/переэмбеддинг): job падает с явной ошибкой на этапе записи в Lance;
  SQLite при этом консистентен, данные не теряются.
- **Сбой обслуживания** (`optimize`/построение индекса): данные не теряет; новые строки видны
  точным сканом; ошибка фиксируется в статусе/логе, повторяется при следующем импорте или
  «Пересобрать индекс».
- **Один писатель:** импорт, переэмбеддинг, удаление и rebuild сериализуются общей очередью;
  LanceDB embedded не рассчитан на параллельных писателей.
- **Ремонт:** кнопка «Пересобрать индекс» — привести LanceDB в соответствие с SQLite:
  пересоздать индекс по векторам целой таблицы (без API) либо переэмбеддить `messages.text`
  при потере таблицы (API); перезапуск DSH; доступна рядом с ошибкой.

### Качество поиска и оценка

Без измеримой выборки выбор чанкинга/префикса/модели/размера — гадание. В проект закладывается
**golden-выборка** (30–50 реальных запросов по `samples/` с ожидаемыми `tg_id`, включая
10–15 «трудных»: короткие сообщения, опечатки, смысл без общих слов) и скрипт оценки:

- метрики: recall@20, MRR@20, доля пустых/мусорных выдач, латентность p50/p95;
- эталон exact-поиска — `bypassVectorIndex()` (при наличии индекса) или поиск без индекса;
  ANN-индекс при включении должен давать recall@20 не ниже согласованного порога (старт 0.95);
- A/B-сравнение: `chunk.maxChars` 400/600/1000, `chunk.context` none/chat/topic-author,
  `embedding.dimensions` 1024/2048/4096 (Qwen3-8B), модель `Qwen3-8B` vs
  `Qwen3-4B`/BGE-M3/`text-embedding-3-large`;
- замеры на чатах 5K / 50K / 300K чанков с индексом и без, чтобы подтвердить `indexMinRows`;
- оценка качества гибрида: семантика отдельно, FTS5 отдельно, exact отдельно, RRF-гибрид;
  «сырые» `_distance` (1−cos) и BM25-скоры без нормализации/ранговых слияний не складывать;
  типы запросов в выборке: смысловые/перефразировки, точные слова/имена/числа/цитаты,
  короткие 1–2 слова, URL/ники/эмодзи.

Результаты фиксируются в `docs/` и критериях приёмки этапа 7.

### Схема БД (SQLite)

```sql
PRAGMA journal_mode=WAL;
CREATE TABLE chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mnemonic TEXT NOT NULL UNIQUE,      -- slug названия чата; по нему ищет агент
  tg_id INTEGER, title TEXT NOT NULL, type TEXT,
  topic_id INTEGER,                   -- корень топика для single-topic экспорта; NULL для чата целиком
  chunker_version TEXT,               -- версия чанкера + контекстного префикса
  dim INTEGER NOT NULL DEFAULT 0, embedding_model TEXT,
  message_count INTEGER DEFAULT 0,
  first_date INTEGER, last_date INTEGER,  -- last_date показывается в UI
  imported_at INTEGER, updated_at INTEGER, source_path TEXT, meta TEXT
);
CREATE TABLE messages (
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  tg_id INTEGER NOT NULL,
  type TEXT NOT NULL DEFAULT 'message', -- message | service
  date INTEGER NOT NULL,              -- date_unixtime
  author TEXT, author_id TEXT,        -- from/actor/author и from_id/actor_id
  text TEXT,                          -- нормализованный текст (FTS + показ)
  text_lc TEXT,                       -- text.toLowerCase() (JS, не SQL lower: кириллица) для exact-подстроки
  has_media INTEGER NOT NULL DEFAULT 0,
  media_type TEXT,
  reply_to_msg_id INTEGER,            -- фактический ответ; NULL, если это привязка к корню топика
  topic_id INTEGER,                   -- корень топика форума (id topic_created); NULL для не-форумных чатов
  content_hash TEXT,                  -- детект правок (edited)
  raw TEXT,                           -- полный исходный JSON (остальные атрибуты)
  chunk_count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (chat_id, tg_id)
);
CREATE INDEX idx_msg_date   ON messages(chat_id, date);
CREATE INDEX idx_msg_author ON messages(chat_id, author);
CREATE INDEX idx_msg_media  ON messages(chat_id, has_media);
CREATE INDEX idx_msg_reply  ON messages(chat_id, reply_to_msg_id);
CREATE INDEX idx_msg_topic  ON messages(chat_id, topic_id);
CREATE VIRTUAL TABLE messages_fts USING fts5(chat_id UNINDEXED, tg_id UNINDEXED, text, tokenize='unicode61');
CREATE TABLE import_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
  started_at INTEGER NOT NULL, finished_at INTEGER,
  status TEXT NOT NULL,               -- running|done|failed|cancelled
  phase TEXT,
  added INTEGER DEFAULT 0, updated INTEGER DEFAULT 0,
  skipped INTEGER DEFAULT 0, embedded INTEGER DEFAULT 0,
  tokens INTEGER DEFAULT 0, cost_usd REAL DEFAULT 0,
  error TEXT, summary TEXT
);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);  -- schema_version=2 (Sprint 3), chunker_version, embed_context_version
```

### Структура бандла (каталог `dsh-telegram-vector-search/` в воркспейсе)

```
dsh-telegram-vector-search/
  package.json          # name @vfka/dsh-telegram-vector-search; engines.dsh "^0.3.0-rc.1";
                        # dependencies: @lancedb/lancedb 0.42.1, @lancedb/lancedb-linux-x64-gnu 0.42.1,
                        #   apache-arrow 21.2.0 (подтверждённая peer-зависимость), @deepseek-ai/schemastery ~3.20.0;
                        # dsh.bundle.patch; dsh.client {platform:web, immediately:true, inject:[...]}
  cordis.patch.yml      # insert row: id telegram-chat-archive, name '@vfka/dsh-telegram-vector-search'
  index.js              # хост: apply(ctx, config) + Config-схема (Schemastery)
  lib/db.js             # открытие/миграция SQLite
  lib/parse.js          # разбор result.json → нормализованные сообщения
  lib/chunk.js          # чанкинг длинных текстов
  lib/import.js         # job-пайплайн: peek/импорт/апсерт/FTS/чанки/эмбеддинги
  lib/embed.js          # OpenAI-совместимый /embeddings: батчи, ретраи
  lib/lance.js          # LanceDB: загрузка модуля, таблицы, адаптивный IVF_PQ, optimize, nearestTo+refineFactor, rebuild, reconciliation, drop; статус/ошибки
  lib/search.js         # semantic (exact/ANN), RRF-гибрид с FTS5, агрегация, окна, reply-цепочки
  lib/routes.js         # HTTP-роуты (ctx.connection.fetch.register)
  lib/tools.js          # raw ToolDefinition: tg_archive_list_chats / _search / _context
  client.js             # UI: секция настроек (React, ctx.slots, ctx.locale)
  locale/en.json, locale/ru.json, icon.svg, docs/DETAIL.md
```

- Хост: `export function apply(ctx, config)` + `export const Config`; всё через `ctx.effect`;
  LanceDB-соединение открывается лениво, закрывается в disposer; ошибка загрузки фиксируется
  в статусе, не роняет плагин.
- Инструменты регистрируются готовыми `ToolDefinition` через `ctx.tools.register` без
  зависимости от `@deepseek-ai/dsh-tools`: `parameters`/`output.schema` — обычные JSON
  Schema, `output.render` возвращает текст; аргументы валидирует сервис.
- Клиент: `window.__ModuleLoader__.load(...)`, React из модульной таблицы браузера.
- Иконка — оригинальный SVG; `meta.title`/`meta.description` в `locale/en.json` + `ru.json`;
  `docs/DETAIL.md`.

### Импорт-пайплайн (хост, job-ориентированный)

**Нормализация** (по схеме core.telegram.org): `text` = склейка `text`/`text_entities`
(plain, text_link, link, mention; media-капшены в text); `has_media` = 1 при
`photo`/`file`/`media_type`/`thumbnail`/`contact_vcard`/`contact_information`/`location_information`/`poll`/`game_title`;
`author` = `from` → `actor` → `author`; `author_id` = `from_id`/`actor_id`;
`content_hash` = SHA-256 от `{text, media_type, edited_unixtime, photo, file, poll}`;
service и пустой текст — без чанков/эмбеддингов.
**Топики форума:** у single-topic экспорта все сообщения имеют `reply_to_message_id`
корня топика (service `topic_created`; в примерах — 3780 и 387014). Парсер определяет
`topic_id` по `topic_created` (или по названию/корню single-topic экспорта) и обнуляет
`reply_to_msg_id`, если он равен `topic_id`: это не ответ пользователю, а принадлежность
топику. Реальные ответы внутри топика сохраняют `reply_to_msg_id` как есть.

**Фазы job (прогресс + отмена):**

1. **peek** — POST файла без записи: формат (single-chat `messages` | full-export
   `chats.list`/`left_chats.list`) → список чатов `{tgId, name, type, msgCount, minDate, maxDate}`.
2. **import** — выбор чата + мнемоника (slug названия: транслитерация → lowercase → дефисы;
   конфликт → суффикс `-2`). Апсерт батчами по 5000: `ON CONFLICT(chat_id,tg_id) DO UPDATE`
   при изменении `content_hash`; синхронно FTS5; чанкинг; очередь на эмбеддинг.
   Изменённое сообщение перед записью новых чанков удаляется из LanceDB по `tg_id`
   (старые `chunk_index` не должны остаться «сиротами»).
3. **Эмбеддинги** — token-aware батчами (дефолт 64 входа, лимиты провайдера: ≤2048 входов и
   ≤300 000 токенов на запрос, ≤8192 токена на вход; пустой текст не отправляется), только
   для чанков нового/изменённого `content_hash`; `dimensions` из конфига; порядок ответа
   проверяется по `data[i].index`; 3 ретрая с backoff; сбой не валит импорт. Готовые векторы
   сразу пишутся в LanceDB (сбой здесь = ошибка job); в SQLite — только тексты сообщений.
   Векторы неизменённых чанков не переэмбедятся. Размерность фиксируется в `chats.dim`,
   модель — в `chats.embedding_model`, чанкер+контекст — в `chats.chunker_version`.
   Usage/стоимость пишутся в `import_runs.tokens`/`cost_usd`.
4. **Finalize** — обновить статистику и `last_date`; если таблица чата достигла
   `lance.indexMinRows` и индекса нет — создать IVF_PQ (cosine; `numPartitions`/`numSubVectors`
   по умолчанию, а не хардкод); если индекса нет — не создавать; всегда `table.optimize()`
   (compaction + cleanup + обновление индексов); запись в `import_runs`; итог
   `{added, updated, skipped, embedded}`; reconciliation (таблица, строки, покрытие индексом,
   дубли ключа). Полная пересборка индекса — только ремонт/кнопка.

**Обновление:** тот же import в существующий чат; апсерт идемпотентен; правки
пере-чанкуются/пере-эмбедятся; UI показывает `last_date` — пользователь выгружает «с этой даты».
Смена `chunker_version`/`embedding_model`/`dim` → полный re-chunk/re-embed чата.

### Эмбеддинг-конфигурация (только API)

`embedding.baseUrl` (default `https://openrouter.ai/api/v1`), `embedding.model`
(default `qwen/qwen3-embedding-8b` — выбран 2026-12-18: сильный русский, $0.01/M, MRL),
`embedding.dimensions` (default 1024; 2048 — если golden-выборка покажет просадку качества),
`embedding.queryInstruction` (default: инструкция Qwen3 для query-стороны, документы — без неё),
`embedding.batchSize=64`, `embedding.maxTokensPerRequest=300000`, `embedding.maxRetries`,
`embedding.concurrency=4` (параллельные HTTP-запросы; потолок 32, общая пауза при 429).
Параллелится только API: SQLite и LanceDB остаются однописательными.
**API-ключ — в `ctx.credentials.modifyRecord()`**. Смена модели/размерности → «Переэмбеддить»
с полным пересчётом (и запросов, и корпуса в одном пространстве).
Запасные варианты (если Qwen3-8B будет недоступен/нестабилен): `baai/bge-m3` (1024, без
инструкций) или `qwen/qwen3-embedding-4b`; `text-embedding-3-small` — если нужен строго
OpenAI. Обоснование выбора и расчёт бюджета — в `docs/lancedb-embedding-research.md`.

### HTTP-интерфейс (паттерн `uploadFileBinary`, `ctx.connection.fetch.register`, `requestBody: 'streaming'`)

| Маршрут | Назначение |
|---|---|
| `POST /api/tg-archive/peek` | разбор файла → список чатов (без записи) |
| `POST /api/tg-archive/import?chat=&mnemonic=` | запуск импорта → `{jobId}` |
| `GET /api/tg-archive/job?id=` | `{status, phase, processed, total, embedded, tokens, error, result}` |
| `POST /api/tg-archive/job/cancel` | body `{id}`, отмена (AbortController) |
| `GET /api/tg-archive/chats` | мнемоника, название, тип, counts, **lastDate**, модель/dim, статус индекса (`indexedRows`/`unindexedRows`/`indexExists`), `lance` статус |
| `POST /api/tg-archive/chats/reembed` | body `{mnemonic}` → `{jobId}` |
| `POST /api/tg-archive/chats/rebuild-index` | body `{mnemonic}` → `{jobId}` |
| `POST /api/tg-archive/chats/delete` | body `{mnemonic}` → `{jobId}` (CASCADE + drop Lance) |
| `GET/POST /api/tg-archive/settings` | конфиг эмбеддингов (ключ не возвращается, только `configured`) |
| `POST /api/tg-archive/settings/check` | проверить эмбеддинги (один `embedQuery`) |

Файл — `application/octet-stream`; лимит `import.maxFileBytes` (default 1.5 ГБ);
парсинг v1 — `JSON.parse` целиком (чат 250k ≈ 300 МБ).

Ограничение DSH: `ctx.connection.fetch.register` — **exact path**, методы только
`GET`/`HEAD`/`POST` (без `DELETE` и без `:param`-сегментов). Поэтому id/мнемоника
передаются в query/JSON-теле, а удаление — `POST .../chats/delete`.

### UI (секция «Telegram Vector Search» в настройках)

Регистрация `ctx.slots.inject('settings.section', ...)` (паттерн `dsh-client-ui-settings-models`).

- **Список чатов:** мнемоника, название, тип, кол-во сообщений, **дата последнего сообщения**,
  дата импорта, модель/dim, режим поиска (exact или IVF-PQ, число непроиндексированных строк);
  кнопки «Обновить», «Переэмбеддить», «Пересобрать индекс», «Удалить».
- **Импорт:** файл → peek → (выбор чата при full-export) → поле мнемоники → прогресс-бар
  по фазам (поллинг ~500 мс) → итог; отмена. «Обновить» у чата переиспользует тот же flow
  с фиксированной мнемоникой и сопоставлением source по `tgId`/`topicId`.
- **Баннер ошибки LanceDB** (красный, с причиной; кнопка «Пересобрать индекс» — у чата),
  если статус `lance: error`.
- **Настройки эмбеддингов:** baseUrl, model, dimensions, queryInstruction, batchSize,
  API-ключ (write-only), «проверить»; сохраняются без перезапуска плагина (volatile-поля
  + credential record для ключа).
- Только theme-токены `--dsw-alias-*`, собственные контролы (без `dsh-client-ui-primitives`),
  `ctx.locale` (en + zh + ru).

### Инструменты агента

- `tg_archive_list_chats()` → мнемоники + названия + статистика + lastDate, модель/dim,
  состояние векторного индекса, доступные режимы и причина недоступности semantic.
- **Ссылки на сообщения.** Каждый хит поиска и контекстное сообщение сопровождаются
  кликабельной ссылкой на Telegram: для топика — `https://t.me/c/<chat.tg_id>/<topic_id>/<tg_id>`,
  без топика — `https://t.me/c/<chat.tg_id>/<tg_id>`. Ссылки `t.me/c/...` открывают сообщение
  у участника чата (проверено на примерах). Если известен `username` чата, предпочтительна
  публичная форма `https://t.me/<username>/...`; в приложенных экспортах `username` нет,
  поэтому `t.me/c/...` — основной вариант. Агент выводит ссылку рядом с каждым сообщением.
  В БД для этого хранятся `chats.tg_id` и `messages.topic_id`.
- `tg_archive_search({chat, query, mode='semantic'|'keyword'|'exact'|'hybrid', topK=10, before=3, after=5,
  followReplies=true, author?, hasMedia?, fromDate?, toDate?, topicId?})` — семантика: эмбеддинг запроса →
  LanceDB `nearestTo` (oversample, при наличии индекса — ANN, иначе exact) + `refineFactor`
  (пересчёт `_distance` по полным векторам; `vector` не выбирается) → агрегация чанков до
  сообщений → topK;
  keyword: FTS5 (BM25); exact: FTS5 phrase + буквальная подстрока по `text_lc` (`instr`);
  hybrid (default): RRF-слияние semantic + keyword + exact (веса конфигурируемы; «точные»
  запросы — кавычки/URL/@ник/телефон/число — повышают вес exact и снижают semantic), а не
  сложение «сырых» `_distance` и BM25; при ошибке Lance
  semantic/hybrid возвращают **явную ошибку**; для каждого хита — **совпавший фрагмент чанка**,
  восстановленный из SQLite по `start_char`/`end_char` (или найденный в keyword/exact),
  поле `matchedBy` со вкладом слоёв, соседи ±before/±after по дате,
  reply-цепочки (родители до корня, дети-ответы, ограниченная глубина); компактный вывод с
  пометками truncation.
- `tg_archive_context({chat, msgId, before=10, after=20, followReplies=true})` — контекст вокруг сообщения.
- **Компактный вывод.** Каноническое значение каждого инструмента — `{text}`; модель видит
  Markdown, а не сырой JSON. Поиск показывает совпавший фрагмент, а не полный текст; полный
  текст доступен через `tg_archive_context`. Лимит общего вывода ~24 000 символов, лишние
  хиты помечаются как omitted. Сырые `layers`, векторы и ключ не выводятся.
- **Ошибки.** `invalid_tool_args`, `chat_not_found`, `message_not_found`, `api_key_missing`,
  `lance_unavailable`, `chat_not_indexed`, `embedding_model_mismatch`,
  `embedding_dimensions_mismatch`, `vector_index_missing`, `embedding_failed`, `search_failed`.
  В тексте ошибки инструмента код дублируется префиксом (`api_key_missing: ...`).
- Если в очереди активный job, поиск и список предупреждают, что индекс обновляется.
- Даты внутри архива хранятся в Unix-секундах (`date_unixtime`); инструменты принимают
  ISO-8601/Unix-секунды и выводят ISO-8601 UTC.
- Инструменты только читают; импорт/удаление/ремонт — только UI (user-only).

### Config-схема

`dbPath`,
`lance {enabled=true, dataDir, index:{minRows=100000, distanceType='cosine', numPartitions?, numSubVectors?}, oversampleFactor=10, refineFactor=5}`,
`embedding {baseUrl, model='qwen/qwen3-embedding-8b', dimensions=1024, queryInstruction, batchSize=64, maxTokensPerRequest=300000, maxRetries, timeoutMs}`,
`import {maxFileBytes, batchSize}`,
`chunk {maxChars=600, windowChars=500, overlapRatio=0.15, context='none'}`,
`search {mode='hybrid', rrfK=60, semanticWeight=1.0, keywordWeight=0.8, exactWeight=1.0}`,
`toolDefaults {topK=10, before=3, after=5, contextBefore=10, contextAfter=20}`.
Ключ — в credentials. `numPartitions`/`numSubVectors` по умолчанию не задаются (LanceDB выберет
сама); хардкодить `256/96` нельзя — значения зависят от датасета. `refineFactor` — это
множитель к `limit` (кандидатов = `limit × refineFactor`), а не число кандидатов; `limit`
в семантическом слое — oversample (`max(topK×10, 200)`).

### Риски и ограничения

- Два хранилища без общей транзакции: компенсируется порядком записи (SQLite → Lance)
  и reconciliation/rebuild из SQLite; согласованность гарантируется SQLite.
- Индекс на маленьких таблицах не окупается: адаптивный `indexMinRows` + exact-скан по умолчанию;
  «пересборка индекса после каждого импорта» заменена на `optimize()`.
- Новые строки вне индекса видны через flat-скан; `fastSearch()` **не используется** (иначе
  молча теряются свежие сообщения). После массовых delete/upsert проверяется `listIndices()`
  (особенность mergeInsert на пустой индексированной таблице — issue #2661).
- Лимиты API эмбеддингов: ≤2048 входов, ≤8192 токенов на вход, ≤300 000 токенов на запрос;
  пустой вход запрещён; провайдер (OpenRouter) может иметь свои лимиты — батч token-aware.
- exact-подстрока (`instr` по `text_lc`) — скан по текстам чата: ограничивать префильтрами
  и `LIMIT`; для коротких/общих запросов (<2 символов) не запускать; FTS5 phrase — основной
  индексированный exact; `trigram`-индекс — только если замеры покажут необходимость.
- Фильтры для semantic применяются **до** поиска (`where()` в LanceDB по скалярным
  колонкам-дублям), иначе селективный фильтр может выбить все top-K кандидатов.
- Контекстный префикс и выбор модели/размерности — только по результатам golden-выборки;
  без неё «улучшения» не измеримы.
- Один писатель в LanceDB: импорт/переэмбеддинг/rebuild/delete — последовательно.
- Бинарник LanceDB ~252 МБ в бандле; версия пинится (`0.42.1`); API LanceDB молодой —
  при апгрейдах DSH проверять.
- Сбой Lance = явные ошибки (без тихой деградации); keyword-режим (FTS5) независим.
- Публичные группы/каналы: Telegram экспортирует только сообщения пользователя (документируем).
- Экспорт **отдельного топика форума** выглядит как single-chat с тем же `id`, что и полный
  чат (примеры: `samples/sheregesh-questions-small.json` и `samples/sheregesh-chat-large.json`).
  На этапе 2 различать полный чат и топик по названию/`topic_created`, чтобы импорт по одному
  `tg_id` не смешивал их.
- `JSON.parse` целиком: лимит размера; для гигантов — будущий потоковый парсер/worker.
- Пустые/service сообщения не эмбедятся, но хранятся.
- Правки — по `content_hash`; удалённых в экспорте нет — из БД не удаляем.
- Диск: векторы только в LanceDB ≈ ~1,8 ГБ на 300k чанков при 1536 dims (×4 байта), ~0,6 ГБ при
  512 dims; плюс PQ-индекс (если включён). Текст чанков в LanceDB не дублируется (берётся из
  SQLite по offsets); SQLite хранит тексты, raw-JSON и FTS. Дублирования векторов нет.

### Этапы реализации и приёмка

1. Скелет бандла (манифест с lancedb-зависимостями, patch, index/client, icon, locale, DETAIL) →
   `plugin_manager install_bundle` (проверить, что пребилд скачался без build-скриптов) →
   строка в Plugins.
2. DB-слой + миграции + нормализация + чанкинг + job-пайплайн импорта (без эмбеддингов).
3. **Сделано (Sprint 3).** Эмбеддинги через API (token-aware батчи, `dimensions`,
   контекстный префикс, usage) + запись векторов и чанков в LanceDB (SQLite — только сообщения).
4. **Сделано (Sprint 3).** LanceDB-слой: загрузка модуля + статус ошибок, таблицы чатов, схема без `text`,
   адаптивный IVF_PQ (`indexMinRows`), `optimize()` после записи, nearestTo+`refineFactor`,
   rebuild, reconciliation с `indexStats`, drop.
5. **Сделано (Sprint 4).** HTTP-роуты + UI-секция (включая баннер ошибки и «Пересобрать индекс»).
6. **Сделано (Sprint 5).** Инструменты агента: `tg_archive_list_chats`, `tg_archive_search`,
   `tg_archive_context`; компактный вывод, ошибки, тесты, живая проверка.
7. Приёмка + оценка: фикстура `result.json` (~100 сообщений: кириллица, reply-цепочки, медиа, правки,
   service, одно длинное многотемное сообщение) → импорт → статистика/lastDate/индексы; длинное
   сообщение поделилось на чанки, запрос по «середине» находит его по фрагменту; повторный импорт →
   `added=0`; файл с новыми → `added>0`, `last_date` сдвинулся; поиск (релевантность, окна, цепочки,
   гибрид); **ошибка Lance видна в UI и в результатах инструмента**; **rebuild-тест** (удалена таблица
   Lance → «Пересобрать индекс» восстановил из SQLite без API); инструменты видны агенту в новой
   сессии; рестарт DSH → данные на месте; UX-ревью (`references/verification.md`), метаданные/иконка
   (`references/host-plugin.md`); **golden-оценка** (recall@20/MRR@20, exact vs ANN, замеры
   латентности 5K/50K/300K, сравнение чанкинга/контекста/dims/модели), **`optimize()` после
   импорта**, **отсутствие `fastSearch`**, **проверка индекса после mergeInsert в пустую таблицу**.

## Часть 2. Локальный рендерер mermaid (частично сделано) + правка скиллов

**Сделано:**
- `mermaid@11` установлен в `/data/agents/skills/mermaid-render/node_modules/` (vendored).
- `/data/agents/skills/mermaid-render/scripts/render-local.mjs` + `render-local.sh` — локальный
  рендер PNG через глобальный Playwright (headless Chromium) + локальный mermaid.min.js, без облака.
  Проверено на диаграмме гибридной архитектуры.

**Осталось:**
1. **`/data/agents/skills/mermaid-render/SKILL.md`** — (а) основной путь рендера —
   `scripts/render-local.sh -p`, `mermaid.ink` — только fallback; (б) раздел «Обязательное
   поведение»: когда пользователь просит диаграмму — **сразу** рендерить PNG и вставлять картинкой
   `https://dsh.lytar.ru/<имя>.png` + файловая ссылка, **не спрашивая**; вопросы только о
   содержании/стиле; не откладывать рендер «до после» этапа.
2. **`/data/agents/skills/process-flowchart-mermaid/SKILL.md`** — та же норма в блоке делегирования.
3. Эффект начнёт действовать в следующих ходах/сессиях.
