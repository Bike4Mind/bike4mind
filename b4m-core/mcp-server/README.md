# @bike4mind/mcp-server

The Bike4Mind MCP tool framework, shared by the stdio server (`b4m mcp serve`) and the hosted `/mcp` route. It does no
I/O of its own: everything transport-specific arrives through the `ToolContext`.

```ts
import { registerBike4MindTools, createStdioTransport, parseToolsets } from '@bike4mind/mcp-server';

registerBike4MindTools(server, {
  transport: createStdioTransport({ baseUrl, apiKey }),
  kind: 'stdio', // or 'http'
  scopes: 'all', // the key's scopes, or 'all' when unknown / keyless
  exposureCeiling: 'private',
  credentialExpiresAt: null, // ISO 8601, null = never expires; omit when unknown
  toolsets: parseToolsets(process.env.TOOLSETS), // `?toolsets=` / `--toolsets`
  waitBudgetSeconds: 900,
  baseUrl,
});
```

Tools are filtered by toolset and scope **before** registration, so listing is deterministic and needs no network. A key cannot see what it is missing from the listing; `whoami` (the `account` toolset) reports the tools hidden from it and the scope each needs.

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

| Toolset | Tools | Scope |
|---|---|---|
| `about` | `about_bike4mind`, `list_public_models`, `whats_new` | none |
| `jobs` (always on) | `wait_for_job`, `stop_job` | none |
| `lakes` | `list_lakes`, `search_lakes` | `datalake:read`, `datalake:query` |
| `notebooks` | `search_notebooks`, `read_notebook`, `list_artifacts`, `get_artifact` | `notebooks:read` |

All four are in the default set. `search_lakes` and `search_notebooks` with a query spend credits.

A tool's `stdioAliases` are former names registered only when `kind` is `stdio`, with a "Deprecated: use <name>."
description, so configs written for the old CLI server keep working: `search_notebooks` carries `list_notebooks` and
`search_knowledge_base`.

## Resources and prompts

`defineResource` and `definePrompt` declare a resource template or prompt with a `toolset` and `scope`, filtered exactly
like tools. Register them with `registerBike4MindResources(server, ctx)` and `registerBike4MindPrompts(server, ctx)`
beside `registerBike4MindTools`. The package ships `b4m://notebook/{id}` (the latest turns of a notebook as Markdown)
and the `continue-notebook` prompt.

## Jobs

Long-running work is an opaque `<kind>:<id>` string. `wait_for_job` and `stop_job` dispatch on the kind through
`src/jobs/registry.ts`. Only `confirmation` is wired.
