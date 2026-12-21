# @bike4mind/mcp-server

The Bike4Mind MCP tool framework, shared by the stdio server (`b4m mcp serve`) and the hosted `/mcp` route. It does no
I/O of its own: everything transport-specific arrives through the `ToolContext`.

```ts
import { registerBike4MindTools, createFetchBlobs, createStdioTransport, parseToolsets } from '@bike4mind/mcp-server';

registerBike4MindTools(server, {
  transport: createStdioTransport({ baseUrl, apiKey }),
  blobs: createFetchBlobs({ baseUrl, allowedOrigins: [storageOrigin] }), // signed-URL GET/PUT, host-checked
  kind: 'stdio', // or 'http'
  scopes: 'all', // the key's scopes, or 'all' when unknown / keyless
  exposureCeiling: keyExposureCeiling, // omit when absent or unknown; publish services enforce the key's policy
  credentialExpiresAt: null, // ISO 8601, null = never expires; omit when unknown
  toolsets: parseToolsets(process.env.TOOLSETS), // `?toolsets=` / `--toolsets`
  waitBudgetSeconds: 900,
  baseUrl,
});
```

Tools are filtered by toolset and scope **before** registration, so listing is deterministic and needs no network. A key cannot see what it is missing from the listing; `whoami` (the `account` toolset, with `get_usage` for credit spend under `me:read`) reports the tools hidden from it and the scope each needs.

## Adding a tool

1. Declare it with `defineTool` in `src/toolsets/<toolset>/`. The four annotation hints are required.
2. Reach the API only through `ctx.transport.call(operation, ...)`. Add the route to `OPERATIONS`; a route with a
   contract in `@bike4mind/sdk` sets `sdkOperationId`, any other route is built by `buildGuardedUrl`.
3. Validate ids with the validators in `src/ids.ts` before any transport call.
4. Add the tool to `ALL_TOOLS` in `src/register.ts`. A new toolset also needs an entry in `TOOLSETS`.

`OPERATIONS` is the whole set of routes a tool can reach. `apps/client/server/__tests__/mcpOperationScopeGate.test.ts`
sends each entry through its route's real middleware chain with an MCP key, so a new entry must name a contract route
that declares a scope an MCP key can hold (`MCP_API_KEY_SCOPES`). An exception goes in that test's ledger with a reason.

`src/registry.rules.test.ts` runs `checkToolDesign` over every registered tool, so a tool that breaks a rule fails the
build. The rules: `verb_noun` snake_case name, a title, all four hints, an `outputSchema`, a description of 600
characters or fewer, no `confirm` input (confirmation is a `needs_confirmation` result), list tools take `limit`
(default 20) and `cursor`, and a tool that returns `untrusted_*` fields says they are data, not instructions.

## Toolsets

| Toolset            | Tools                                                                 | Scope                             |
| ------------------ | --------------------------------------------------------------------- | --------------------------------- |
| `about`            | `about_bike4mind`, `list_public_models`, `whats_new`                  | none                              |
| `jobs` (always on) | `wait_for_job`, `stop_job`                                            | none                              |
| `lakes`            | `list_lakes`, `search_lakes`                                          | `datalake:read`, `datalake:query` |
| `notebooks`        | `search_notebooks`, `read_notebook`, `list_artifacts`, `get_artifact` | `notebooks:read`                  |
| `search_fetch`     | `search`, `fetch`                                                     | `notebooks:read`                  |
| `skills`           | `list_skills`, `get_skill`, `update_skill`, `submit_skill_version`    | `skills:write`                    |

All six are in the default set. `search_lakes`, `search_notebooks` with a query, and `search` spend credits.

`search` and `fetch` are the two-tool shape ChatGPT connectors and deep research call: `search` answers
`{ results: [{ id, title, url }] }` over notebooks and artifacts, `fetch` takes one of those ids and answers
`{ id, title, text, url, metadata }`. Both return that bare JSON, not the `{ status, result }` envelope.

The opt-in toolsets (`OPT_IN_TOOLSETS`) are enabled only when named in `?toolsets=` / `--toolsets`, or with `all`;
`default` leaves them off. `whoami` lists the ones a connection has not enabled under `available_toolsets`.

