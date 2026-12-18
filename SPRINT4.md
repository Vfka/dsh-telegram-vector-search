# Sprint 4 — HTTP-роуты и UI секции настроек

> Статус: **выполнен** (2026-12-18).
> Определён 2026-12-18. Основание: PLAN.md (этап 5), SPRINT3.md, DSH-документация
> (`host-plugin`, `ui-plugin`, `configuration`, `user-actions`).
> Спринт закрывает этап 5 плана: пользовательский интерфейс импорта/обновления,
> список чатов, настройки эмбеддингов и ремонт LanceDB. Инструменты агента — Sprint 5.

## Цель спринта

Сделать плагин пригодным для пользователя без ручных вызовов скриптов: загрузить
JSON-выгрузку Telegram, выбрать чат, запустить импорт, видеть прогресс и отмену,
управлять чатами (обновить/переэмбеддить/пересобрать индекс/удалить), настроить
эмбеддинги и API-ключ. Всё это через HTTP-роуты DSH и секцию настроек «Telegram
archive». Логика операций живёт в одном Host-сервисе, чтобы затем быть доступной
инструментам агента без дублирования.

## Решения, зафиксированные к старту

1. **Один Host-сервис для всех операций.** `lib/service.js` (или класс
   `TelegramArchiveService`) владеет БД, `LanceStore`, job-очередью, настройками и
   credentials. HTTP-роуты и будущие инструменты агента вызывают методы сервиса,
   а не дублируют логику. `index.js` — только composition: `apply(ctx, config)`
   создаёт сервис, регистрирует роуты, регистрирует dispose.
2. **Mutation-операции — jobs.** Импорт, переэмбеддинг, rebuild и удаление идут через
   единую последовательную очередь (один писатель SQLite/LanceDB). Job имеет
   `id, type, status(queued|running|done|failed|cancelled), phase, processed, total,
   embedded, tokens, error, result, createdAt/finishedAt`. `POST`-роуты возвращают
   `{jobId}`; UI поллит `GET job?id=...` (~500 мс). В памяти хранятся последние 50 jobs.
   После рестарта DSH незавершённые jobs теряются; импорт идемпотентен, повтор безопасен.
3. **Только транспорт DSH Fetch-роутов.** `ctx.connection.fetch.register`
   поддерживает **exact path** и только методы **GET/HEAD/POST** — без `DELETE` и без
   `:param`-сегментов. Поэтому id/мнемоника передаются в query/JSON, удаление —
   `POST /api/tg-archive/chats/delete`. JSON-роуты используют `requestBody: 'buffered'`,
   загрузка файла — `requestBody: 'streaming'`.
4. **Формат ответов.** Успех: `{ok: true, ...payload}`. Ошибка:
   `{ok: false, error: {code, message}}` с корректным HTTP-статусом (400/404/409/413/
   503/500). Коды ошибок стабильные (например `api_key_missing`, `lance_unavailable`,
   `file_too_large`, `job_not_found`, `chat_not_found`, `invalid_settings`), UI
   показывает `message`.
5. **Загрузка файла в потоком в temp.** `POST peek`/`import` принимают
   `application/octet-stream`; тело пишется во временный файл в `<dataDir>/tmp/` с
   уникальным именем, лимит `import.maxFileBytes` проверяется по `Content-Length`
   (если есть) и по фактически прочитанным байтам. `peek` удаляет temp в `finally`;
   `import` передаёт владение temp файлу job и удаляет его после завершения/отмены.
   Старые temp-файлы старше 1 часа чистятся при старте/новом импорте.
6. **Peek.** Разбирает файл, возвращает список source'ов:
   `{key, tgId, name, type, topicId, msgCount, minDate, maxDate, suggestedMnemonic,
   existingMnemonic}`. `suggestedMnemonic` — slug названия; `existingMnemonic` —
   мнемоника уже импортированного чата с тем же `(tgId, topicId)`, если есть.
   В БД ничего не пишется. Для full-export UI показывает выбор source'а.
7. **Импорт требует настроенный эмбеддинг.** Если API-ключ не задан (или
   `embedding.model/baseUrl` невалидны), `POST import` возвращает 400
   `api_key_missing` до создания job; тихого импорта без векторов не будет.
   Исключение — `lance.enabled=false`: тогда доступен только SQLite/FTS5-импорт.
   При ошибке Lance в процессе импорта job падает явно; SQLite-часть остаётся.
8. **Настройки эмбеддингов — volatile.** Поля `embedding.baseUrl`, `model`,
   `dimensions`, `queryInstruction`, `batchSize`, `maxTokensPerRequest`, `maxRetries`,
   `timeoutMs`, `pricePerMillionTokens` объявляются `.volatile()`. Сервис
   материализует текущий конфиг перед каждой операцией (геттеры `.get()`), поэтому
   сохранение настроек через `configEditor.edit` не перезапускает плагин и не рвёт
   HTTP-ответ. Если `.volatile()`/configEditor недоступны, сервис возвращает явную
   ошибку, а не пишет profile-файл вручную.
