# Sprint 2 — SQLite-слой и импорт без эмбеддингов

> Статус: **подготовлен, не начат** (ожидает команды на старт).
> Определён 2026-12-18. Основание: PLAN.md, этап 2; данные — `samples/` и
> `docs/message-schema.md`.

## Цель спринта

Научиться импортировать JSON-экспорт Telegram в SQLite: нормализовать сообщения,
разложить по чатам и топикам, синхронизировать FTS5, считать чанки и отдавать
стабильный результат импорта. Эмбеддингов, LanceDB, HTTP-роутов, UI и инструментов
агента в спринте нет.

## Решения, зафиксированные к старту

1. **Векторы только в LanceDB.** В SQLite нет `message_chunks` и `embedding BLOB`.
   Чанки — производная от `messages.text`; этап 2 считает их и проверяет тестами,
   но не хранит.
2. **Идентичность источника — чат + топик.** В `chats` добавляется `topic_id`
   (корень топика для single-topic экспорта, NULL для чата целиком) и уникальный
   индекс `(tg_id, COALESCE(topic_id, 0)) WHERE tg_id IS NOT NULL`. Это нужно,
   потому что оба файла в `samples/` имеют один `tg_id = 1353979417`, но разные
   топики (`3780` и `387014`).
3. **Мнемоника** — slug названия (транслитерация → lowercase → дефисы). При
   создании нового чата конфликт с существующей мнемоникой даёт суффикс `-2`.
   Повторный импорт того же источника (тот же `tg_id` + `topic_id`) обновляет
   существующий чат, а не создаёт новый.
4. **Топик форума.** `topic_id` определяется по первому service-сообщению
   `topic_created` (или по корню single-topic экспорта). Если
   `reply_to_message_id == topic_id`, это привязка к топику, а не ответ:
   `reply_to_msg_id` в БД будет NULL. Настоящие ответы внутри топика сохраняются.
5. **Ссылки на сообщения.** Добавляем чистый хелпер:
   `t.me/c/<chat.tg_id>/<topic_id>/<tg_id>` для топика и
   `t.me/c/<chat.tg_id>/<tg_id>` без топика; при известном `username` —
   публичная форма. Без сетевых вызовов.
6. **`has_media`** выставляется для `photo`, `file`, `media_type`, `thumbnail`,
   `contact_vcard`, `contact_information`, `location_information`, `poll`,
   `game_title`.
7. **Отмена импорта** останавливает Job между батчами; уже закоммиченные батчи
   остаются, `import_runs.status = cancelled`, повторный импорт идемпотентно
   догоняет остаток.

## Задачи

| ID | Задача | Результат |
|---|---|---|
| S2-1 | SQLite-слой `lib/db.js` | Открытие БД через `node:sqlite`, WAL, миграция схемы v1 (`chats`, `messages`, индексы, FTS5, `import_runs`, `meta`), `chats.topic_id` + unique source index, транзакционные хелперы, `meta.schema_version = 1` |
| S2-2 | Парсер `lib/parse.js` | Обе формы экспорта (single-chat и full-export с `chats.list` / `left_chats.list`); нормализация `text`/`text_entities`, `author`/`author_id`, `has_media`, `media_type`, `reply_to_msg_id`, `topic_id`, `content_hash`; service и пустой текст; `peek` со списком чатов `{tgId, title, type, topicId, msgCount, minDate, maxDate}` |
| S2-3 | Чанкинг `lib/chunk.js` | ≤ `chunk.maxChars` (600) → 1 чанк; длиннее — окна 400–600 по границам предложений, перекрытие ~15%, корректные `start_char`/`end_char`; не резать суррогатные пары |
| S2-4 | Импорт `lib/import.js` | Job-пайплайн: `peek` и `import`; резолв/создание чата по источнику; батчи по 5000; апсерт по `(chat_id, tg_id)` только при изменении `content_hash`; синхронный FTS5; `chunk_count`; `import_runs`; finalize (`message_count`, `first_date`, `last_date`); отмена и прогресс. Без эмбеддингов и LanceDB |
| S2-5 | Ссылки `lib/links.js` | `messageLink(chat, message)` и форматирование: `t.me/c/...` с топиком/без, публичная форма при `username`; тесты на примерах из `samples/` |
| S2-6 | Фикстуры и приёмка | `fixtures/result-topic.json` (~100 сообщений) и `fixtures/full-export.json`; `scripts/verify-sprint2.mjs` (temp DB, peek/import/re-import/правка/новые сообщения/чанки/FTS/ссылки/отмена), опциональный прогон `samples/sheregesh-questions-small.json` |
| S2-7 | Фиксация | Заполнить «Результат приёмки», обновить статус этапа 2 в `README.md`/`PLAN.md`, сделать коммит |

