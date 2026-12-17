# План: плагин DSH «Telegram Chat Archive» (SQLite + LanceDB) + локальный рендерер mermaid

> Версия плана от 2026-12-17, согласована в чате (план-режим). Этапы 1–2 выполнены (2026-12-18);
> текущий статус и приёмка — в SPRINT1.md и SPRINT2.md.

## Часть 1. Плагин «Telegram Chat Archive»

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
  `{tg_id, chunk_index, start_char, end_char, text, vector: [1536]}`): IVF_PQ-индекс, cosine.
  RAM поиска ~100–300 МБ; векторы на диске (Lance-формат, mmap).
- **Роль хранилищ:** SQLite — источник истины по сообщениям (тексты, автор, даты, ответы,
  топики); чанки детерминированно выводятся из `messages.text`. LanceDB — производный
  векторный индекс: хранит тексты чанков, смещения и векторы; других копий векторов нет.
  Поиск в обход LanceDB **не выполняется**.
- **Поиск:** q → `nearestTo` (ANN, мс) с oversample `max(topK×10, 200)` → точный re-rank
  косинусом по полю `vector`, которое LanceDB возвращает для кандидатов (≈200 векторов ≈1,2 МБ) →
  агрегация чанков до сообщений (лучший скора, один хит на сообщение) → окна ±10/±20 по дате,
  reply-цепочки, гибрид с FTS5 (BM25) — всё из SQLite. SQLite-BLOB для re-rank не нужен.
- **Синхронизация:** сначала SQLite (сообщения), затем LanceDB (чанки и векторы). При старте
  и после каждого job — reconciliation: наличие таблицы и число строк; расхождение/порча →
  пересборка LanceDB. Если таблица цела — пересоздание индекса по её векторам (без API); если
  таблица потеряна — переэмбеддинг из `messages.text` (API). Удаление чата = SQLite CASCADE +
  drop таблицы Lance; переэмбеддинг пишет только в LanceDB.

**Чанкинг:** текст ≤ `chunk.maxChars` (default 600) → 1 чанк = сообщение; длиннее — разбивка
по границам предложений на окна 400–600 символов, перекрытие ~15%. Ищем по чанкам, агрегируем
до сообщений, в выдаче — **совпавший фрагмент**. Накладные расходы на эмбеддинги +5–15%.

### Отказоустойчивость LanceDB — жёсткая, без костылей

- **Сбой загрузки** (не загрузился нативный модуль, не открылось соединение): плагин остаётся
  активным, но в состоянии `lance: error`; в секции настроек — красный баннер с причиной
  (модуль, Node/архитектура, путь); `tg_archive_search` в режимах semantic/hybrid возвращает
  **явную ошибку** «векторный индекс недоступен: <причина>». Никакого тихого деградирования.
- **Исключение:** чисто keyword-режим (FTS5 в SQLite) — независимый индекс, работает и при ошибке Lance.
- **Сбой в операции** (импорт/переэмбеддинг): job падает с явной ошибкой на этапе записи в Lance;
  SQLite при этом консистентен, данные не теряются.
- **Ремонт:** кнопка «Пересобрать индекс» — привести LanceDB в соответствие с SQLite:
  пересоздать индекс по векторам целой таблицы (без API) либо переэмбеддить `messages.text`
  при потере таблицы (API); перезапуск DSH; доступна рядом с ошибкой.

### Схема БД (SQLite)

```sql
PRAGMA journal_mode=WAL;
CREATE TABLE chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mnemonic TEXT NOT NULL UNIQUE,      -- slug названия чата; по нему ищет агент
  tg_id INTEGER, title TEXT NOT NULL, type TEXT,
  topic_id INTEGER,                   -- корень топика для single-topic экспорта; NULL для чата целиком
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
  error TEXT, summary TEXT
);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);  -- schema_version=1
```

### Структура бандла (каталог `dsh-telegram-archive/` в воркспейсе)

