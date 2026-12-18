# Источники и проверенные факты

## Telegram

- [Telegram Data Export Schema (официальная)](https://core.telegram.org/import-export) — структура
  `result.json`: корень `{about, chats:{list:[Chat]}, left_chats}` или одиночный Chat при экспорте
  одного чата; Chat: `{id, name, type, messages[]}`; Message: `id`, `type` (`message`|`service`),
  `date`/`date_unixtime`, `from`/`from_id`, `edited`/`edited_unixtime`, `reply_to_message_id`,
  `text` (строка или массив entity), `text_entities`, `media_type` (sticker/video_message/
  voice_message/animation/video_file/audio_file), `photo`, `file`, `thumbnail`, `forwarded_from`,
  `saved_from`, `via_bot`, `author`, `action` (service), `contact_*`, `location_information`, `poll`.
- Ограничение: публичные группы/каналы экспортируются только с сообщениями пользователя-экспортёра.
- Частичная выгрузка: экспорт «From: дата» даёт только диапазон — используется для обновлений.
- `date_unixtime` — Unix-**секунды**. В `messages.date` они и хранятся; UI умножает на 1000
  при форматировании, инструменты — при выводе ISO-8601. Фильтры `fromDate`/`toDate`
  нормализуются в секунды (миллисекундные значения распознаются по величине).

## LanceDB

- npm: `@lancedb/lancedb@0.42.1`; бинарник — optionalDependency `@lancedb/lancedb-linux-x64-gnu@0.42.1`
  (пребилд N-API `.node`, ~252 МБ unpacked, без build-скриптов), `engines: node >= 22`
  (в контейнере Node 24.24 — ок). Другие платформы: `-linux-x64-musl`, `-linux-arm64-gnu/musl`,
  `-darwin-arm64`, `-win32-x64-msvc`, `-win32-arm64-msvc`.
- JS-API (проверено по докам): `await table.createIndex('vector', { config: lancedb.Index.ivfPq({ distanceType: 'cosine' }) })`;
  `table.query().nearestTo(vec).limit(n).toArray()`; cosine — рекомендован для текстовых эмбеддингов.
- Возможности: векторный поиск + полнотекст + SQL-префильтры, `mergeInsert` (upsert), версионирование.
- [LanceDB vector indexes](https://lancedb.com/docs/indexing/vector-index/)
- [LanceDB hybrid search](https://docs.lancedb.com/enterprise/v1-14-0/search/hybrid-search)
- [LanceDB vs Chroma vs SQLite-vec (бенчмарк)](https://kanopylabs.com/blog/lancedb-vs-chroma-vs-sqlite-vec)
- [Best Embedded Vector Databases](https://aloa.co/ai/comparisons/vector-database-comparison/best-embedded-vector-databases)

### LanceDB 0.42.1 и эмбеддинги (проверено по докам 2026-12-18, см. docs/lancedb-embedding-research.md)

- Векторный индекс: ≤100K строк — обычно не нужен, brute-force быстр; строить ~от 1M строк либо
  когда важна латентность. Порог для нас — адаптивный (`indexMinRows`), не «всегда IVF_PQ».
- Embedded: после дозаписи — `table.optimize()` (compaction + cleanup + обновление индексов);
  новые строки и так находятся flat-сканом, `fastSearch()` их пропускает (не использовать).
- `refineFactor(n)` переранжирует кандидатов по полным векторам и пересчитывает `_distance`;
  это **множитель к `limit`** (кандидатов = `limit × n`), а не число кандидатов; заменяет
  ручной re-rank косинусом в JS и позволяет не возвращать `vector` в `select`.
- IVF_PQ на <256 строках в 0.42.1 успешно создаётся, но индексирует 0 строк
  (`numIndexedRows=0`); эффективный порог = `max(indexMinRows, 256)`.
- В 0.42.1 встречается `Retryable commit conflict ... Please retry` при гонке rewrite
  (`add`/`delete`/`optimize`) с `CreateIndex`; обёрнуто в повтор операций. Старый handle
  таблицы после drop/create индекса нельзя использовать для `optimize` — переоткрывать.
- `mergeInsert` в пустую индексированную таблицу стирает индексы (issue #2661) — не создавать
  индекс на пустой таблице, проверять `listIndices()` после массовых операций.
- OpenAI embeddings: ≤2048 входов и ≤300K токенов на запрос, ≤8192 токенов на вход, пустой
  вход запрещён; `dimensions` сокращает вектор (3-small 1536 → 512/1024); `3-small` $0.02/M,
  `3-large` $0.13/M, MTEB 62.3/64.6.
- **Выбранная модель (2026-12-18): `qwen/qwen3-embedding-8b`** — OpenRouter $0.01/M
  (провайдеры Nebius/DeepInfra/PrimeIntellect; SiliconFlow $0.04/M), контекст 32–40k,
  dim до 4096 (MRL 1024/2048), ruMTEB ~70.6, MTEB Multilingual 70.58, Apache 2.0.
  Дефолты: `dimensions=1024`, query-instruction для Qwen3
  (`Instruct: Given a web search query, retrieve relevant passages... \nQuery: ...`);
  документы/чанки — без инструкции. Запасные: `baai/bge-m3` (1024, 8k, $0.01/M),
  `qwen/qwen3-embedding-4b` ($0.02/M), `text-embedding-3-small` ($0.02/M, 1536/1024).
  Курс ЦБ на 18.12.2026 — 83,2852 ₽/$; 500 ₽ ≈ $6.00. Оценка на 500k сообщений
  (~15–30M токенов): Qwen3-8B ~12,5–25 ₽, 3-large ~162–325 ₽.
  GigaEmbeddings-3B (ruMTEB ~69.1) отсутствует на OpenRouter; через агрегаторы ~24 ₽/M.
- Contextual Retrieval (Anthropic): префикс контекста перед эмбеддингом чанка снижает промахи
  на 35% (эмбеддинги), 49% (+BM25), 67% (+reranker) на их данных; у нас — только после замера
  на golden-выборке. Хранить `embed_text` отдельно от `display_text`.
- Документация LanceDB: https://docs.lancedb.com/oss/v0-42-1/ (в .md-форме — удобно для агента).

## DSH (проверено на установке 0.3.0-rc.1)

- `cordis_inspect` Runtime.getVersion → `0.3.0-rc.1`; профиль web, `$DSH_PROFILE_DIR=/data/profiles/web`.
- `node:sqlite` (Node 24.24): SQLite 3.54.1, FTS5 включён, `enableLoadExtension`/`loadExtension` доступны.
- Слот UI: `settings.section` (list) + фабрика `settings.section.view`; паттерн регистрации —
  `@deepseek-ai/dsh-client-ui-settings-models` (`ctx.slots.inject('settings.section', () => ctx.slots.register({...}, Component))`).
- Host↔client: `ctx.connection.fetch.register({ path, methods, requestBody: 'streaming', fetch })` —
  паттерн `@deepseek-ai/dsh-client-file-upload` (`/api/session/uploadFileBinary`), аутентифицирован.
  В `dsh-client-connection` (ConnectionFetchRoute): путь **exact** (без `:param`), методы только
  `GET`/`HEAD`/`POST` (нет `DELETE`/`PUT`), `requestBody` — `buffered` или `streaming`.
- В процессе `dsh web` `DSH_PROFILE_DIR` может отсутствовать; профиль доступен как
  `ctx.profileContext.dir` (использовать его для `resolveDbPath`/`resolveTempDir`/`resolveLanceDir`).
- Инструменты: `ctx.tools.register(tool)` принимает и готовый `ToolDefinition` (поля `name`,
  `description`, `parameters` JSON Schema, `output.schema`, `output.render`); плагин
  регистрирует raw-определения без зависимости от `@deepseek-ai/dsh-tools`. `inject` включает
  `tools` (а также `connection` и `credentials`).
- `ToolRegistry.register()` проверяет `output.render` и `output.schema`; ошибка инструмента
  превращается в `Error: <message>` (код в сообщении нужно дублировать самим).
- Конфиг плагина: `export const Config` (zod) + `ctx.configEditor`/`configEditor.edit`;
  поля `.volatile()` меняются без перезапуска плагина и читаются как `config.field.get()`.
  Секреты — `ctx.credentials.modifyRecord(key, mutate)` с `credentialKey(owner,id)` и record
  `{kind:'api-key', key}`; `readRecord`/`describeRecord`; значения ключей не возвращать в UI.
- Клиент-плагин: `window.__ModuleLoader__.load({ id, factory(require) })`, React из модульной
  таблицы браузера; `dsh.client {platform:'web', immediately:true, inject:[...]}`.
- Бандл: `dsh.bundle.patch` → `cordis.patch.yml` с `insert:`; `engines.dsh` — по версии рантайма
  (`^0.3.0-rc.1`); установка — `plugin_manager install_bundle` (абсолютный путь каталога).
- Локальные референсы скилла dsh-doc (в установке DSH):
  `references/plugin-development.md`, `host-plugin.md`, `ui-plugin.md`, `configuration.md`,
  `practices.md`, `user-actions.md`, `tool-design.md`, `verification.md`.

## Рендерер mermaid (локальный)

- `mermaid@11` — `/data/agents/skills/mermaid-render/node_modules/` (vendored).
- `/data/agents/skills/mermaid-render/scripts/render-local.sh -i in.mmd -o out.png -s 2 -p` —
  Playwright (глобальный, `/usr/local/lib/node_modules/playwright`) + headless Chromium
  (кэш `/root/.cache/ms-playwright`), без облака.
- Облачный `mermaid.ink` (прежний `render.sh`) — оставлен как fallback; 2026-12-17 отдавал 503.

## Прочие конвенции (AGENTS.md)

- Имена файлов для скачивания — только ASCII (slugify.sh).
- Картинки в чат — только `https://dsh.lytar.ru/<имя>` (publish.sh).
- Обычные файлы — `present` + файловая ссылка от абсолютного пути.
