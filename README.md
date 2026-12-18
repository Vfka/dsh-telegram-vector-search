# Telegram Vector Search — плагин для DeepSeek Harness (DSH)

Проект плагина DSH: импорт JSON-выгрузок Telegram-чатов, раскладка в локальную БД
с полнотекстовым и семантическим поиском, инструменты для агента.

**Статус:** Sprint 1–6 выполнены (этапы 1–6 плана). В `dsh-telegram-vector-search/lib/`
готовы SQLite-слой schema v2, парсер, чанкинг, ссылки на сообщения, job импорта,
клиент эмбеддингов, слой LanceDB с адаптивным индексом и все слои поиска
(semantic/keyword/exact/hybrid). Golden-оценка проведена на реальной
`qwen/qwen3-embedding-8b`: hybrid даёт лучший recall@20 (0.835 против 0.759 у
keyword и 0.748 у semantic). Sprint 4 (HTTP-роуты и UI-секция) и Sprint 5
(инструменты агента) выполнены ([SPRINT4.md](SPRINT4.md), [SPRINT5.md](SPRINT5.md)).
Sprint 6 добавил параллельные запросы к API эмбеддингов ([SPRINT6.md](SPRINT6.md)).
Приёмка выполненных этапов — в [SPRINT1.md](SPRINT1.md),
[SPRINT2.md](SPRINT2.md), [SPRINT3.md](SPRINT3.md), [SPRINT4.md](SPRINT4.md),
[SPRINT5.md](SPRINT5.md), [SPRINT6.md](SPRINT6.md).

## Документы

- [PLAN.md](PLAN.md) — полный план реализации (архитектура, схема БД, пайплайн импорта, UI, инструменты, этапы, приёмка).
- [SPRINT1.md](SPRINT1.md) — задачи первого спринта и зафиксированный результат приёмки.
- [SPRINT2.md](SPRINT2.md) — задачи и результат второго спринта: SQLite-слой, парсер, чанкинг, импорт без эмбеддингов.
- [SPRINT3.md](SPRINT3.md) — третий спринт: эмбеддинги, LanceDB, поиск (semantic/keyword/exact/hybrid) и golden-оценка; результат приёмки.
- [SPRINT4.md](SPRINT4.md) — четвёртый спринт: Host-сервис и job-очередь, HTTP-роуты DSH, загрузка файла, секция настроек UI, настройки эмбеддингов и Lance-баннер; результат приёмки.
- [SPRINT5.md](SPRINT5.md) — пятый спринт: инструменты агента `tg_archive_list_chats`, `tg_archive_search`, `tg_archive_context`, компактный вывод, ошибки и проверка.
- [SPRINT6.md](SPRINT6.md) — шестой спринт: параллельные запросы к embeddings API, настраиваемая `embedding.concurrency`, общая пауза при 429, отмена in-flight запросов.
- [docs/eval-sprint3.md](docs/eval-sprint3.md) — golden-оценка поиска на Qwen3-Embedding-8B: recall@20/MRR@20, точность по типам запросов, exact vs ANN, варианты контекста, стоимость.
- [SOURCES.md](SOURCES.md) — источники и проверенные факты (схема JSON Telegram, LanceDB API, npm-упаковка, DSH API).
- [docs/lancedb-embedding-research.md](docs/lancedb-embedding-research.md) — рекомендации по LanceDB и эмбеддингам (исследование 2026-12-18) и что из них поменять в плане.
- [samples/](samples/) — два реальных экспорта Telegram (большой чат и топик форума) с описанием и статистикой.
- [docs/message-schema.md](docs/message-schema.md) — атрибуты сообщений Telegram (по примерам) и схема нашей БД.
- [docs/diagrams/](docs/diagrams/) — диаграммы:
  - `tg-archive-vector-search.mmd/.png` — как работает векторный поиск (индексация и поиск);
  - `tg-archive-hybrid-architecture.mmd/.png` — гибридная архитектура SQLite + LanceDB.

## Ключевые решения (кратко)

| Вопрос | Решение |
|---|---|
| БД | **Гибрид:** SQLite (`node:sqlite`, FTS5) — система записи (сообщения, индексы, raw-JSON) + **LanceDB** (адаптивный IVF_PQ/cosine) — векторный индекс чанков |
| Индекс LanceDB | **Адаптивный:** IVF_PQ только при ≥`indexMinRows` (старт 100K чанков) или явном включении; ниже порога — точный скан. После записи — `optimize()`; `fastSearch` не используется |
| Эмбеддинги | **Только OpenAI-совместимое API** (default: OpenRouter, `qwen/qwen3-embedding-8b`, `dimensions=1024`, query-instruction для Qwen3), ключ в `ctx.credentials`; запасные — `baai/bge-m3`, `qwen/qwen3-embedding-4b`; батчи уходят параллельно (`embedding.concurrency`, default 4) |
| Длинные сообщения | **Чанкинг** (≤600 симв. = 1 чанк; длиннее — окна 400–600 с перекрытием 15%), поиск по чанкам → агрегация до сообщений; опциональный контекстный префикс `embed_text` |
| Сбой LanceDB | **Жёсткая ошибка без фолбэков** (баннер в UI + ошибка инструмента); ремонт — «Пересобрать индекс»: по векторам самой LanceDB-таблицы (без API) либо переэмбеддинг из SQLite при потере таблицы |
| Векторы | Только в LanceDB; SQLite хранит сообщения и FTS5; текст чанка в LanceDB не дублируется; re-rank — `refineFactor` по полным векторам (поле `vector` не выбирается) |
| Поиск | **Четыре слоя:** semantic (LanceDB), keyword (FTS5 BM25), exact (FTS5 phrase + `instr` по `text_lc`), structured-фильтры; режимы `semantic/keyword/exact/hybrid`; `hybrid` по умолчанию — RRF по рангам |
| Оценка качества | **Golden-выборка** 30–50 запросов → recall@20/MRR@20/латентность; exact-эталон через `bypassVectorIndex` |
| Идентификация чата | «Мнемоника» = slug названия чата; агент ищет по ней |
| Обновление | Повторный импорт частичной выгрузки, апсерт по `(chat_id, tg_id)`, дата последнего сообщения в UI |
| Config-схема | **Schemastery** (нативная для DSH, интроспектируется в JSON Schema) — уточнено при этапе 1 |
| Ссылки на сообщения | `t.me/c/<chat_id>/<topic_id>/<msg_id>` (топик форума) или `t.me/c/<chat_id>/<msg_id>`; открываются у участника чата |

## Как продолжить

В воркспейсе уже создана **сессия-затравка** («Проект Telegram Vector Search:
подтверждение готовности…») с первым сообщением и ответом агента — можно просто
открыть её в сайдбаре и продолжить. Для повторного посева есть
`scripts/seed_session.py` (owner-RPC: `session/create` + `session/prompt`).

Sprint 1–6 завершены. Агент может искать по архиву через инструменты
`tg_archive_list_chats`, `tg_archive_search`, `tg_archive_context`; запись
(импорт/удаление/переэмбеддинг) остаётся в UI. Следующие возможные шаги —
агентский скилл со стратегией поиска, потоковый парсер и cross-chat поиск.
Список этапов — в PLAN.md, приёмка последнего спринта — в SPRINT6.md.
