# Telegram Chat Archive

DSH plugin bundle that will import Telegram Desktop JSON chat exports and search
them by meaning and by keyword.

**Current state (after Sprint 4):** the bundle installs, exposes authenticated
HTTP routes for peek/import/jobs/chats/maintenance/settings and renders the
Telegram archive settings section (import flow, progress/cancel, chat list,
re-embed/rebuild/delete, embedding settings and API key). The library layer
includes the SQLite archive with FTS5, OpenAI-compatible embeddings, LanceDB
with an adaptive IVF_PQ index, and semantic/keyword/exact/hybrid search.
Agent tools are the next stage. See `PLAN.md`, `SPRINT4.md` and `docs/DETAIL.md`
in the workspace for details.

## Configuration

The bundle row accepts defaults for `dbPath`, `lance`, `embedding`, `import`,
`chunk`, `search`, and `toolDefaults`; see the Schemastery schema in `index.js`. The embedding API
key will be stored as a DSH credential, never in this configuration.