9. **API-ключ — только credential record.** Ключ хранится под
   `credentialKey('telegram-chat-archive', 'embedding')` (record `{kind:'api-key',
   key}`) через `ctx.credentials.modifyRecord`. `GET settings` возвращает только
   `apiKey: {configured, source, writable}` (или `configured:false`); значение ключа
   не попадает в ответы, логи, БД, HTML и ошибки. `POST settings`:
   `apiKey` отсутствует — не менять; строка — сохранить; `null` — удалить record.
   `POST settings/check` берёт **сохранённые** настройки, создаёт embedding-клиент и
   делает один `embedQuery('ping')`; возвращает `{model, dimensions, latencyMs}`.
10. **Chats list + Lance status.** `GET chats` возвращает строки чатов
    (`mnemonic, title, type, messageCount, lastDate, importedAt, embeddingModel,
    dim, chunkerVersion`) и статус индекса (`indexExists, indexType, indexedRows,
    unindexedRows`) плюс глобальный `lance: {state, error}`. Ошибка Lance не ломает
    список: UI показывает красный баннер с причиной; mutating-операции, требующие
    Lance, падают явно.
11. **UI flow импорта.** Файл → `POST peek` (индикатор загрузки, без upload-progress
    в первой версии) → выбор source (если >1) → поле мнемоники (предзаполнено
    `suggestedMnemonic`/`existingMnemonic`) → `POST import` тем же File → поллинг job
    → прогресс по фазам (`import`/`embed`/`finalize`), токены/стоимость, отмена →
    итог и обновление списка чатов. «Обновить» у строки чата запускает тот же flow:
    file picker → peek → сопоставление source по `tgId`/`topicId` (если совпал один,
    импорт сразу с мнемоникой этого чата; если несколько — выбор) .
12. **UI: безопасность и жизненный цикл.** Таймеры поллинга, AbortController и
    подписки создаются в компонентах/`apply` и очищаются при unmount/`ctx.effect`.
    Во время активного job кнопки, конфликтующие с ним, disabled; ошибки показываются
    рядом с действием и в баннере. Файл не кладётся в state целиком без нужды,
    temp-путь не возвращается клиенту. Кнопки mutation-операций — только пользовательские,
    агент в этом спринте их не получает.
13. **UI: тема и локали.** Только theme-токены `--dsw-alias-*`, собственные контролы,
    без `dsh-client-ui-primitives`. Тексты через `ctx.locale`; словари **en + zh + ru**
    (en/zh — обязательный baseline, ru — пользовательский). Доступность: label у полей,
    `disabled` во время операций, видимый фокус, `role=progressbar`/aria у прогресса,
    читаемые ошибки.
14. **Парсинг v1.** Файл по-прежнему разбирается `JSON.parse` целиком (как в Sprint 2);
    потоковый парсер/worker — вне спринта. Ограничение фиксируется в UI/доках:
    очень большие выгрузки могут упереться в память.

## HTTP-роуты

| Метод и путь | Тело | Ответ |
|---|---|---|
| `POST /api/tg-archive/peek` | `application/octet-stream` | `{ok, sources:[...]}` |
| `POST /api/tg-archive/import?chat=&mnemonic=` | `application/octet-stream` | `{ok, jobId}` |
| `GET /api/tg-archive/job?id=` | — | `{ok, job}` |
| `POST /api/tg-archive/job/cancel` | JSON `{id}` | `{ok, job}` |
| `GET /api/tg-archive/chats` | — | `{ok, chats:[...], lance:{state,error}}` |
| `POST /api/tg-archive/chats/reembed` | JSON `{mnemonic}` | `{ok, jobId}` |
| `POST /api/tg-archive/chats/rebuild-index` | JSON `{mnemonic}` | `{ok, jobId}` |
| `POST /api/tg-archive/chats/delete` | JSON `{mnemonic}` | `{ok, jobId}` |
| `GET /api/tg-archive/settings` | — | `{ok, settings, apiKey:{configured,source,writable}}` |
| `POST /api/tg-archive/settings` | JSON (частичное обновление + `apiKey?`) | `{ok, settings, apiKey}` |
| `POST /api/tg-archive/settings/check` | JSON `{}` | `{ok, check:{model,dimensions,latencyMs}}` |

Все роуты проходят штатную аутентификацию DSH (`connection.fetch` пропускает только
owner peer). Роут `peek` не пишет в БД; `import`/`reembed`/`rebuild-index`/`delete`
ставят job и возвращают его id.