## Состав синтетической фикстуры

`fixtures/result-topic.json` — single-topic экспорт, которого хватает для всех веток:

- service `topic_created` (корень топика), service `pin_message` с `message_id`;
- кириллица и эмодзи, `text` строкой и массивом, `text_entities` (`bold`, `text_link`,
  `spoiler`, `custom_emoji`, `mention`, `code`);
- реальные ответы и «привязки» к корню топика;
- правки (`edited`, `edited_unixtime`);
- медиа: `photo`, `file`, `media_type`, `thumbnail`, `sticker_emoji`, `duration_seconds`;
- реакции, poll, location, contact_information, contact_vcard, forwarded_from, via_bot;
- одно длинное многотемное сообщение (~1500+ символов) с предложениями и эмодзи.

`fixtures/full-export.json` — корень с `chats.list` и `left_chats.list`, несколько
чатов, чтобы проверить `peek` и выбор чата при импорте.

## Вне скоупа

- Эмбеддинги и любые вызовы API embeddings.
- LanceDB (таблицы, индексы, re-rank).
- HTTP-роуты, UI-секция, кнопки импорта.
- Инструменты агента (`tg_archive_*`).
- Переэмбеддинг, удаление чата, rebuild индекса.
- Удаление сообщений, исчезнувших из более новой выгрузки (по плану не удаляем).
- Полный форумный экспорт с несколькими топиками как отдельные чаты (идентичность
  топиков в одном чате прорабатывается в рамках задачи S2-2; single-topic экспорты
  уже покрыты).

## Критерии приёмки (Definition of Done)

- [ ] `node --test` — все юнит-тесты зелёные (db, parse, chunk, links, import).
- [ ] `node scripts/verify-sprint2.mjs` печатает отчёт и завершается успешно на
  синтетических фикстурах.
- [ ] Повторный импорт того же файла — `added=0, updated=0, skipped=N`.
- [ ] Изменённое сообщение даёт `updated=1`; новые сообщения — `added>0`;
  `last_date` сдвигается.
- [ ] `topic_id` проставлен всем сообщениям топика; `reply_to_msg_id` равен NULL
  для привязок к корню и сохранён для настоящих ответов.
- [ ] Длинное сообщение разбито на чанки; offsets покрывают текст, перекрытие
  ~15%, поиск по фразе из середины находит сообщение через FTS5.
- [ ] Service и пустые сообщения сохранены, `chunk_count=0`, в FTS не попадают.
- [ ] `messageLink` даёт проверенные ссылки для топика/без топика/username.
- [ ] Отмена импорта оставляет БД в согласованном состоянии и `import_runs.status=cancelled`;
  повторный импорт завершает остаток.
- [ ] Опциональный smoke на `samples/sheregesh-questions-small.json`: 4 734 сообщения,
  4 service, 308 с медиа, `topic_id = 387014`, даты `2025-12-15 … 2026-12-17`.
- [ ] Плагин по-прежнему загружается (`application: applied`), ошибок консоли нет.
- [ ] Статус этапа 2 отмечен в README/PLAN, коммит сделан.

## Артефакты спринта

- `dsh-telegram-archive/lib/{db,parse,chunk,import,links}.js`
- `fixtures/result-topic.json`, `fixtures/full-export.json`
- `scripts/verify-sprint2.mjs`
- Юнит-тесты в `test/`
- Заполненный раздел «Результат приёмки».

## Результат приёмки

_Заполняется по завершении спринта: дата, отчёт verify-скрипта, результаты smoke на
реальных семплах, отклонения от плана._
