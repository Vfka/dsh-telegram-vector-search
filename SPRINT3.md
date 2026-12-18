# Sprint 3 — эмбеддинги, LanceDB и семантический поиск с оценкой

> Статус: **выполнен** (2026-12-18; реальный golden-замер на выбранной
> `qwen/qwen3-embedding-8b` выполнен — см. `docs/eval-sprint3.md`).
> Определён 2026-12-18. Основание: PLAN.md (этапы 3–4 и «Качество поиска и оценка»),
> `docs/lancedb-embedding-research.md`, результаты Sprint 2.

## Цель спринта

Научиться превращать сообщения в векторы через OpenAI-совместимый API, хранить чанки
и векторы в LanceDB с адаптивным индексом, искать по смыслу/гибридно и **измеримо**
проверять качество. HTTP-роутов, UI-секции и инструментов агента в спринте нет — это
этапы 5–6.

## Решения, зафиксированные к старту

1. **Миграция schema v2.** Добавляются `chats.chunker_version`, `import_runs.tokens`,
   `import_runs.cost_usd`, `messages.text_lc` (JS-`toLowerCase`, для exact-подстроки;
   встроенный SQLite `lower()` не работает с кириллицей), `meta.chunker_version`,
   `meta.embed_context_version`.
   Существующая schema v1 (после Sprint 2) мигрирует автоматически; `meta.schema_version=2`.
2. **Текст чанка в LanceDB не хранится.** Таблица на чат `chunks_<chatId>`:
   `{tg_id: int64, chunk_index: int32, start_char: int32, end_char: int32,
   embed_text_hash: utf8, date: int64, has_media: int32, topic_id: int64,
   author: utf8, author_id: utf8, vector: FixedSizeList<float32, dim>}`.
   Скалярные колонки-дубли фильтров нужны для **prefilter** (`where()`) в LanceDB;
   Arrow-схема задаётся **явно** (float32, не float64). Текст для показа/хэша/окон
   восстанавливается из SQLite: `messages.text.slice(start_char, end_char)`.
3. **Адаптивный индекс.** IVF_PQ/cosine создаётся только при числе чанков
   ≥ `lance.indexMinRows` (дефолт 100 000) или явном включении; ниже порога поиск идёт
   точным сканом. Индекс не создаётся на пустой таблице; `numPartitions`/`numSubVectors`
   по умолчанию не задаются (LanceDB выберет сама), нельзя хардкодить `256/96`.
   Практический пол — 256 строк: при меньшем числе IVF_PQ молча индексирует 0 строк,
   поэтому эффективный порог = `max(indexMinRows, 256)`.
4. **`optimize()` после записи.** После импорта/переэмбеддинга/delete вызывается
   `table.optimize()` (compaction + cleanup + обновление индексов). Полная пересборка
   индекса — только ремонт/кнопка «Пересобрать индекс».
5. **`fastSearch()` не используется.** Новые строки до `optimize()` должны находиться
   (flat-скан «хвоста»). Reconciliation проверяет таблицу, число строк, покрытие
   индексом (`numIndexedRows + numUnindexedRows`) и дубли ключа.
6. **Четыре слоя поиска.** `semantic` (LanceDB: `nearestTo` + `refineFactor`, без
   `vector` в `select`), `keyword` (FTS5 BM25), `exact` (FTS5 phrase + буквальная
   подстрока по `text_lc` через `instr`), `structured` (фильтры автора/даты/медиа/
   топика — всегда префильтр). Режимы `semantic|keyword|exact|hybrid`; `hybrid` —
   default: RRF-слияние списков (`Σ w/(k+rank)`, k=60; веса semantic=1.0,
   keyword=0.8, exact=1.0; для «точных» запросов exact↑, semantic↓), без сложения
   `_distance` и BM25. Exact-эталон семантики — `bypassVectorIndex()` или таблица без
   индекса.
