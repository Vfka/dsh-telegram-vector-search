# Sprint 1 — каркас бандла «Telegram Vector Search»

> Статус: **завершён** (2026-12-18).
> Определён 2026-12-18. Основание: PLAN.md, этап 1 («Скелет бандла → установка»).

## Цель спринта

Собрать устанавливаемый DSH-бандл `@vfka/dsh-telegram-vector-search`, который:

1. устанавливается через `plugin_manager install_bundle` по абсолютному пути каталога;
2. виден в списке Plugins с названием, описанием, иконкой и доступным переключателем;
3. содержит корректный host-каркас (`apply` + `Config`) и client-каркас с секцией
   «Telegram Vector Search» в настройках;
4. не содержит бизнес-логики импорта/поиска (это этапы 2–6).

## В скоупе

| ID | Задача | Результат |
|---|---|---|
| S1-1 | Манифест `package.json` | `name @vfka/dsh-telegram-vector-search`, `version`, `engines.dsh` по рантайму, `dsh.bundle.patch`, `dsh.client {platform:web, immediately:true, inject:[...]}`, пиновые зависимости `@lancedb/lancedb@0.42.1` + `@lancedb/lancedb-linux-x64-gnu@0.42.1` (проверить, нужен ли `apache-arrow` как peer) |
| S1-2 | `cordis.patch.yml` | `insert:` строка `id: telegram-chat-archive`, `name: '@vfka/dsh-telegram-vector-search'` |
| S1-3 | Host-каркас `index.js` | `export function apply(ctx, config)`, `export const Config` (zod-схема по разделу «Config-схема» PLAN.md: `dbPath`, `lance`, `embedding`, `import`, `chunk`, `toolDefaults`); ресурсы через `ctx.effect`, без открытия БД/Lance |
| S1-4 | Client-каркас `client.js` | Регистрация секции настроек `settings.section` «Telegram Vector Search» с заглушкой (название + текст «каркас, импорт появится позже»); `ctx.locale`; только theme-токены `--dsw-alias-*` |
| S1-5 | Метаданные | `locale/en.json`, `locale/ru.json` (`meta.title`, `meta.description`, строки секции), оригинальный `icon.svg`, `docs/DETAIL.md` |
| S1-6 | Установка и проверка | `plugin_manager install_bundle` → плагин в Plugins; скриншот секции настроек; консоль без ошибок; перезапуск DSH → плагин и секция на месте |
| S1-7 | Фиксация | Заполнить раздел «Результат приёмки» ниже; обновить статус этапа 1 в `README.md` и `PLAN.md` |

## Вне скоупа

- `lib/db.js`, `lib/parse.js`, `lib/chunk.js`, `lib/import.js`, `lib/embed.js`, `lib/lance.js`,
  `lib/search.js`, `lib/routes.js`, `lib/tools.js` — только пустые заглушки/отсутствие файлов,
  без рабочей логики.
- Вызовы API эмбеддингов, создание SQLite/LanceDB, HTTP-роуты, инструменты агента, контролы UI.

## Критерии приёмки (Definition of Done)

- [x] `plugin_manager install_bundle` с абсолютным путём каталога завершается успешно,
  build-скрипты не требуются, пребилд LanceDB скачан.
- [x] Строка `Telegram Vector Search` присутствует в Plugins: название, описание, иконка,
  переключатель; плагин активен.
- [x] В настройках DSH Web GUI отображается секция «Telegram Vector Search» с заглушкой.
- [x] Проверка через `dsh-ui-check`: нет ошибок консоли, `pageerror` и запросов ≥ 400.
- [x] `Config` принимает конфиг по умолчанию и отклоняет некорректные значения (быстрый тест).
- [x] Сохранение после перезапуска подтверждено без фактического рестарта: зависимость
  `link:/data/workspaces/tg-archive-plugin/dsh-telegram-vector-search` записана в профиль Web, а
  `dsh --profile web --dump-config` (холодная компоновка) содержит row `telegram-chat-archive`.
  Фактический рестарт не выполнялся, чтобы не прерывать активную сессию.
- [x] `docs/DETAIL.md` содержит одно изображение-иллюстрацию; назначение и ограничение этапа
  описаны в `meta.description` (en/ru/zh) и README пакета.

## Артефакты спринта