```
dsh-telegram-archive/
  package.json          # name @local/dsh-telegram-archive; engines.dsh "^0.3.0-rc.1";
                        # dependencies: @lancedb/lancedb 0.42.1, @lancedb/lancedb-linux-x64-gnu 0.42.1,
                        #   apache-arrow 21.2.0 (подтверждённая peer-зависимость), @deepseek-ai/schemastery ~3.20.0;
                        # dsh.bundle.patch; dsh.client {platform:web, immediately:true, inject:[...]}
  cordis.patch.yml      # insert row: id telegram-chat-archive, name '@local/dsh-telegram-archive'
  index.js              # хост: apply(ctx, config) + Config-схема (Schemastery)
  lib/db.js             # открытие/миграция SQLite
  lib/parse.js          # разбор result.json → нормализованные сообщения
  lib/chunk.js          # чанкинг длинных текстов
  lib/import.js         # job-пайплайн: peek/импорт/апсерт/FTS/чанки/эмбеддинги
  lib/embed.js          # OpenAI-совместимый /embeddings: батчи, ретраи
  lib/lance.js          # LanceDB: загрузка модуля, таблицы, IVF_PQ, nearestTo, rebuild, reconciliation, drop; статус/ошибки
  lib/search.js         # ANN+re-rank, FTS5, агрегация, окна, reply-цепочки
  lib/routes.js         # HTTP-роуты (ctx.connection.fetch.register)
  lib/tools.js          # defineTool: tg_archive_list_chats / _search / _context
  client.js             # UI: секция настроек (React, ctx.slots, ctx.locale)
  locale/en.json, locale/ru.json, icon.svg, docs/DETAIL.md
```

- Хост: `export function apply(ctx, config)` + `export const Config`; всё через `ctx.effect`;
  LanceDB-соединение открывается лениво, закрывается в disposer; ошибка загрузки фиксируется
  в статусе, не роняет плагин.
- `peerDependencies: { "@deepseek-ai/dsh-tools": "0.3.0-rc.1" }` (из хоста; запасной вариант —
  ручной `ToolDefinition`).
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
3. **Эмбеддинги** — батчами по 64 через `POST {baseUrl}/embeddings`; размерность фиксируется
   в `chats.dim`; 3 ретрая с backoff; сбой не валит импорт. Готовые векторы сразу пишутся
   в LanceDB (сбой здесь = ошибка job); в SQLite остаются только тексты сообщений.
4. **Finalize** — обновить статистику и `last_date`; (пере)сборка IVF_PQ-индекса Lance;
   запись в `import_runs`; итог `{added, updated, skipped, embedded}`; reconciliation.

**Обновление:** тот же import в существующий чат; апсерт идемпотентен; правки
пере-чанкуются/пере-эмбедятся; UI показывает `last_date` — пользователь выгружает «с этой даты».

### Эмбеддинг-конфигурация (только API)

`embedding.baseUrl` (default `https://openrouter.ai/api/v1`), `embedding.model`
(default `openai/text-embedding-3-small`), `embedding.batchSize`, `embedding.maxRetries`.
**API-ключ — в `ctx.credentials.modifyRecord()`**. Смена модели/размерности → «Переэмбеддить».

### HTTP-интерфейс (паттерн `uploadFileBinary`, `ctx.connection.fetch.register`, `requestBody: 'streaming'`)

| Маршрут | Назначение |
|---|---|
| `POST /api/tg-archive/peek` | разбор файла → список чатов (без записи) |
| `POST /api/tg-archive/import?chat=&mnemonic=` | запуск импорта → `{jobId}` |
| `GET /api/tg-archive/jobs/:id` | `{status, phase, processed, total, embedded, error}` |
| `POST /api/tg-archive/jobs/:id/cancel` | отмена (AbortController) |
| `GET /api/tg-archive/chats` | мнемоника, название, тип, counts, **lastDate**, модель |
| `POST /api/tg-archive/chats/:mnemonic/reembed` | переэмбеддить (SQLite + Lance) |
| `POST /api/tg-archive/chats/:mnemonic/rebuild-index` | пересборка Lance-таблицы из SQLite (ремонт) |
| `DELETE /api/tg-archive/chats/:mnemonic` | удалить чат (CASCADE + drop Lance) |
| `GET/POST /api/tg-archive/settings` | конфиг эмбеддингов (ключ не возвращается) |

Файл — `application/octet-stream`; лимит `import.maxFileBytes` (default 1.5 ГБ);
парсинг v1 — `JSON.parse` целиком (чат 250k ≈ 300 МБ).

### UI (секция «Telegram archive» в настройках)

Регистрация `ctx.slots.inject('settings.section', ...)` (паттерн `dsh-client-ui-settings-models`).

- **Список чатов:** мнемоника, название, тип, кол-во сообщений, **дата последнего сообщения**,
  дата импорта; кнопки «Обновить», «Переэмбеддить», «Пересобрать индекс», «Удалить».
- **Импорт:** файл → peek → (выбор чата при full-export) → поле мнемоники → прогресс-бар
  по фазам (поллинг ~500 мс) → итог.