7. **Эмбеддинги только через API.** Дефолт: OpenRouter, `qwen/qwen3-embedding-8b`
   (выбран 2026-12-18), `dimensions=1024` (2048 — если golden-выборка покажет просадку),
   query-instruction для запроса (документы — без инструкции); запасные — `baai/bge-m3`,
   `qwen/qwen3-embedding-4b`. Лимиты провайдера: ≤2048 входов и
   ≤300 000 токенов на запрос, ≤8192 токена на вход, пустой вход запрещён. Батчи
   token-aware (дефолт 64 входа), ретраи с backoff, проверка соответствия `data[i].index`.
   Пустые/service сообщения не отправляются. `usage` пишется в `import_runs`.
8. **`embed_text` и контекстный префикс.** `display_text` = исходный текст чанка (показ,
   FTS5); `embed_text` = опциональный префикс + `display_text`.
   `chunk.context`: `none` (дефолт), `chat`, `topic-author`, `chat-prev` (название чата
   + предыдущее сообщение). Префикс влияет на `chunker_version`; смена →
   перечанковка + переэмбеддинг. LLM-контекст в спринт не входит.
9. **Инкрементальность.** Эмбеддятся только чанки новых/изменённых сообщений
   (`content_hash`, `embed_text_hash`). Для изменённого сообщения старые строки Lance
   удаляются по `tg_id` до вставки новых (нет «сирот» старых `chunk_index`). Векторы
   неизменённых сообщений не пересчитываются. Смена `embedding_model`/`dim`/
   `chunker_version` → re-embed чата (кнопка/операция «Переэмбеддить»).
10. **Один писатель.** Импорт, reembed, rebuild, delete выполняются последовательно
    через общую очередь; соединение LanceDB открывается лениво и закрывается в disposer.
11. **Ошибки LanceDB — жёсткие.** статус `lance: error`, явные ошибки в операциях;
    keyword-режим (SQLite FTS5) остаётся независимым. Без тихого фолбэка semantic→keyword.
12. **Качество измеряется.** Golden-выборка ≥30 запросов по `samples/` с ожидаемыми
    `tg_id` (смысловые/перефразировки, точные слова/имена/числа/цитаты, короткие 1–2
    слова, URL/ники/эмодзи); метрики recall@20, MRR@20, латентность p50/p95; сравнение
    exact vs ANN, semantic/keyword/exact/hybrid (RRF), вариантов чанкинга/контекста/
    `dimensions`/модели.

## Задачи

| ID | Задача | Результат |
|---|---|---|
| S3-1 | Миграция schema v2 | `lib/db.js`: поля `chats.chunker_version`, `import_runs.tokens`/`cost_usd`, `messages.text_lc` (+бэкфилл), `meta.chunker_version`/`embed_context_version`; апгрейд v1→v2 на существующей БД; тест миграции |
| S3-2 | Клиент эмбеддингов `lib/embed.js` | OpenAI-совместимый `/embeddings`: `dimensions`, token-aware батчи (≤2048 входов, ≤300K токенов, ≤8192/вход), ретраи с backoff и `Retry-After`, проверка `data[i].index`/длины, пустой текст не отправляется, `usage` возвращается; тесты с mock-сервером (включая 429/5xx и разбиение батча) |
| S3-3 | Слой LanceDB `lib/lance.js` | Ленивое подключение + статус ошибок; явная Arrow-схема без `text`; таблицы `chunks_<chatId>`; запись/удаление по `tg_id`; `optimize()`; адаптивный `createIndex` (IVF_PQ, cosine, `indexMinRows`); `indexStats`/`listIndices`; reconciliation; drop; rebuild по векторам без API; переэмбеддинг при потере таблицы |
| S3-4 | Контекстный `embed_text` и конвейер эмбеддингов | `lib/chunk.js`: `chunker_version`, построение `embed_text` по `chunk.context` (none/chat/topic-author/chat-prev); `lib/import.js`: фаза эмбеддингов после импорта сообщений, удаление старых чанков изменённых сообщений, запись `embed_text_hash`/векторов/скалярных колонок, usage в `import_runs`, `optimize()` в Finalize; `reembedChat()` без API для неизменённых |
| S3-5 | Все слои поиска `lib/search.js` | Эмбеддинг запроса; `nearestTo` + `refineFactor` (без `vector` в select); exact-скан при отсутствии индекса; prefilter `where()` по скалярным колонкам; keyword — FTS5 BM25; exact — FTS5 phrase + `instr` по `text_lc`; hybrid — RRF по рангам; агрегация чанков до сообщений; восстановление фрагмента из SQLite; окна ±before/±after, reply-цепочки; `layers`/`matchedBy`; явные ошибки при `lance: error` |
| S3-6 | Golden-оценка | `eval/queries.json` (≥30 запросов с ожидаемыми `tg_id`, включая «трудные» и 4 типа); `scripts/eval-search.mjs`: recall@20, MRR@20, латентность; exact-эталон (`bypassVectorIndex`); сравнение режимов и вариантов (чанкинг, контекст, dims, модель); отчёт `docs/eval-sprint3.md` |
| S3-7 | Верификация и фиксация | `scripts/verify-sprint3.mjs` (миграция, mock-эмбеддинги, запись/чтение Lance, адаптивный индекс, optimize, reconcile, delete/update, rebuild без API, потеря таблицы → reembed, порог индекса, fastSearch не используется); `node --test`; заполнить «Результат приёмки», обновить статус в README/PLAN, коммит |

