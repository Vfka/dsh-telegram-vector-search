![Chat messages gathered into an archive and searched with a magnifying glass](preview.svg)

# Telegram Vector Search

Imports Telegram Desktop JSON exports into a local SQLite + LanceDB archive.
Messages are chunked and embedded through an OpenAI-compatible embeddings API
(default: OpenRouter with `qwen/qwen3-embedding-8b`), then searched semantically,
by keywords (SQLite FTS5) or by exact fragments. Search is implemented in the
host service and exposed to agents through three read-only tools
(`tg_archive_list_chats`, `tg_archive_search`, `tg_archive_context`). The
settings section handles importing and maintenance.

## Usage

1. Open **Settings → Telegram Vector Search**.
2. Paste an OpenRouter (or other OpenAI-compatible) API key and save the
   embedding settings. **Check** verifies the configured endpoint with one query.
3. Choose a Telegram export JSON, pick the chat in the export, and press
   **Start import**. Progress and cancellation are shown in the section.
4. Manage imported chats: update from a newer export, re-embed, rebuild the
   vector index, or delete the chat.
5. Ask the agent to search the archive. It lists chats with
   `tg_archive_list_chats`, searches with `tg_archive_search`, and opens a
   message plus its context and reply chain with `tg_archive_context`.

## Limitations

- Only message text is embedded; media files are not downloaded.
- The embedding API key is stored in DSH credentials, never in configuration.
- There is no on-page search box; retrieval is available to agents through the
  `tg_archive_*` tools.
- Very large exports are parsed in memory (`JSON.parse`); a streaming parser is
  not implemented yet.
- Jobs are in memory and are not restored after a DSH restart; repeating an
  import is idempotent.
