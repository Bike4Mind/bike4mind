---
title: Serve Bike4Mind as an MCP server
description: Run b4m mcp serve to expose your Bike4Mind notebooks, files, projects and local model tools to any MCP client over stdio or HTTP.
sidebar_position: 14
---

# Serve Bike4Mind as an MCP server

`b4m mcp serve` turns your Bike4Mind backend into a [Model Context Protocol](https://modelcontextprotocol.io) server, so any MCP client (Claude Desktop, an editor, another agent) can work with your notebooks, files and projects. It is the opposite direction from `b4m mcp add`, which attaches external MCP servers into the CLI. See [MCP integration](./mcp-integration.md) for that.

## Run the server

```bash
b4m mcp serve                        # stdio (default), for clients that spawn the process
b4m mcp serve --http --port 7000     # stateless streamable HTTP at http://127.0.0.1:7000/mcp
b4m mcp serve --local                # stdio, local model tools only; no backend needed
b4m mcp serve --toolsets all         # every toolset
```

| Flag | Meaning |
|------|---------|
| `--http` | Serve over streamable HTTP instead of stdio. |
| `--port <n>` | Port for `--http`. Default `7000`. |
| `--token <token>` | Bearer token required by `--http`. Overrides `B4M_MCP_TOKEN`. |
| `--api-key <key>` | Bike4Mind API key. Overrides `B4M_API_KEY` and the stored login. |
| `--api-url <url>` | Bike4Mind API URL. Overrides the configured backend. |
| `--toolsets <list>` | Comma-separated toolset ids, `all` or `default`. An unknown id is an error printed before the server starts. |
| `--local` | Serve only the local model tools. See [Local model tools only](#local-model-tools-only). |

## Transports

- **stdio (default).** For local clients such as Claude Desktop that spawn the process and speak JSON-RPC over stdin and stdout. The server keeps stdout for protocol frames and sends all other output to stderr.
- **Streamable HTTP.** `--http` serves a stateless endpoint at `http://127.0.0.1:<port>/mcp`. It binds to loopback only, there is no flag to change that, and any other path returns 404. Every request needs an `Authorization: Bearer <token>` header. The token is `--token`, else `B4M_MCP_TOKEN`, else one generated at startup and printed to stderr.

The local model tools are offered over stdio only.

## Authentication and endpoint

Listing the regular tools needs no credentials. Tool calls reach the API and authenticate.

- **Auth:** `--api-key`, then the `B4M_API_KEY` environment variable, then the stored login from `/login`.
- **Endpoint:** the `B4M_API_URL` environment variable, then `--api-url`, then the CLI's configured backend. With none of these, the server exits with `No API endpoint configured`.

Prefer `B4M_API_KEY` over `--api-key`: a flag value shows up in process listings, an environment variable does not. Create a key with the scopes for the tools you plan to use: in the app, open the profile menu, then select **More > API Keys**.

A stored login that belongs to an administrator, or whose role the server cannot read, gets read-only toolsets only, and none of the CLI's own tools below. The server says so on stderr:

```text
Signed in as an administrator (or the role could not be read): serving read-only tools only, plus stop_job for your own jobs. Pass --api-key or set B4M_API_KEY to use a scoped key instead.
```

## Toolsets and tools

The server is built on the `@bike4mind/mcp-server` package, which also backs the hosted `/api/mcp` endpoint. Its tools come in toolsets: `about`, `account`, `jobs`, `lakes`, `live_artifacts`, `notebooks`, `generate`, `chat` and `skills`. `--toolsets` picks them; leave it out for the default set. `jobs` (`wait_for_job`, `stop_job`) is always on. Tools that need a scope are listed only to keys that hold it.

The CLI adds its own tools. They belong to no toolset: they are served only when your selection covers the default set (no `--toolsets`, `default` or `all`), so naming specific toolsets narrows the whole list.

| Tools | What they do | Scope |
|-------|--------------|-------|
| `get_notebook` | Fetch one notebook. | `notebooks:read` |
| `create_notebook`, `rename_notebook`, `clone_notebook` | Create, rename and clone notebooks. `create_notebook` can place the notebook in a project (`projectId`) or ground it in a data lake (`dataLakeId`). | `notebooks:write` |
| `delete_notebook` | Permanently delete a notebook. Requires `confirm: true`. | `notebooks:write` |
| `list_projects`, `get_project` | List and fetch projects, including shared ones. | `projects:read` |
| `create_project` | Create a project. | `projects:write` |
| `list_files`, `get_file` | Search files; fetch metadata with a signed download URL. | `files:read` |
| `upload_file` | Upload a local file (`path`) or base64 bytes (`base64` and `name`), optionally into `projectId`. Files over 100 MiB and hidden files are refused. | `files:write` (plus `projects:write` with `projectId`) |
| `generate_sound_effect`, `text_to_speech` | Generate audio. Spends credits. | `ai:generate` |
| `create_artifact` | Create a private artifact. Pass its id to `publish_live_artifact` to share it. | `notebooks:write` |
| `bob_read_site`, `bob_compare_sites`, `bob_recheck` | Have Bob read a website, compare two sites, or re-scan one check of a report. Reads spend the key owner's credits and publish the report. | `bob:run` |
| `get_bob_report`, `get_bob_comparison`, `list_bob_reports`, `bob_runs_left` | Read Bob runs, comparisons, recent reports and runs left. | `bob:read` |
| `discover_lakes` | Find public data lakes. | `datalake:read` |
| `follow_lake`, `unfollow_lake` | Follow or unfollow a public data lake. | `datalake:write` |
| `list_research_configs`, `get_research_run`, `list_research_runs`, `list_research_proposals`, `get_lake_config_history` | Read lake research setup and results. | `datalake:read` |
| `create_research_config`, `update_research_config`, `move_research_site`, `delete_research_config`, `run_research`, `decide_research_proposal`, `undo_lake_change` | Change lake research setup and run it. | `datalake:write` |
| `list_functions`, `call_function` | List your live functions and call one by id or slug. | `functions:invoke` |

The table is not exhaustive. Over stdio, `optihashi_solvers` and `optihashi_solve` (list solvers, race them on an optimization problem; free, no credits) appear when the key holds `optihashi:read` and `optihashi:compute` and the account has the feature, and further tools can appear depending on the account.

The scope column is the recommended key configuration. A key that holds a broader scope for the same area also lists the tool (for example `notebooks:write` admits `notebooks:read` tools, and `bob:run` admits `bob:read` tools).

The `bob_*` tools wait up to `waitSeconds` (default 600, at most 900). If Bob is still reading, the result carries a run id to pass to `get_bob_report` or `get_bob_comparison` later.

Over stdio, the server also offers the [local model tools](./model-commands.md) (`models_list`, `models_search`, `models_pull`, `models_remove`) when the CLI's own tools are served.

### Deprecated tool names

These former CLI tool names still work over stdio as aliases of package tools:

| Old name | Use instead |
|----------|-------------|
| `list_notebooks` | `search_notebooks` (`search` and `page` above 1 are refused) |
| `search_knowledge_base` | `search_notebooks` (`minSimilarity` is `min_similarity`) |
| `publish_artifact` | `publish_live_artifact` |

## Resources and prompts

| Resource | Contents | Scope |
|----------|----------|-------|
| `b4m://notebook/{id}` | The latest turns of a notebook, as Markdown. | `notebooks:read` |
| `b4m://file/{id}` | File metadata plus a signed download URL, as JSON. | `files:read` |
| `b4m://project/{id}` | A project, as JSON. | `projects:read` |
| `b4m://artifact/{id}` | Artifact metadata plus its current content, as JSON. | none |
| `b4m://agent-quest` | A fixed resource holding the onboarding manifest for agents. It needs no credentials and makes no API call. | none |

Listing a resource template returns at most 100 entries and takes no paging arguments. If a listing fails (for example, the key lacks the scope), that template lists as empty and the others still list.

The server also offers your Briefcase prompts as MCP prompts, named by prompt id and titled by display name, so a client's prompt picker shows the same prompts as the app. The list is empty when the Briefcase is unavailable. The optional prompt arguments are `userName`, `userEmail`, `userRole` and `organization`; the clock placeholders (`currentDate`, `currentTime`, `currentDateTime`, `currentYear`) are filled in when the prompt is fetched.

## Local model tools only

`b4m mcp serve --local` serves only `models_list`, `models_search`, `models_pull` and `models_remove`. It needs no Bike4Mind backend, key or login, and it prints one line to stderr saying so. It is stdio only: `--http` and `--toolsets` with `--local` are errors, as are `--dev` and `--prod`. Placed after `serve`, `--local` is serve's own flag; placed before it (`b4m --local mcp serve`) it is the `--dev` alias. See [Model commands](./model-commands.md).

## Connect a client

### Claude Desktop

Add the server to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "bike4mind": {
      "command": "b4m",
      "args": ["mcp", "serve"],
      "env": {
        "B4M_API_KEY": "b4m_live_xxx",
        "B4M_API_URL": "https://app.your-company.example.com"
      }
    }
  }
}
```

Restart Claude Desktop and the tools appear in its tools menu. For the local model tools alone, use `"args": ["mcp", "serve", "--local"]` and drop the `env` block.

### An HTTP client

Start `b4m mcp serve --http --port 7000` with a fixed `B4M_MCP_TOKEN`, then point the client at it:

```json
{
  "mcpServers": {
    "bike4mind": {
      "type": "http",
      "url": "http://127.0.0.1:7000/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

## Next steps

- [MCP integration](./mcp-integration.md): attach external MCP servers to the CLI.
- [Model commands](./model-commands.md): the local model tools behind `--local`.
- [Commands](./commands.md): the full command reference.