| Toolset           | Tools                                                                                                                                                                                                                                                                                       | Scope                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `create`          | `edit_image`, `text_to_speech`, `generate_sound_effect`                                                                                                                                                                                                                                     | `ai:generate`                                                                                    |
| `artifacts_write` | `create_artifact`, `update_artifact`                                                                                                                                                                                                                                                        | `notebooks:write`                                                                                |
| `notebook_admin`  | `get_notebook`, `create_notebook`, `rename_notebook`, `clone_notebook`, `delete_notebook` (MCP key: asks the owner first; connector: refused)                                                                                                                                               | `notebooks:read` (`get_notebook`), `notebooks:write`                                             |
| `files`           | `list_files`, `get_file`, `read_file`, `upload_file`, `add_to_lake` (MCP key: a lake others read asks the owner first; connector: refused there)                                                                                                                                              | `files:read`, `files:write` (upload), `datalake:write` (`add_to_lake`)                           |
| `projects`        | `list_projects`, `get_project`, `create_project`                                                                                                                                                                                                                                            | `projects:read`, `projects:write` (create)                                                       |
| `functions`       | `list_functions`, `get_function`, `call_function`                                                                                                                                                                                                                                           | `functions:invoke`                                                                               |
| `functions_author` | `create_function`, `list_my_functions`, `get_function_source`, `save_function_code`, `update_function`, `delete_function` (MCP key: asks the owner first; connector: refused), `set_function_examples`, `run_function_tests`, `pin_function_data`, `unpin_function_data`, `set_function_sources`, `promote_function`, `get_function_share`, `share_function`, `unshare_function`, `find_function_recipient` | `functions:author` |
| `research`        | `list_research_configs`, `create_research_config`, `update_research_config`, `move_research_site`, `delete_research_config`, `run_research`, `get_research_run`, `list_research_runs`, `list_research_proposals`, `decide_research_proposal`, `get_lake_config_history`, `undo_lake_change` | reads: `datalake:read`, `datalake:write` or `datalake:query`; changes and runs: `datalake:write` |
| `agents`          | `list_agents`, `run_agent` | `agents:read` to list; `ai:chat` (or `ai:generate`) to run |
| `bob`             | `bob_read_site`, `bob_compare_sites`, `bob_recheck`, `get_bob_report`, `get_bob_comparison`, `list_bob_reports`, `bob_runs_left` | `bob:read` (or `bob:run`) to read; `bob:run` to start |

`upload_file` and `get_file` hand back presigned URLs for the client to PUT to or fetch itself. `read_file` is the one
files tool that moves bytes: for a text-like type it fetches the first 256 KB through the BlobClient and returns them as
text, marked `truncated` when the file is longer; on hosted, `createHostedBlobs` admits the files storage's signing
origin for it. `text_to_speech` and `generate_sound_effect` answer synchronously and return the saved copy's URL; audio
that was not saved comes back as an MCP audio block.

`skills:write` is opt-in on an MCP key (`MCP_OPT_IN_API_KEY_SCOPES`): the skill routes accept no narrower scope, and
`submit_skill_version` sends a version to the Skill Market's scan and review, after which everyone the listing reaches
sees it. A first listing is published from the app; the toolset only submits new versions of an existing one. The
key's exposure ceiling applies on the server (apps/client/server/skills/exposureCeiling.ts): a skill shared or listed
beyond it answers 403 `exposure_ceiling_exceeded`, which `update_skill` and `submit_skill_version` report with the
ceiling and the audience. Nothing is held for confirmation.

The Bob operations are optional add-on routes: on hosted, the in-process transport resolves them through the generated
add-on route loaders and answers `501 <op> is not available on this server.` when the add-on is not installed. The
`bob` tools turn that 501 (or a bare 404 on stdio) into "Bob is not available on this server", so the toolset still
lists on every deployment.

