---
'@bike4mind/cli': minor
'@bike4mind/mcp-server': minor
---

`b4m mcp serve` now runs on `@bike4mind/mcp-server`, the package behind the hosted `/api/mcp` endpoint, so stdio and the hosted server offer the same core tools. New `--toolsets` option picks them (comma-separated ids, `all` or `default`); an unknown id is an error printed to stderr before the server starts. The CLI's own tools come only when the selection covers the default set, so naming specific toolsets narrows the whole list; `--local` refuses `--toolsets`.

Renamed tools. The old names still work over stdio as deprecated aliases and are removed in the next minor release:

- `list_notebooks` -> `search_notebooks`. `limit` still works; `search` and `page` > 1 are refused (use `query` or `next_cursor`).
- `search_knowledge_base` -> `search_notebooks`. `query`, `limit` and `minSimilarity` still work.
- `publish_artifact` -> `publish_live_artifact`. `artifactId`, `visibility` and `title` still work.

Behaviour changes:

- `publish_artifact` / `publish_live_artifact` now publish **private** by default; pass `visibility: 'public'` to share. `publish_artifact` on an artifact that already has a page republishes your newest page for it in place, keeping its visibility unless you pass one; `publish_live_artifact` asks for that `page`.
- `send_message` takes `notebook_id` (`notebookId` still works over stdio), refuses `systemPrompt`, and returns a job after `wait_seconds` that `wait_for_job` waits on.
- `generate_image` requires `model`.
- `list_lakes` returns snake_case fields (`can_manage`, `access_reason`, `is_followed`) with `cursor` paging.
- The `b4m://notebook/{id}` resource now reads the notebook's latest turns as Markdown.
- A stored login that belongs to an administrator, or whose role the server does not report, gets read-only toolsets only (plus `stop_job` for its own jobs) and a stderr notice; pass `--api-key` or set `B4M_API_KEY` to use a scoped key.
- `--http` mode also hides tools outside the API key's scopes.

- Over stdio, a key holding any scope a tool's routes accept sees the tool (e.g. `send_message` with `ai:generate`, `search_notebooks` with `notebooks:write`, `list_lakes` with `datalake:query`), as the old CLI tools did.

`@bike4mind/mcp-server` adds stdio aliases that map old arguments, `stdioLegacyArgs`, `stdioAlternateScopes`, `hosted: false` for stdio-only tools, `readCaller` and `readOnlyToolsets`. `search_notebooks` takes `min_similarity`.
