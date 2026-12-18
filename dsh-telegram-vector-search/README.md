# Telegram Vector Search

DSH plugin bundle that will import Telegram Desktop JSON chat exports and search
them by meaning and by keyword.

**Current state:** the bundle installs, exposes authenticated
HTTP routes for peek/import/jobs/chats/maintenance/settings and renders the
Telegram Vector Search settings section (import flow, progress/cancel, chat list,
re-embed/rebuild/delete, embedding settings and API key). The library layer
includes the SQLite archive with FTS5, OpenAI-compatible embeddings, LanceDB
with an adaptive IVF_PQ index, and semantic/keyword/exact/hybrid search. Three
read-only agent tools expose the archive: `tg_archive_list_chats`,
`tg_archive_search` and `tg_archive_context`. A collapsible **Archive activity**
bar in the Web shell keeps active import, re-embed and index-rebuild phases,
counters and the resulting index state visible after leaving settings. See `PLAN.md`, `SPRINT5.md` and
`docs/DETAIL.md` in the workspace for details.

## Configuration

The bundle row accepts defaults for `dbPath`, `lance`, `embedding`, `import`,
`chunk`, `search`, and `toolDefaults`; see the Schemastery schema in `index.js`. The embedding API
key will be stored as a DSH credential, never in this configuration.