## Задачи

| ID | Задача | Результат |
|---|---|---|
| S4-1 | Job-очередь `lib/jobs.js` | Очередь с одним писателем, состояния `queued/running/done/failed/cancelled`, прогресс, `AbortController`, отмена queued/running, хранение последних 50 jobs, владение temp-файлами и их очистка, dispose; юнит-тесты гонок и отмены |
| S4-2 | Host-сервис `lib/service.js` | Ленивое открытие SQLite/LanceStore со статусом, материализация volatile-конфига, resolution API-ключа из credentials, методы `peekFile`, `listChats`, `enqueueImport/Reembed/Rebuild/Delete`, `getJob/cancelJob`, `getSettings/updateSettings/checkEmbedding`, `dispose`; без HTTP/UI; тесты с temp-каталогами и mock-эмбеддингами |
| S4-3 | Загрузка файла `lib/upload.js` | Потоковое чтение `Request.body` в temp-файл, проверка `Content-Length` и фактического размера, `application/octet-stream`, уникальные имена, очистка при ошибке/отмене/завершении, чистка старых temp; тесты лимитов и cleanup |
| S4-4 | HTTP-роуты `lib/routes.js` + `index.js` | `createRouteHandlers(service)` с JSON-envelope и стабильными error-кодами; регистрация exact-роутов в `ctx.effect` с `requestBody` buffered/streaming; `inject` для `connection`/`credentials` (и опционально `configEditor`); dispose сервиса; тесты роутов через stub `connection` |
| S4-5 | Настройки и credentials | `.volatile()` для редактируемых полей `embedding`; `configEditor.edit` для сохранения (без ручной записи profile-файла); record ключа `telegram-chat-archive/embedding`, маскирование, set/leave/clear, `settings/check`; явные ошибки при отсутствии сервисов; тесты «ключ не утекает» |
| S4-6 | UI `client.js` | Секция «Telegram Vector Search»: список чатов со статусом индекса/датой/моделью/dim и действиями; импорт (peek → выбор → мнемоника → progress/cancel → итог); «Обновить»; настройки эмбеддингов + API-ключ + проверка; Lance-баннер; блокировка кнопок; таймеры/cleanup; en/zh/ru; theme-токены |
| S4-7 | Верификация | `scripts/verify-sprint4.mjs`: mock HTTP-эмбеддинги, temp SQLite/Lance, вызовы обработчиков роутов (peek/import/job/cancel/chats/reembed/rebuild/delete/settings/settings-check), лимит файла, очистка temp, rebuild после удаления Lance-таблицы, отсутствие утечки ключа; `node --test`; `dsh-ui-check`-скриншот секции, проверка консоли/сети; UX-ревью по `references/verification.md` |
| S4-8 | Документация и фиксация | Обновить README/PLAN/SOURCES, заполнить «Результат приёмки» SPRINT4.md, зафиксировать ограничения (exact-роуты, JSON.parse, in-memory jobs), коммит |

## Критерии приёмки (Definition of Done)

- [ ] Плагин загружается: `include:telegram-chat-archive` → `application: applied`,
      `warnings: []`; новых утечек/ошибок в консоли нет.
- [ ] Все 11 маршрутов зарегистрированы как exact Fetch-роуты; методы только GET/POST;
      для JSON — `buffered`, для файла — `streaming`.
- [ ] `peek` на `fixtures/result-topic.json` и `full-export.json` возвращает корректные
      source'ы с `suggestedMnemonic`/`existingMnemonic` и не пишет в БД.
- [ ] Импорт без API-ключа возвращает 400 `api_key_missing`; после установки ключа
      record через `POST settings` импорт с mock-эмбеддингами завершается `done`,
      UI/список показывают чат, `lastDate`, модель/dim и статус индекса.
- [ ] Cancel queued и running job работает; прогресс-поля обновляются; повторный
      импорт того же файла даёт `added=0`; temp-файлы не остаются после успеха,
      ошибки и отмены; файл больше лимита отклоняется 413 без остатка на диске.
- [ ] `reembed`, `rebuild-index`, `delete` выполняются через jobs; после удаления
      Lance-таблицы rebuild восстанавливает чат (reembed через API); delete очищает
      SQLite (`chats/messages/fts/import_runs`) и таблицу Lance.
- [ ] `GET chats` отдаёт `lance` состояние и не падает при `lance: error`; UI показывает
      красный баннер с причиной; mutation-джобы при ошибке Lance падают явно.
- [ ] `GET settings` не содержит ключа (только `configured/source/writable`); `POST
      settings` сохраняет volatile-поля без перезапуска плагина (проверено, что job/
      сервис продолжают работать под тем же процессом), `apiKey:null` удаляет record;
      `settings/check` реально вызывает эмбеддинг-эндпоинт (mock) и возвращает модель/
      размерность/латентность.
