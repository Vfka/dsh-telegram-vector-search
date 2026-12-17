# Telegram Chat Archive

DSH plugin bundle that will import Telegram Desktop JSON chat exports and search
them by meaning and by keyword.

**Current state (after Sprint 3):** the bundle installs and declares its
configuration schema. The library layer includes the SQLite archive with FTS5
(schema v2), Telegram JSON import/chunking, an OpenAI-compatible embeddings
client, a LanceDB vector layer with an adaptive IVF_PQ index, and semantic,
keyword, exact and hybrid (RRF) search with structured pre-filters. HTTP routes,
settings UI actions and agent tools are the next stages. See `PLAN.md` and
`SPRINT3.md` in the workspace for details.

## Configuration

The bundle row accepts defaults for `dbPath`, `lance`, `embedding`, `import`,
`chunk`, `search`, and `toolDefaults`; see the Schemastery schema in `index.js`. The embedding API
key will be stored as a DSH credential, never in this configuration.