- **Баннер ошибки LanceDB** (красный, с причиной и кнопкой «Пересобрать индекс»), если статус `lance: error`.
- **Настройки эмбеддингов:** baseUrl, model, batchSize, API-ключ, «проверить».
- Только theme-токены `--dsw-alias-*`, собственные контролы (без `dsh-client-ui-primitives`),
  `ctx.locale` (en + ru).

### Инструменты агента

- `tg_archive_list_chats()` → мнемоники + названия + статистика + lastDate (+ статус векторов).
- **Ссылки на сообщения.** Каждый хит поиска и контекстное сообщение сопровождаются
  кликабельной ссылкой на Telegram: для топика — `https://t.me/c/<chat.tg_id>/<topic_id>/<tg_id>`,
  без топика — `https://t.me/c/<chat.tg_id>/<tg_id>`. Ссылки `t.me/c/...` открывают сообщение
  у участника чата (проверено на примерах). Если известен `username` чата, предпочтительна
  публичная форма `https://t.me/<username>/...`; в приложенных экспортах `username` нет,
  поэтому `t.me/c/...` — основной вариант. Агент выводит ссылку рядом с каждым сообщением.
  В БД для этого хранятся `chats.tg_id` и `messages.topic_id`.
- `tg_archive_search({chat, query, mode='semantic'|'keyword'|'hybrid', topK=20, before=10, after=20,
  followReplies=true, author?, hasMedia?, fromDate?, toDate?})` — семантика: эмбеддинг запроса →
  LanceDB `nearestTo` (oversample) → точный re-rank по `vector` кандидатов из LanceDB →
  агрегация до сообщений → topK;
  keyword: FTS5 (BM25); hybrid: объединение с перевесом семантики; при ошибке Lance
  semantic/hybrid возвращают **явную ошибку**; для каждого хита — **совпавший фрагмент чанка**,
  соседи ±before/±after по дате, reply-цепочки (родители до корня, дети-ответы, ограниченная
  глубина); компактный вывод с пометками truncation.
- `tg_archive_context({chat, msgId, before, after})` — контекст вокруг сообщения.
- Инструменты только читают; импорт/удаление/ремонт — только UI (user-only).

### Config-схема

`dbPath`, `lance {enabled=true, dataDir, index:{numPartitions, numSubVectors}, oversampleFactor=10}`,
`embedding {baseUrl, model, batchSize, maxRetries, timeoutMs}`, `import {maxFileBytes, batchSize}`,
`chunk {maxChars=600, windowChars=500, overlapRatio=0.15}`, `toolDefaults {topK, before, after}`.
Ключ — в credentials.

### Риски и ограничения

- Два хранилища без общей транзакции: компенсируется порядком записи (SQLite → Lance)
  и reconciliation/rebuild из SQLite; согласованность гарантируется SQLite.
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
- Диск: векторы только в LanceDB ≈ ~1,8 ГБ на 300k сообщений (1536×4 байта) плюс PQ-индекс;
  SQLite хранит тексты, raw-JSON и FTS. Дублирования векторов нет.

### Этапы реализации и приёмка

1. Скелет бандла (манифест с lancedb-зависимостями, patch, index/client, icon, locale, DETAIL) →
   `plugin_manager install_bundle` (проверить, что пребилд скачался без build-скриптов) →
   строка в Plugins.
2. DB-слой + миграции + нормализация + чанкинг + job-пайплайн импорта (без эмбеддингов).
3. Эмбеддинги через API + запись векторов и чанков в LanceDB (SQLite — только сообщения).
4. LanceDB-слой: загрузка модуля + статус ошибок, таблицы чатов, IVF_PQ, nearestTo+re-rank,
   rebuild, reconciliation, drop.
5. HTTP-роуты + UI-секция (включая баннер ошибки и «Пересобрать индекс»).
6. Инструменты агента.
7. Приёмка: фикстура `result.json` (~100 сообщений: кириллица, reply-цепочки, медиа, правки,
   service, одно длинное многотемное сообщение) → импорт → статистика/lastDate/индексы; длинное
   сообщение поделилось на чанки, запрос по «середине» находит его по фрагменту; повторный импорт →
   `added=0`; файл с новыми → `added>0`, `last_date` сдвинулся; поиск (релевантность, окна, цепочки,
   гибрид); **ошибка Lance видна в UI и в результатах инструмента**; **rebuild-тест** (удалена таблица
   Lance → «Пересобрать индекс» восстановил из SQLite без API); инструменты видны агенту в новой
   сессии; рестарт DSH → данные на месте; UX-ревью (`references/verification.md`), метаданные/иконка
   (`references/host-plugin.md`).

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