## Критерии приёмки (Definition of Done)

- [x] Существующая schema v1 из Sprint 2 апгрейдится до v2 без потери данных.
- [x] Mock-сервер подтверждает: батч не превышает лимиты (число входов и токенов),
      пустой текст не отправляется, ответ сопоставляется по `index`, 429/5xx ретраятся,
      `usage` записан в `import_runs`.
- [x] Lance-таблица не содержит текста чанка; `vector` — float32; смещения сходятся
      с `messages.text.slice(start_char, end_char)`; скалярные колонки фильтров
      (`date`, `has_media`, `topic_id`, `author`, `author_id`) записаны.
- [x] Фильтры semantic применяются **до** поиска (`where()` в LanceDB): селективный
      фильтр (автор/дата/медиа) не теряет подходящие сообщения.
- [x] Ниже `indexMinRows` индекс не создаётся, поиск exact; выше порога — IVF_PQ/cosine
      с параметрами по умолчанию LanceDB, поиск работает; `listIndices()`/`indexStats`
      используются в reconciliation.
- [x] После импорта вызван `optimize()`; новые строки находятся и до `optimize()`
      (flat-скан), `fastSearch()` не вызывается.
- [x] Изменённое сообщение не оставляет старых чанков (число строк Lance соответствует
      `chunk_count`); удаление чата очищает таблицу.
- [x] Rebuild по векторам целой таблицы проходит без API; потеря таблицы → reembed
      через API; смена модели/dim/chunker_version → reembed.
- [x] `messages.text_lc` заполнен при импорте и бэкфилле v1→v2; exact находит цитату,
      URL/ник/эмодзи и кириллицу без учёта регистра.
- [x] Все четыре режима работают: `semantic`, `keyword`, `exact`, `hybrid` (RRF);
      каждый хит содержит совпавший фрагмент и `layers`/`matchedBy`; при ошибке Lance
      semantic/hybrid дают явную ошибку, keyword и exact работают.
- [x] Hybrid на golden-выборке не уступает каждому слою отдельно по recall@20/MRR@20
      (или отклонение объяснено в отчёте).
- [x] `scripts/eval-search.mjs` печатает recall@20/MRR@20/латентность; в
      `docs/eval-sprint3.md` зафиксировано сравнение exact vs ANN и хотя бы двух
      вариантов (контекст/чанкинг/dims/модель); выбран `indexMinRows` по замерам.
- [x] Плагин по-прежнему загружается (`application: applied`), ошибок консоли нет;
      API-ключ не попадает в логи, БД и ответы.
- [x] Статус этапа 3 отмечен в README/PLAN, коммит сделан.

## Вне скоупа

- HTTP-роуты, UI-секция и кнопки (этап 5).
- Инструменты агента `tg_archive_*` (этап 6).
- LLM-генерация контекстных префиксов (`chunk.context='llm'`).
- Полный форумный экспорт с разделением на чаты-топики.
- Поиск сразу по всем чатам (в модели — таблица на чат, поиск по мнемонике).
- Cross-encoder reranker (поздний этап; сначала — refineFactor и RRF-гибрид).
- Удаление сообщений, исчезнувших из более новой выгрузки.