- [ ] Ключ не попадает в JSON-ответы, логи, БД, HTML, temp-файлы и сообщения ошибок;
      редирект/ошибка не печатает тело запроса с ключом.
- [ ] UI: скриншот секции в светлой/тёмной теме; видны список чатов, прогресс, ошибки,
      кнопки; во время активной операции кнопки disabled; при unmount/деактивации
      таймеры остановлены; локали en/zh/ru без fallback-ключей.
- [ ] `node --test` зелёный; `scripts/verify-sprint2.mjs`, `verify-sprint3.mjs`,
      `verify-sprint4.mjs` — `status: ok`; вручную проверено рестартом DSH (данные на
      месте, UI открывается).
- [ ] README/PLAN/SOURCES обновлены; коммит сделан.

## Вне скоупа

- Инструменты агента `tg_archive_*` (Sprint 5).
- UI-поиска по чату (поиск остаётся инструментами агента).
- Потоковый парсер JSON/worker-поток; память для файлов > ~300 МБ — известное ограничение.
- Постоянное хранение jobs между рестартами и восстановление прерванных импортов
  (повторный импорт догоняет остаток идемпотентно).
- Загрузка файла один раз с переиспользованием upload-id (в 1-й версии файл
  отправляется в `peek` и затем в `import`).
- Настройки `chunk.*`, `search.*`, `lance.indexMinRows` в UI (пока в конфиге/доках).
- Многопользовательский доступ и параллельные писатели; DSH-роуты уже owner-only.
- Редактирование/удаление отдельных сообщений и «умный» diff импорта.
- Cross-encoder reranker и реальная golden-оценка модели (ждёт API-ключ).

## Артефакты спринта

- `dsh-telegram-vector-search/lib/{jobs,service,upload,routes}.js`
- обновления `dsh-telegram-vector-search/index.js`, `client.js`, `package.json` (deps)
- `scripts/verify-sprint4.mjs`, юнит-тесты в `test/`
- скриншоты UI (светлая/тёмная), отчёт UX-проверки
- заполненный раздел «Результат приёмки».

## Результат приёмки

**Дата:** 2026-12-18.

**Юнит-тесты:** `node --test test/*.test.mjs` — **70 тестов, 70 pass**, включая новые
`jobs`, `upload`, `service-routes` и проверку materializeConfig для volatile-полей.

**Проверки:** `scripts/verify-sprint4.mjs` — `status: ok` (10 exact-роутов, 11
endpoint-методов): peek, запрет импорта без ключа, сохранение ключа (маскируется),
settings/check, импорт 100 сообщений, идемпотентный повтор, rebuild после удаления
Lance-таблицы (reembed 100 чанков), delete и очистка temp. `verify-sprint2.mjs` и
`verify-sprint3.mjs` — `status: ok`.

**Плагин:** `include:telegram-chat-archive` → `application: applied`, `warnings: []`.
В живом GUI проверено: секция «Telegram Vector Search» открывается, `GET settings` отвечает
`ok`; UI-сценарий «выбор файла → peek → выбор source → начать импорт → чат в списке →
удалить» выполнен с реальным Qwen3-Embedding-8B (API-ключ временно сохранён в
credentials record и затем удалён; тестовый чат удалён, архив пуст); ошибок консоли и
сетевых ошибок нет. Проверка «Проверить» без ключа показывает понятную ошибку
(ожидаемый HTTP 400). Скриншоты: `tg-s4-settings-light.png`,
`tg-s4-settings-dark.png`, `tg-s4-settings-en.png`, `tg-s4-settings-imported.png`.

**Отклонения и уточнения:**

1. `dsh web` в контейнере не имеет `DSH_PROFILE_DIR` в окружении процесса; данные
   профиля берутся из `ctx.profileContext.dir` (иначе `resolveDbPath`/temp/Lance
   падали с 503). Это зафиксировано в SOURCES.md и использовано в сервисе.
2. Из-за exact-путей DSH использованы 10 route-объектов (11 методов): delete —
   `POST /chats/delete`, job — query `?id=`, settings GET/POST объединены в один путь.
3. Загрузка файла по-прежнему идёт в `peek`, затем тот же File отправляется в `import`
   (без upload-id); temp-файл импорта принадлежит job и удаляется после завершения/отмены.
4. Живое изменение volatile-настроек через UI не выполнялось, чтобы не оставлять
   override в профиле; материализация `Config({})` и `updateSettings` с подменённым
   `configEditor` покрыты тестами. Ключ сохранялся/удалялся через живой роут.
5. `JSON.parse` всего файла, in-memory jobs без восстановления после рестарта и
   отсутствие UI-поиска остаются известными ограничениями (вне скоупа).