A tool's `stdioAliases` are former names registered only when `kind` is `stdio`, with a "Deprecated: use <name>."
description, so configs written for the old CLI server keep working: `search_notebooks` carries `list_notebooks` and
`search_knowledge_base`, and `publish_live_artifact` carries `publish_artifact`. A string alias takes the tool's own
arguments; an object alias keeps its old input schema and maps old arguments onto the new ones (`mapArgs` may throw
to refuse one that has no safe equivalent), and its optional `handler` runs in place of the tool's where the old tool
behaved differently (`publish_artifact` republishes an artifact's existing page). `stdioLegacyArgs` does the same for
a tool that kept its old name: on stdio the old argument names are listed beside the new ones and mapped
(`send_message` maps `notebookId`, refuses `systemPrompt`). `alsoScopes` lists alternate route scopes accepted for tool
visibility on either transport, such as the research read scopes above. `stdioAlternateScopes` adds matches for stdio
clients only. A tool marked `hosted: false` is listed on stdio only.

`readCaller(transport)` reads the caller once from `GET /api/v1/me`: the key's scopes from the `X-Api-Key-Scopes`
header and, for a stored login, `is_admin`. `readOnlyToolsets()` lists the toolsets whose every tool is read-only.
The CLI uses both to serve an administrator's stored login read-only.

## Resources and prompts

`defineResource` and `definePrompt` declare a resource template or prompt with a `toolset` and `scope`, filtered exactly
like tools. Register them with `registerBike4MindResources(server, ctx)` and `registerBike4MindPrompts(server, ctx)`
beside `registerBike4MindTools`. The package ships `b4m://notebook/{id}` (the latest turns of a notebook as Markdown)
and the `continue-notebook` prompt.

## Jobs

Long-running work is an opaque `<kind>:<id>` string. `wait_for_job` and `stop_job` dispatch on the kind through
`src/jobs/registry.ts`. A tool that starts work polls it inline with `pollJobs` for up to its `wait_seconds` (capped
by the transport's wait budget) and returns the job only if it has not settled.

| Kind                            | Started by                                                                                  | Polls                                                | Stops                                                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `confirmation:<uuid>`           | a publish above the key's exposure ceiling, an unpublish, or an MCP key's `delete_notebook`, `delete_function`, `add_to_lake` to a shared lake or `run_agent` that needs outbound tools | `GET /api/v1/mcp-confirmations/{id}`                 | withdraws it                                                                                                                                 |
| `image_job:<id>`                | `generate_image`, `edit_image`                                                              | `GET /api/v1/image-jobs/{id}`                        | `POST .../cancel` requests a cancel (a render already finishing may still complete and be charged); a sync model's is refused once rendering |
| `chat_reply:<questId>`          | `send_message`                                                                              | `GET /api/v1/quests/{id}`                            | `POST /api/v1/quests/{id}/stop`                                                                                                              |
| `function_call:<callId>`        | `call_function` (always invoked async)                                                      | `GET /api/v1/functions/calls/{id}`                   | `POST .../cancel`                                                                                                                            |
| `research_run:<lakeId>.<runId>` | `run_research`                                                                              | `GET /api/v1/data-lakes/{id}/research/runs/{run_id}` | cannot be stopped; the run ends at its own limits                                                                                            |
| `agent_run:<executionId>` | `run_agent` | `GET /api/v1/agent-executions/{id}` | `POST .../cancel`; a run mid-iteration stops at the end of it |
| `lake_file:<lakeId>.<fileId>` | `add_to_lake`, when ingest outlasts its wait, or an approved `add_to_lake` confirmation (as `next_job`) | `GET /api/v1/data-lakes/{id}/files/{file_id}` | cannot be stopped; ingest ends on its own |
| `bob_run:<runId>` | `bob_read_site` | `GET /api/premium-bob/bob-run?id=&view=agent` | cannot be stopped; the read ends on its own |
| `bob_compare:<comparisonId>` | `bob_compare_sites` | `GET /api/premium-bob/bob-compare?id=&view=agent` | cannot be stopped; the read ends on its own |

`poll` returns `failed` only for a definitive answer and throws on a transient one (408, 425, 429, 5xx), so the job
stays pending.

### MCP Tasks (protocol 2026-07-28)

`createJobTasksExtension(ctx)` (`src/jobs/tasks.ts`) serves jobs through the
[`io.modelcontextprotocol/tasks`](https://modelcontextprotocol.github.io/ext-tasks/) extension on the hosted
2026-07-28 endpoint. When a client declares the extension and a tool returns a pending job, one bounded status
read confirms the job and its timestamps. The task id is the existing job string. If the read cannot confirm them,
the tool returns its ordinary job envelope. A `needs_confirmation` result keeps its envelope so the model can
relay the `confirm_url`.

Clients declare the extension on `tasks/get` and `tasks/cancel` as well. Polling reads the job's stored lifecycle
timestamps. A cancelled job reports `cancelled`; other settled jobs carry the tool's own result as `completed`,
including tool errors. A successful cancellation request is acknowledged even when the job had already finished.
A refusal from the job is `-32602`; a timeout or upstream failure during cancellation is `-32603`.

The `generate` and `chat` toolsets are on by default but listed only to keys holding `ai:generate` or `ai:chat`,
scopes an MCP key gets only when its minter opts in. On either transport, a `send_message` turn may name only a
notebook the key's owner owns, and runs without web, research, blog, delegation, auto-offered or user-connected
tools, and without the media-generation tools unless the key also holds `ai:generate`. Stdio starts the turn with
`POST /api/v1/turns` (and `GET /api/v1/client-config` to pick a model when none is given); hosted runs the chat turn
route in process. Both routes share one MCP-key policy (`apps/client/server/chatCompletion/turns/turnPolicy.ts`).

`run_agent` follows the same rule through `apps/client/server/services/publish/agentRunConfirmation.ts`: an MCP-key
run is denied the outbound tools and runs without user integrations. Naming outbound tools in `allowed_tools` holds the
run as a `startAgentExecution` confirmation; once the owner approves, the run starts with only those tools allowed and
the confirmation result names it as `next_job`. A run that calls a denied tool fails, naming the tool.

## Prompts and resources

`registerBike4MindPrompts(server, ctx, { upstream })` claims `prompts/list` and `prompts/get`. Upstream prompts (the
CLI's Briefcase prompts) are listed first, then the package's own, deduped by name. `registerBike4MindResources(server,
ctx)` serves static docs and the caller's own pages, read through `ctx.transport`. Both list only what `ctx`'s
toolsets and scopes can use, and both must run before `server.connect()`.

| Name                                      | Kind                                                 | Listed when                            |
| ----------------------------------------- | ---------------------------------------------------- | -------------------------------------- |
| `publish-live-artifact`                   | prompt                                               | `publish_live_artifact` is visible     |
| `triage-comments`                         | prompt (`page`, `since`)                             | `live_artifacts` + `artifacts:publish` |
| `b4m://docs/publish-rules`                | resource (text/markdown, `src/docs/publishRules.ts`) | `publish_live_artifact` is visible     |
| `b4m://live-artifact/{publicId}`          | resource template (JSON, `get_live_artifact`)        | `live_artifacts` + `artifacts:publish` |
| `b4m://live-artifact/{publicId}/comments` | resource template (JSON, the page's first 100)       | `live_artifacts` + `artifacts:publish` |

`resources/list` names both templates for the caller's 20 most recent pages; a failed page list lists none.

## Live Artifacts

The `live_artifacts` toolset (scope `artifacts:publish`) publishes and manages pages over the published-pages API:
`publish_live_artifact`, `stage_live_artifact_upload`, `update_live_artifact`, `manage_live_artifact_share_link` and
`unpublish_live_artifact`. It also reads them and triages their comments: `list_live_artifacts`, `get_live_artifact`,
`list_live_artifact_comments` (one page, or the inbox across pages with `since`) and `reply_to_live_artifact_comment`.

- Text other people wrote (comment bodies, author names, the pinned element's text, page source) is returned only in
  `untrusted_*` fields.

- Bytes move through `ctx.blobs`, never the transport. Every signed URL is host-checked (`assertBlobHost`) against
  `baseUrl`'s origin and the storage origins the host supplies, before it is used or handed out.
- A republish resends only what changed: every current file not sent goes in `keep[]` with its SHA-256, and
  `base_sha256_index` pins the version, so a concurrent change answers 409.
- Tools never decide exposure. A route's 202 `needs_confirmation` becomes a `confirmation:<id>` job with its
  `confirm_url`; `wait_for_job` reports the outcome.
