# Bike4Mind CLI (`b4m`)

`b4m` is an interactive, terminal-based agent for Bike4Mind — chat, ReAct tool use, MCP integration, and session persistence, all from your shell. It can talk to **either** the hosted Bike4Mind service (using your account and purchased credits) **or** your own [self-hosted stack](./SELF_HOST.md) — you choose per environment and switch freely.

This is the task-oriented guide. For the exhaustive flag/command reference and the contributor workflow, see [`packages/cli/README.md`](./packages/cli/README.md).

## Contents

- [Install](#install)
- [Which backend am I talking to?](#which-backend-am-i-talking-to)
- [Using the hosted service (and your credits)](#using-the-hosted-service-and-your-credits)
- [Using your self-hosted stack](#using-your-self-hosted-stack)
- [Pointing at any deployment (AWS, staging, …)](#pointing-at-any-deployment-aws-staging-)
- [Switching between environments](#switching-between-environments)
- [Tool API keys & MCP servers](#tool-api-keys--mcp-servers)
- [Serve Bike4Mind as an MCP server (`b4m mcp serve`)](#serve-bike4mind-as-an-mcp-server-b4m-mcp-serve)
- [Headless / scripting mode](#headless--scripting-mode)
- [Troubleshooting](#troubleshooting)

## Install

Requires **Node.js 24+**.

```bash
npm install -g @bike4mind/cli      # install the `b4m` (and `bike4mind`) command
# or run without installing:
npx @bike4mind/cli
```

Verify:

```bash
b4m --version
b4m doctor        # checks Node, npm registry, ripgrep, and native modules
```

Building the CLI from a checkout instead? See [Development](./packages/cli/README.md#development) in the package README.

## Which backend am I talking to?

The active backend is shown in the startup banner (`🌍 API Environment: …`) and via `/api-info` inside a session. The CLI resolves it in this order:

1. A **custom URL** you set with `--api-url` / `/set-api` (self-hosted or any deployment).
2. Otherwise, a **build-time default** baked into the published binary. The upstream `@bike4mind/cli` bakes the hosted service; an [open-core fork](./CONTRIBUTING.md#the-openclosed-boundary) that publishes its own CLI without setting `B4M_DEFAULT_API_URL` ships without one.
3. Otherwise, when running **from source** (a `pnpm link --global` checkout or `pnpm dev` — no `dist/` built), the CLI defaults to the local dev server `http://localhost:3001`, since that's almost always what a contributor wants. Use `--prod` / `--api-url` to change it.
4. Otherwise (a published, unbranded fork with no baked default), the first `b4m` **prompts you to pick a backend** (hosted / local dev / custom URL) before signing in.

Auth tokens are cached **per environment**, so pointing at a new backend prompts a one-time `/login`, and switching back later reuses the cached session.

## Using the hosted service (and your credits)

```bash
b4m --prod        # select the hosted Bike4Mind service (remembered)
b4m               # subsequent runs reuse the last environment
```

On first run you'll be prompted to sign in via the OAuth device flow:

1. Run `b4m` (or `/login`).
2. Open the verification URL shown in the terminal.
3. Enter the user code to authorize the CLI — tokens are stored in `~/.bike4mind/config.json` (mode `0600`).

Usage draws down your account's **credits**. Check your balance any time:

```
/usage
```

Buy or top up credits from your account on the hosted web app; the CLI links you there when a session runs out.

## Using your self-hosted stack

If you run the open core with the [self-host quickstart](./SELF_HOST.md), the OAuth device-flow and chat APIs are served by your own `app` container — so `b4m` works against it with **no hosted account and no credits**. Everything stays on your hardware.

Assuming the default self-host setup (app on `http://localhost:3000`):

```bash
# 1. Point the CLI at your stack (clears any cached auth, then exits)
b4m --api-url http://localhost:3000

# 2. Start the CLI and sign in
b4m
#    → run /login, open the verification URL, and approve it.
#    → the sign-in email is caught by Mailpit at http://localhost:8025
#      (self-host uses one-time email codes; nothing leaves your machine).

# 3. Chat as usual. Confirm the target any time with:
/api-info
```

Notes for the self-host path:

- **Port.** The Docker stack serves the app on `3000` by default (`--dev` is a _different_ target — the dev server on `3001`). If you remapped the host port (`APP_HOST_PORT` in `.env.selfhost`), use that port in `--api-url`.
- **Models.** Only models for providers you configured a key for appear — or your local Ollama models. See [Local models with Ollama](./SELF_HOST.md#local-models-with-ollama-no-api-keys). To surface a host-native Ollama in the picker without editing config, launch with `b4m --ollama-host http://localhost:11434`.
- **Credits — you don't need them.** Self-host sets `B4M_SELF_HOST=true`, which defaults the **Enforce Credits** admin setting **off**, so usage is never metered: you don't grant yourself credits or top up (`/usage` just shows enforcement is disabled). Your only cost is your own LLM provider bill. An admin _can_ turn on **Enforce Credits** (Admin → Settings → Credits) if you want to meter users on your instance.
- **Streaming.** The self-host stack includes the realtime WebSocket gateway (the `ws` and `subscriber-fanout` services), so chat replies stream token-by-token and live document updates arrive without a refresh - the same experience as the hosted app, with no AWS API Gateway. See [what you get](./SELF_HOST.md#what-you-get-and-dont).

## Pointing at any deployment (AWS, staging, …)

`--api-url` accepts any reachable Bike4Mind URL — a cloud deployment, a staging box, a teammate's tunnel:

```bash
b4m --api-url https://app.your-company.example.com
b4m --reset-api      # go back to the built-in default
```

## Switching between environments

| Action                     | Command                                              |
| -------------------------- | ---------------------------------------------------- |
| Hosted production          | `b4m --prod`                                         |
| Local dev server (`:3001`) | `b4m --dev` (alias `--local`)                        |
| Self-host / custom URL     | `b4m --api-url <url>` or in-session `/set-api <url>` |
| Reset to default           | `b4m --reset-api` or `/reset-api`                    |
| Show current target        | `/api-info`                                          |

Each environment keeps its **own cached login**, so hopping between your hosted account and your self-hosted stack does not force repeated re-authentication. A bare `b4m` always reopens whichever environment you last selected.

## Tool API keys & MCP servers

Some built-in tools (weather, web search, deep research) need provider keys, and you can attach MCP servers for extra capabilities. Both are configured in `~/.bike4mind/config.json` (or, for MCP, via `b4m mcp add …`). See:

- [Tool API keys](./packages/cli/README.md#tool-api-keys)
- [MCP servers](./packages/cli/README.md#optional-mcp-servers)

## Serve Bike4Mind as an MCP server (`b4m mcp serve`)

`b4m mcp serve` turns your Bike4Mind backend into a [Model Context Protocol](https://modelcontextprotocol.io) server, so any MCP client (Claude Desktop, editors, other agents) can drive your notebooks, chat, and files, use your Briefcase prompts, and read websites with Bob. This is the opposite direction from `b4m mcp add`, which attaches external MCP servers _into_ the CLI.

### Tools, resources and prompts

The server is built on `@bike4mind/mcp-server`, the package behind the hosted `/api/mcp` endpoint, so both offer the
same core tools. They come in toolsets. `--toolsets` picks them as a comma-separated list of ids, `all` or `default`;
leave it out for the default set. An unknown id is an error, printed to stderr before the server starts. `jobs`
(`wait_for_job`, `stop_job`) is always on. See the [package README](./b4m-core/mcp-server/README.md#toolsets) for every
toolset and its tools. The CLI's own tools below (and the solver, manifest and local model tools) belong to no toolset
yet: they are served only when the selection covers the default set (no `--toolsets`, `default` or `all`), so naming
specific toolsets narrows the whole list. `--local` takes no `--toolsets`.

These tools moved from the CLI to the package. The old names still work over stdio as deprecated aliases, and are
removed in the next minor release:

| Old CLI tool            | Now                                          | Change                                                                                                                                 |
| ----------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `list_notebooks`        | `search_notebooks` (alias kept)              | `limit` still works. `search` and `page` > 1 are refused: use `search_notebooks` with `query` (spends credits) or `next_cursor`        |
| `search_knowledge_base` | `search_notebooks` (alias kept)              | `query`, `limit` and `minSimilarity` still work (`min_similarity` on `search_notebooks`)                                               |
| `publish_artifact`      | `publish_live_artifact` (alias kept)         | `artifactId`, `visibility` and `title` still work. A first publish is now **private**; a second republishes your newest page for it in place |
| `send_message`          | same name, package version                   | `notebook_id` (`notebookId` still works over stdio); `systemPrompt` is refused; returns a job after `wait_seconds` (default 20)       |
| `generate_image`        | same name, package version                   | `model` is required                                                                                                                    |
| `list_lakes`            | same name, package version                   | snake_case output (`can_manage`, `access_reason`, `is_followed`), `cursor` paging; `public_lakes` still works                          |

A stored login (`b4m login`, no API key) that belongs to an administrator gets the read-only toolsets only (`about`,
`account`, `lakes`, `notebooks`, plus `jobs`, whose `stop_job` stops your own jobs) and none of the CLI tools below, and the server says so on stderr. The same
holds when the server cannot tell whether the login is an administrator. Pass `--api-key` or set `B4M_API_KEY` to use a
scoped key instead.

The CLI's own tools:

| Tool                    | Does                                                                                                                                                                                                             | Scope                                                      |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `get_notebook`          | Fetch one notebook by id                                                                                                                                                                                         | `notebooks:read`                                           |
| `create_notebook`       | Create a notebook (optionally in a project, or grounded in a data lake via `dataLakeId`)                                                                                                                         | `notebooks:write`                                          |
| `rename_notebook`       | Rename a notebook                                                                                                                                                                                                | `notebooks:write`                                          |
| `clone_notebook`        | Clone a notebook into a new one (rate-limited to 10 per minute)                                                                                                                                                  | `notebooks:write`                                          |
| `delete_notebook`       | Permanently delete a notebook; requires `confirm: true`                                                                                                                                                          | `notebooks:write`                                          |
| `list_projects`         | List the projects you can access, including shared ones                                                                                                                                                          | `projects:read`                                            |
| `get_project`           | Fetch one project by id                                                                                                                                                                                          | `projects:read`                                            |
| `create_project`        | Create a project (`name` and `description` required; optional `sessionIds`/`fileIds`); pass its id as `projectId` to `create_notebook`                                                                           | `projects:write`                                           |
| `list_files`            | Search your files                                                                                                                                                                                                | `files:read`                                               |
| `get_file`              | File metadata plus a signed download URL                                                                                                                                                                         | `files:read`                                               |
| `upload_file`           | Upload a local regular file (`path`) or named base64 bytes (`base64`, `name`), optionally into `projectId`; returns the file ID with pending ingestion                                                           | `files:write` (+ `projects:write` for project association) |
| `generate_sound_effect` | Generate a sound effect from a text description                                                                                                                                                                  | `ai:generate`                                              |
| `text_to_speech`        | Synthesize speech from text; return a saved file URL or inline audio                                                                                                                                             | `ai:generate`                                              |
| `create_artifact`       | Create a private artifact (`type`, `title`, `content` required; optional `description`, `notebookId`, `projectId`, `tags`); a written document goes in `type: 'html'`                                            | `notebooks:write`                                          |
| `bob_read_site`         | Have Bob read a site and wait for the report (Markdown, in-app and published links); spends the key owner's credits and publishes the report                                                                     | `bob:run`                                                  |
| `bob_compare_sites`     | Have Bob read your site and another side by side; returns the summary and each side's links (`includeReports` adds both reports). Spends two runs' credits                                                       | `bob:run`                                                  |
| `bob_recheck`           | Re-scan one check of a Bob report (`runId`, `checkId`) against the live site; costs no credits and adds the reading to that report                                                                               | `bob:run`                                                  |
| `get_bob_report`        | Fetch one Bob run: its status, its progress while reading, and the report once it is ready                                                                                                                       | `bob:read`                                                 |
| `get_bob_comparison`    | Fetch one Bob comparison: its status, the summary and each side's status and links                                                                                                                               | `bob:read`                                                 |
| `list_bob_reports`      | List your recent finished Bob runs and comparisons, newest first, each with its `kind` and in-app `appUrl`                                                                                                       | `bob:read`                                                 |
| `bob_runs_left`         | The Bob runs you can start now, when the next one frees up, and whether credits cover a full read                                                                                                                | `bob:read`                                                 |
| `list_functions`        | List your live functions, each with its id, slug, `input_schema` (number fields name their `unit`), and `output_schema` (cursor-paged via `next_cursor`)                                                         | `functions:invoke`                                         |
| `call_function`         | Call a live function by id or slug with `input`; returns its `output` and the `stamp` naming the pin, code hash, input hash, runtime, and packages it ran on                                                     | `functions:invoke`                                         |

`upload_file` accepts exactly one source: `{ path: "/path/to/report.pdf" }` or `{ base64: "YWJj", name: "note.txt" }`. The local/decoded limit is 100 MiB. Local hidden files, hidden directories and links into them are refused. Add `projectId` to associate the uploaded file with a project. If association fails, the error includes the retained file ID; retry association instead of uploading a duplicate. Ingestion continues asynchronously after success.

`text_to_speech` accepts `text` and optional provider, voice, model, format, and voice settings. It uses the scoped `/api/ai/tts` route and spends generation credits. Set `preview: true` to skip saving a copy. The result takes one of three shapes:

- **Saved with a URL** - `saved: true` and `file: { id, fileUrl }`, the signed download URL.
- **Inline audio** - an MCP audio block plus metadata. If a copy was saved but no URL could be signed, the metadata reports `saved: true` and `file: { id }`; if no copy was saved, it reports `saved: false` and, when the route says why (e.g. a full storage quota versus `preview: true`), a `saveSkippedReason`.
- **Too large to inline** - no audio block; a time-limited `url` to the audio and its `byteLength`, plus `saved` and `file` describing any saved copy (`saved: false` when none was kept, e.g. with `preview: true`).

`generate_sound_effect` returns the same three shapes.

`create_artifact` returns `{ id, type, title, version, notebookId, projectId, createdAt }`; pass the `id` as `artifact_id` to `publish_live_artifact` to share it.

The `bob_*` tools read websites with Bob, where a panel of synthetic personas reads a site and reports where visitors get lost. The instance must serve Bob. Unlike most tools here, Bob's routes enforce their scopes: `bob:read` reads the key owner's runs, comparisons, recent reports and runs left, and `bob:run` starts a read, a comparison or a re-check and can read them back too. A 403 names the scope to grant.

- **Spending and publishing** - `bob_read_site` and `bob_compare_sites` bill the key owner, as a run started in the app does, and publish each report as them. `organizationId` picks the account that pays: an organization id, or `null` for the personal account; omit it for the home organization. A comparison counts as two runs.
- **Waiting** - both wait up to `waitSeconds` (default 600, at most 900; a read takes about 1 to 5 minutes). For a `progressToken` they send progress on every poll, with Bob's count of done and total in the message. When the wait runs out, the result is not an error: it carries the `runId` (or `comparisonId`) and a note, and `get_bob_report` (or `get_bob_comparison`) reads it back later. Cancelling the call stops the waiting, not Bob's read.
- **Results** - the result is a JSON summary (`status`, `appUrl`, `publishedUrl`, `visibility`, and the run's `error` when it failed) followed by the report as its own Markdown text block. Links are the API base URL plus the paths Bob returns. A failed read is an error carrying Bob's reason; a comparison fails only when neither site could be read.
- **Refusals** - a refused start (the daily limit, credits) is an error in Bob's own words. `bob_recheck` costs no credits and publishes nothing new: it adds the reading to the existing report. It is rate-limited per run and per check, and a refusal says how long to wait. `checkId` is the id the report shows in backticks beside each check.

`list_functions` and `call_function` use the public functions API, so the key needs `functions:invoke` (the Functions access level when you create a key in the API tab; such a key holds no other scope). The two tools are listed at startup like every other tool, and the functions themselves are listed by `list_functions` when it is called, so a function promoted while the server runs is callable right away. A `list_functions` page holds at most 8 functions, and a result over 2 MiB comes back as an `output_too_large` error. Each refusal comes back as an error result that says what to do: a missing scope, a function that is not live, an input field that does not fit (named), the rate limit (with when to retry), a function runtime that is missing or did not answer (try again in a minute), and a call that ran past its time limit. An error result for a call that ran carries the server's `stamp` in `_meta`.

It also exposes four resource templates. `b4m://notebook/{id}` comes from the package and reads the latest turns of a notebook as Markdown; the other three list and read `application/json`:

| Resource              | Lists / reads                              | Scope            |
| --------------------- | ------------------------------------------ | ---------------- |
| `b4m://notebook/{id}` | Your notebooks' latest turns, as Markdown  | `notebooks:read` |
| `b4m://file/{id}`     | File metadata plus a signed download URL   | `files:read`     |
| `b4m://project/{id}`  | Your projects                              | `projects:read`  |
| `b4m://artifact/{id}` | Artifact metadata plus its current content | none (see below) |

Alongside those, `b4m://agent-quest` is a single fixed-URI resource (nothing to list) holding the manifest for **The Open Door**, the onboarding quest for agents. It is the one resource that needs no credentials and makes no API call - the document is served straight from the CLI, because completing the quest is how an agent earns a key in the first place. The same manifest is published over plain HTTP at `/api/agent-quest/manifest`, and each of its steps carries a `status`: only an `available` step has an `endpoint` to call.

For a lake-grounded answer, chain `list_lakes` -> `create_notebook { dataLakeId }` -> `send_message { notebook_id }`, then `wait_for_job` if the reply is not back yet. Unlike most tools here, the data-lake routes do enforce their scopes, the instance must have data lakes enabled, and a key used with a lake must be bound to it.

Resource _listing_ is capped at 100 entries per template and takes no paging arguments. A listing that fails (for example, a key without `projects:read`) degrades to an empty list for that template only, so the other three still enumerate. Because an empty list can therefore also mean an auth failure and not just an empty account, the underlying error is written to the server's stderr; under stdio transport your MCP host captures that stream (for example Claude Desktop's `~/Library/Logs/Claude/mcp-server-*.log`), so check it there if a resource picker comes back unexpectedly empty. There is no `artifacts:*` API-key scope, so an artifact 403 carries no scope recommendation.

It also serves your **Briefcase** prompt catalog as MCP prompts, so a client's prompt picker (for example Claude Desktop's) offers the same one-click prompts as the in-app launcher. Each prompt is named by its id and titled by its display name. A `prompts/get` resolves the template's `{{placeholders}}`: the clock keys (`currentDate`, `currentTime`, `currentDateTime`, `currentYear`) are filled in automatically, and `userName`, `userEmail`, `userRole` and `organization` are optional arguments you supply. A placeholder left unsupplied stays as written. The instance must have the **Enable Briefcase** admin setting on (off by default). With it off, or on any other listing failure, the prompt list comes back empty and the error goes to stderr, the same as resources do. An API key sees the shared system prompts only. Your personal prompts are listed only under `b4m login`. Because a login caller's catalog fetch is a CSRF-protected POST, the origin of the endpoint the CLI resolves (see Auth and endpoint below) must equal the instance's `APP_URL`; if they differ (a split-origin deployment), a login caller's prompt list comes back empty, while API-key callers are CSRF-exempt and unaffected. A prompt that the app runs with specific tools (web search, say) arrives as plain text; your MCP client runs it with whatever tools it has.

The **Scope** column in both tables is the _recommended_ key configuration for that tool or resource, not a per-route hard gate: most of these routes do not enforce scopes, so a real 403 can also mean a CASL authorization denial or a suspended account, not just a missing scope. The Bob tools and the data-lake routes are the exceptions: they do enforce theirs.

### Auth and endpoint

Over stdio only, when your account is entitled to the premium optimization feature and the key carries both of its read and compute scopes, the server also offers two solver tools: one lists the runnable problem families, solvers and limits, and one runs a free, bounded classical solver race. With an API key, the CLI first reads that key's own scopes (it can list its owner's keys) and offers the tools only when it holds both; a failed lookup also leaves them unlisted. The solve input schema is fetched from your instance once at startup (a 5 second discovery budget; any failure leaves the tools unlisted), so restart the session to pick up changes to its family ids, solver ids or limits; the listing tool fetches the current catalog on every call. No paid compute is exposed, and HTTP mode never offers them.

If the solver tools are missing, check the account entitlement, both key scopes and API connectivity, then restart the MCP session. A failed discovery keeps them hidden for that session, even if connectivity recovers.

Listing the regular tools needs no credentials; tool _calls_ hit the API and authenticate. Precedence:

- **Auth**: `--api-key` > `B4M_API_KEY` env var > the CLI's stored login (`b4m login`).
- **Endpoint**: `B4M_API_URL` env var > `--api-url` > the CLI's configured backend.

Create a key in the app under **Settings > API Keys** with the scopes for the tools you plan to use (keys start `b4m_live_`). Prefer `B4M_API_KEY` over `--api-key`: a flag value is visible in process listings (`ps`), an env var is not.

### Transports

- **stdio (default)**: `b4m mcp serve`. For local clients like Claude Desktop that spawn the process and speak JSON-RPC over stdin/stdout.
- **streamable HTTP**: `b4m mcp serve --http --port 7000`. A stateless endpoint at `http://127.0.0.1:<port>/mcp` for clients that connect over HTTP.

HTTP mode binds **loopback only** (`127.0.0.1`) and requires an `Authorization: Bearer <token>` header on every request. The token is `--token`, else `B4M_MCP_TOKEN`, else generated at startup and printed to stderr. There is no flag to change the bind address. Only the `/mcp` path is served (any other path is a 404).

### Local model tools only (`--local`)

`b4m mcp serve --local` serves only the local model tools (`models_list`, `models_search`, `models_pull`, `models_remove`) and needs no Bike4Mind backend, key or login: they talk to your local Ollama, the Ollama registry and Hugging Face. It ignores any configured endpoint and offers none of the tools, resources or prompts above, and says so in one line on stderr. It is stdio only; `--local` with `--http` is an error, and so is `--local` with `--dev` or `--prod`. Only after `b4m mcp serve` is `--local` this command's own flag; anywhere else, including `b4m --local mcp serve`, it is the `--dev` alias and changes the CLI's saved backend. Without `--local`, `b4m mcp serve` still exits with `No API endpoint configured` when no backend is set.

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

Restart Claude Desktop and the Bike4Mind tools appear in its tools menu. For the local model tools alone, use `"args": ["mcp", "serve", "--local"]` and no Bike4Mind `env`.

## Headless / scripting mode

Run a single query non-interactively — useful in scripts and CI:

```bash
b4m -p "Summarize CHANGELOG.md" --output-format text
b4m -p "List the top 3 risks" --output-format json
b4m -p "…" --output-format stream-json    # NDJSON of thoughts/actions/observations
```

Add `--dangerously-skip-permissions` to auto-approve tool prompts in an unattended run (use with care). Headless mode honors the same environment selection as interactive mode.

## Troubleshooting

- **Prompted to pick a backend / banner says `Unconfigured`** — you're on a published fork build with no baked default. Choose one at the prompt, or point it directly: `b4m --api-url <url>` (or `--prod` on the upstream build). A source/linked checkout doesn't hit this — it defaults to the local dev server.
- **Can't reach a self-hosted stack** — confirm the app is up (`curl -s -o /dev/null -w '%{http_code}\n' localhost:3000` → `200`) and that you used the right host port. See [self-host troubleshooting](./SELF_HOST.md#troubleshooting).
- **No sign-in code (self-host)** — the code is emailed to Mailpit, not your inbox. Read it at `http://localhost:8025`.
- **Auth seems stuck after switching backends** — `--api-url` / `--reset-api` clear tokens for you; if needed, `/logout` then `/login`.
- **Empty model picker** — no provider key and no local model on that backend. For self-host, set a key in `.env.selfhost` or enable Ollama, then restart the stack.
- **Native-module errors on install** (`better-sqlite3`, `sharp`) — see [Build Requirements](./packages/cli/README.md#build-requirements).
- **Deeper diagnosis** — run `b4m --verbose` (or `b4m doctor`); every session also writes a debug log to `~/.bike4mind/debug/`.

---

Need help? Ask in [Discussions](https://github.com/bike4mind/bike4mind/discussions).
