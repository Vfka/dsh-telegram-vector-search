# Telegram Chat Archive

DSH plugin bundle that will import Telegram Desktop JSON chat exports and search
them by meaning and by keyword.

**Current state (stage 1):** plugin skeleton. The bundle installs, declares its
configuration schema, and adds a **Telegram archive** section to Settings. It
does not open a database, download embeddings, or expose agent tools yet.

Planned stages: SQLite archive with FTS5, OpenAI-compatible embeddings, LanceDB
vector index, import/rebuild routes, settings UI, and agent search tools. See
`PLAN.md` in the workspace for the full design.

## Configuration

The bundle row accepts defaults for `dbPath`, `lance`, `embedding`, `import`,
`chunk`, and `toolDefaults`; see the Schemastery schema in `index.js`. The embedding API
key will be stored as a DSH credential, never in this configuration.