- Каталог `dsh-telegram-vector-search/` с файлами S1-1…S1-5.
- Скриншот секции настроек в Plugins (через `dsh-ui-check`).
- Лог/вывод установки и перезапуска.
- Заполненный раздел «Результат приёмки».

## Результат приёмки

**Дата:** 2026-12-18.

**Что установлено:**

- Пакет `@vfka/dsh-telegram-vector-search@0.1.0` (каталог `dsh-telegram-vector-search/`) из локальной
  директории; установка — `plugin_manager install_bundle` (результат `application: applied`,
  `warnings: []`).
- В профиле Web: зависимость `@vfka/dsh-telegram-vector-search: link:...` и bundle в списке
  `dsh.profile.bundles`.
- Активированный row `telegram-chat-archive` (`include:telegram-chat-archive`), Config-статус —
  `schema`, `acceptsMissing: true`.
- Client-секция `settings.section` с id `telegram-archive`, порядок 30, локализованное меню
  (en/ru/zh) и заглушка этапа 1.
- Метаданные: `meta.title`/`meta.description` (en/ru/zh), `meta.detail` → `docs/DETAIL.md`
  (ru/zh — `docs/DETAIL.ru.md` / `docs/DETAIL.zh.md`) с `docs/preview.svg`, оригинальная
  иконка `icon.svg`.

**Проверки:**

- `node --check index.js`, `node --check client.js` — OK; JSON-манифест и локали — OK.
- Config (Schemastery): пустой конфиг разворачивается в полный набор дефолтов; строка вместо
  числа в `chunk.overlapRatio` отклоняется.
- LanceDB `0.42.1` загружается (`connect` — функция), нативная платформа
  `@lancedb/lancedb-linux-x64-gnu@0.42.1` установлена; `apache-arrow@21.2.0` — подтверждённая
  peer-зависимость, добавлена в зависимости.
- `dsh-ui-check`-снимки и выборочные прогоны Playwright: консольных ошибок, `pageerror`,
  упавших запросов и ответов ≥ 400 — 0.
- UI (ru/en, светлая/тёмная тема): секция «Telegram Vector Search» открывается из Settings; строка
  «Telegram Vector Search» видна в Plugins с иконкой и включённым переключателем; detail-страница
  показывает описание и иллюстрацию.
- UX-ревью через субагента (`ux-reviewer`): блокирующих дефектов нет; найден один minor —
  недостаточный контраст текста пилюли «Этап 1…» в светлой теме (~3.4:1). Исправлено:
  текст пилюли переведён на `--dsw-alias-label-secondary`. Также сокращено и переставлено
  в начало описание плагина (оговорка об этапе 1 видна до обрезки) и добавлены локализованные
  `docs/DETAIL.ru.md` / `docs/DETAIL.zh.md`. Повторные снимки — без ошибок консоли/сети.

**Артефакты:**

- `dsh-telegram-vector-search/` — исходники каркаса.
- `tg-s1-settings-ru.png`, `tg-s1-settings-en.png`, `tg-s1-settings-dark.png` — секция настроек.
- `tg-s1-plugin-row.png`, `tg-s1-plugin-detail.png`, `tg-s1-plugins.png` — страница Plugins.

**Отклонения от плана и замечания:**

1. Config-схема реализована на **Schemastery**, а не zod: DSH интроспектирует нативную
   Schemastery-схему (`status: schema`), а zod-схема получала `status: unsupported`. PLAN.md
   обновлён; нативный способ также даёт JSON Schema для будущего UI настроек.
2. Локальный `pnpm install` в каталоге бандла сообщил об игнорировании build-скриптов
   `onnxruntime-node@1.30.0` и `protobufjs@7.6.6` (тянутся как optional-зависимости LanceDB).
   Они не нужны для загрузки LanceDB и не запрашивались у `install_bundle`; одобрение скриптов
   не выдавалось.
3. Фактический рестарт DSH не выполнялся (см. DoD выше); проверена сохранённая компоновка
   профиля и холодный дамп конфигурации.
4. Установка идёт как `link:` на каталог воркспейса; для работы плагина `node_modules` внутри
   `dsh-telegram-vector-search/` должен оставаться на месте (сейчас содержит LanceDB и Schemastery).
5. Каталог `dsh-telegram-vector-search/lib/` пуст — бизнес-логика этапов 2–6 в спринт не входила.