## Артефакты спринта

- `dsh-telegram-vector-search/lib/{embed,lance,search}.js`, обновления `lib/{db,chunk,import}.js`
- `eval/queries.json`, `scripts/eval-search.mjs`, `scripts/verify-sprint3.mjs`
- `docs/eval-sprint3.md`
- Юнит-тесты в `test/`
- Заполненный раздел «Результат приёмки».

## Результат приёмки

**Дата:** 2026-12-18.

**Юнит-тесты:** `node --test test/*.test.mjs` — 57 тестов, 57 pass (включая новые
`db-v2`, `chunk-context`, `embed`, `lance`, `search`, `import-embed`), 0 fail.

**Проверка Sprint 3:** `node scripts/verify-sprint3.mjs` — `status: ok`: импорт 100
сообщений (100 чанков), все 4 режима поиска находят ожидаемые сообщения, фильтр
`author=Анна` работает во всех режимах, инкрементальный импорт добавил 1 сообщение
и 1 вектор, ниже порога индекс не создан, на 300 строках IVF_PQ создан
(`numIndexedRows=300`), `reconcile` прошёл, `rebuildIndex` без API пересоздал индекс,
удаление таблицы → повторный импорт переэмбеддил 101 чанк, удаление чата очистило
SQLite и Lance. `node scripts/verify-sprint2.mjs` — `status: ok` (регрессий нет).

**Golden-оценка (реальный API, `qwen/qwen3-embedding-8b`, dims=1024):**
`node scripts/eval-search.mjs --contexts none,chat` — 49 запросов, 4 611 чанков.
`context=none`: recall@20/MRR@20 — semantic 0.748/0.730, keyword 0.759/0.594,
exact 0.262/0.133, **hybrid 0.835/0.729**; с IVF_PQ: semantic 0.748/0.730,
hybrid 0.830/0.729. `context=chat`: semantic 0.752/0.708, hybrid 0.793/0.736.
ANN vs exact top-20 overlap 1.000/0.998; на 4 611 строках индекс не ускорил поиск
(подтверждает `indexMinRows=100000`). Токенов: 148 910 (none) / 208 853 (chat) на
4 734 сообщения; на 500k сообщений это ~15,7/22,1 млн токенов и ~13/18 ₽ при
$0.01/M. Подробности и разбивка по типам запросов — в `docs/eval-sprint3.md`
и `docs/eval-sprint3-real.json`. Ранний fake-прогон (`docs/eval-sprint3.json`)
оставлен как проверка механики.

**Отклонения и уточнения:**

1. Найден фактический минимум LanceDB для IVF_PQ: при <256 строках `createIndex`
   создаёт индекс, который индексирует 0 строк (и `indexStats` это показывает).
   Введён `MIN_INDEX_ROWS=256`; эффективный порог = `max(indexMinRows, 256)`.
2. `refineFactor` — множитель к `limit` (кандидатов = `limit × refineFactor`), а не
   число кандидатов; в конфиг добавлен `refineFactor=5`, PLAN/исследование уточнены.
3. Полный re-embed выполняется при изменении `embedding_model`/`dim`/
   `chunker_version` или отсутствии таблицы; иначе эмбеддятся только новые/изменённые
   сообщения (`dirtyTgIds`). Если инкрементальный reconciliation падает (потерянные
   строки), выполняется один полный re-embed.
4. Без `embeddingClient`/API-ключа импорт по-прежнему работает без эмбеддингов
   (обратная совместимость Sprint 2); `chunker_version` тогда не меняется, а первый
   импорт с ключом делает полный re-embed.
5. `meta.chunker_version` и `meta.embed_context_version` заполняются после успешного
   эмбеддинга; `chats.chunker_version` включает чанкер и контекст.
6. `deleteChat` дополнительно удаляет `import_runs` чата и FTS-строки (у FTS5 нет FK).
7. Exact-слой сортирует подстроки по дате, а не по релевантности; это временный
   порядок для RRF, отмечен в отчёте как кандидат на настройку.
8. `chunk.context` реализован как `none`/`chat`/`topic-author`/`chat-prev`;
   LLM-генерация контекста — вне спринта.
