# @bike4mind/cli

## 5.14.1

### Patch Changes

- [#11316](https://github.com/Bike4Mind/bike4mind/pull/11316) [`92771d7`](https://github.com/Bike4Mind/bike4mind/commit/92771d7f9002d35d7614b86df9222ebe04e09ee2) Thanks [@TRAP-RCG](https://github.com/TRAP-RCG)! - say when a rate limit resets in every read tool

## 5.14.0

### Minor Changes

- [#11289](https://github.com/Bike4Mind/bike4mind/pull/11289) [`f783670`](https://github.com/Bike4Mind/bike4mind/commit/f783670c310c26b1ded83958cd81bcf6515b157a) Thanks [@onoya](https://github.com/onoya)! - explain the unpaid daily limit and how to lift it

### Patch Changes

- [#11294](https://github.com/Bike4Mind/bike4mind/pull/11294) [`b2a7fd0`](https://github.com/Bike4Mind/bike4mind/commit/b2a7fd0b730b58148eeb95eeb8be6862617877a3) Thanks [@onoya](https://github.com/onoya)! - say when a daily limit resets instead of a one-minute wait

- [#11295](https://github.com/Bike4Mind/bike4mind/pull/11295) [`990e219`](https://github.com/Bike4Mind/bike4mind/commit/990e2199bf2ba65625b2f9d8e1169cb57b28878e) Thanks [@onoya](https://github.com/onoya)! - show rate-limit refusals to WebSocket clients

## 5.13.0

### Minor Changes

- [#11123](https://github.com/Bike4Mind/bike4mind/pull/11123) [`7815f5f`](https://github.com/Bike4Mind/bike4mind/commit/7815f5f77b7e0d072de69aacc6525fa32e09034f) Thanks [@onoya](https://github.com/onoya)! - offer the Slack read tools in Desktop and CLI coding sessions

### Patch Changes

- [#10993](https://github.com/Bike4Mind/bike4mind/pull/10993) [`b34f217`](https://github.com/Bike4Mind/bike4mind/commit/b34f217379d7221387286fee0b4952667e0f12bb) Thanks [@onoya](https://github.com/onoya)! - save 'Allow always' trust for module and plugin tools under their source

- [#11092](https://github.com/Bike4Mind/bike4mind/pull/11092) [`a64e21c`](https://github.com/Bike4Mind/bike4mind/commit/a64e21cfd9fb2483209acd7d84eca58e152fe05d) Thanks [@jjmarfa](https://github.com/jjmarfa)! - make messages and options match what the CLI does

- [#11126](https://github.com/Bike4Mind/bike4mind/pull/11126) [`3c35971`](https://github.com/Bike4Mind/bike4mind/commit/3c35971da02f171f07e5daeccc1b6af61353987b) Thanks [@choyno](https://github.com/choyno)! - hide session and always options for tools blocked by config

- [#11131](https://github.com/Bike4Mind/bike4mind/pull/11131) [`096a11a`](https://github.com/Bike4Mind/bike4mind/commit/096a11af2e158c328c03ff1033547438265aa5b0) Thanks [@choyno](https://github.com/choyno)! - pass the Linux seccomp profile to bwrap as a file descriptor

## 5.12.3

### Patch Changes

- [#10949](https://github.com/Bike4Mind/bike4mind/pull/10949) [`e47c457`](https://github.com/Bike4Mind/bike4mind/commit/e47c45718c8f26749ae29e547a4c3a5a77bd289e) Thanks [@julsanchez](https://github.com/julsanchez)! - save only the setting a sandbox command changes to the global config

- [#10959](https://github.com/Bike4Mind/bike4mind/pull/10959) [`cbcdbdd`](https://github.com/Bike4Mind/bike4mind/commit/cbcdbdd1a09182d36a8d068a8f14b559311fb6e7) Thanks [@julsanchez](https://github.com/julsanchez)! - offer only project-local and global in /trust, and honor --no- flags

## 5.12.2

### Patch Changes

- [#10876](https://github.com/Bike4Mind/bike4mind/pull/10876) [`2469949`](https://github.com/Bike4Mind/bike4mind/commit/246994919f9f4aec495e2318b4a9490df63382d8) Thanks [@onoya](https://github.com/onoya)! - route feature-module and plugin tools through the permission gateway

## 5.12.1

### Patch Changes

- [#10875](https://github.com/Bike4Mind/bike4mind/pull/10875) [`a26193e`](https://github.com/Bike4Mind/bike4mind/commit/a26193ea6a5b5cff08d848c5072c31185d8ab655) Thanks [@onoya](https://github.com/onoya)! - /untrust also removes project-local trust and reports which lists it changed

## 5.12.0

### Minor Changes

- [#10638](https://github.com/Bike4Mind/bike4mind/pull/10638) [`2811dc4`](https://github.com/Bike4Mind/bike4mind/commit/2811dc4e6b5fe785e1ec538c8db5293198664e0b) Thanks [@jjmarfa](https://github.com/jjmarfa)! - functions_author toolset, add_to_lake and get_usage

## 5.11.0

### Minor Changes

- [#10449](https://github.com/Bike4Mind/bike4mind/pull/10449) [`c93e57b`](https://github.com/Bike4Mind/bike4mind/commit/c93e57b3189752ced926b46450fdc3e2bf81ec63) Thanks [@jjmarfa](https://github.com/jjmarfa)! - dynamic client registration for MCP connectors

## 5.10.0

### Minor Changes

- [#10637](https://github.com/Bike4Mind/bike4mind/pull/10637) [`43b9e71`](https://github.com/Bike4Mind/bike4mind/commit/43b9e71dc936fd508c66459729f35c170a247474) Thanks [@ken-b4m](https://github.com/ken-b4m)! - serve the lake feed on the public API and MCP

## 5.9.0

### Minor Changes

- [#10434](https://github.com/Bike4Mind/bike4mind/pull/10434) [`4d52865`](https://github.com/Bike4Mind/bike4mind/commit/4d528657b2d7487e949a32408eb6f0149ae87db1) Thanks [@jjmarfa](https://github.com/jjmarfa)! - serve MCP protocol 2026-07-28 and the Tasks extension

### Patch Changes

- [#10564](https://github.com/Bike4Mind/bike4mind/pull/10564) [`a483340`](https://github.com/Bike4Mind/bike4mind/commit/a48334065f14db7ae20208bda5484e944f823c09) Thanks [@onoya](https://github.com/onoya)! - refuse commands when no sandbox runtime exists and unsandboxed commands are off

- [#10568](https://github.com/Bike4Mind/bike4mind/pull/10568) [`1dc753d`](https://github.com/Bike4Mind/bike4mind/commit/1dc753d695effcfa5ceb623072f190bcbc2a02ed) Thanks [@onoya](https://github.com/onoya)! - limit auto-accept to file edits and refuse disabled tools in every mode

- [#10569](https://github.com/Bike4Mind/bike4mind/pull/10569) [`85b521f`](https://github.com/Bike4Mind/bike4mind/commit/85b521ff8bfe33fa93726c41f2827143c5adbba5) Thanks [@juicewaa](https://github.com/juicewaa)! - let a subagent with no model inherit the session's model

- [#10571](https://github.com/Bike4Mind/bike4mind/pull/10571) [`6fd1179`](https://github.com/Bike4Mind/bike4mind/commit/6fd11794a2f93f45d2c6bed7a5fb438848333cbb) Thanks [@maconard](https://github.com/maconard)! - upgrade mongoose to 9.13 and the mongodb driver to 7.9

## 5.8.2

### Patch Changes

- [#10443](https://github.com/Bike4Mind/bike4mind/pull/10443) [`276a806`](https://github.com/Bike4Mind/bike4mind/commit/276a8064ab137d8c9477fab1abe0f90de5e5a210) Thanks [@cleffrem-dev](https://github.com/cleffrem-dev)! - route-specific tools now come from the server tool manifest

## 5.8.1

### Patch Changes

- [#10412](https://github.com/Bike4Mind/bike4mind/pull/10412) [`558c5b6`](https://github.com/Bike4Mind/bike4mind/commit/558c5b657db9ec75d7a01f3b49c3b292f43a4b81) Thanks [@michaeljymsgutierrez](https://github.com/michaeljymsgutierrez)! - move Firecrawl to its v2 API and fix error attribution

## 5.8.0

### Minor Changes

- [#10346](https://github.com/Bike4Mind/bike4mind/pull/10346) [`b2ac69b`](https://github.com/Bike4Mind/bike4mind/commit/b2ac69b5d6c77fa27ae3029c6f4c8a16c4fbdf20) Thanks [@jjmarfa](https://github.com/jjmarfa)! - opt-in toolsets on the hosted endpoint

## 5.7.0

### Minor Changes

- [#10327](https://github.com/Bike4Mind/bike4mind/pull/10327) [`89bfe2c`](https://github.com/Bike4Mind/bike4mind/commit/89bfe2c9a1187452fd9a5b5626dd6d62d97f31ae) Thanks [@jjmarfa](https://github.com/jjmarfa)! - `b4m mcp serve` now runs on `@bike4mind/mcp-server`, the package behind the hosted `/api/mcp` endpoint, so stdio and the hosted server offer the same core tools. New `--toolsets` option picks them (comma-separated ids, `all` or `default`); an unknown id is an error printed to stderr before the server starts. The CLI's own tools come only when the selection covers the default set, so naming specific toolsets narrows the whole list; `--local` refuses `--toolsets`.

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

- [#10327](https://github.com/Bike4Mind/bike4mind/pull/10327) [`89bfe2c`](https://github.com/Bike4Mind/bike4mind/commit/89bfe2c9a1187452fd9a5b5626dd6d62d97f31ae) Thanks [@jjmarfa](https://github.com/jjmarfa)! - run b4m mcp serve on the shared mcp-server package

## 5.6.0

### Minor Changes

- [#10304](https://github.com/Bike4Mind/bike4mind/pull/10304) [`68f9e2a`](https://github.com/Bike4Mind/bike4mind/commit/68f9e2a7c33f0e64e13c0ba1b81a094f4b8a2932) Thanks [@onoya](https://github.com/onoya)! - model servers over SSH verify host keys like Remote Connections

## 5.5.2

### Patch Changes

- [#10078](https://github.com/Bike4Mind/bike4mind/pull/10078) [`84bf4ff`](https://github.com/Bike4Mind/bike4mind/commit/84bf4ffd26680662dffd93f6b8de4efa3f340194) Thanks [@cleffrem-dev](https://github.com/cleffrem-dev)! - move product scope and entitlement rows out of core

## 5.5.1

### Patch Changes

- [#9578](https://github.com/Bike4Mind/bike4mind/pull/9578) [`6f1561a`](https://github.com/Bike4Mind/bike4mind/commit/6f1561a653c0443dfe05c19bcee502fc208d98b9) Thanks [@angelolao](https://github.com/angelolao)! - record completed tool turns when a later round fails

- [#9578](https://github.com/Bike4Mind/bike4mind/pull/9578) [`6f1561a`](https://github.com/Bike4Mind/bike4mind/commit/6f1561a653c0443dfe05c19bcee502fc208d98b9) Thanks [@angelolao](https://github.com/angelolao)! - Stop configured model fallback when completion usage recording is unconfirmed.

## 5.5.0

### Minor Changes

- [#8874](https://github.com/Bike4Mind/bike4mind/pull/8874) [`a926b54`](https://github.com/Bike4Mind/bike4mind/commit/a926b54bf38ce083d18e224c10b57c7cb0003504) Thanks [@jjmarfa](https://github.com/jjmarfa)! - hosted MCP server for Live Artifacts and Bike4Mind context

## 5.4.0

### Minor Changes

- [#9694](https://github.com/Bike4Mind/bike4mind/pull/9694) [`dd4ad79`](https://github.com/Bike4Mind/bike4mind/commit/dd4ad7910e056f5ffe6b115c5a745e0375ea4935) Thanks [@ken-b4m](https://github.com/ken-b4m)! - add sub-daily research schedules with a web search floor and split run caps

### Patch Changes

- [#9670](https://github.com/Bike4Mind/bike4mind/pull/9670) [`69bc306`](https://github.com/Bike4Mind/bike4mind/commit/69bc306ab1f01cadd9f3b4b6833fbe0841082cb2) Thanks [@maconard](https://github.com/maconard)! - raise overrides past open Dependabot advisories

## 5.3.0

### Minor Changes

- [#9246](https://github.com/Bike4Mind/bike4mind/pull/9246) [`efcc31d`](https://github.com/Bike4Mind/bike4mind/commit/efcc31d3391b7ac0c5f9d1a8a31731bd7366d850) Thanks [@ken-b4m](https://github.com/ken-b4m)! - follow, discover and site moves on the public API and MCP

- [#9408](https://github.com/Bike4Mind/bike4mind/pull/9408) [`fc25dd5`](https://github.com/Bike4Mind/bike4mind/commit/fc25dd5d4d733e35a5b3491926fdf810fcbe8c34) Thanks [@ken-b4m](https://github.com/ken-b4m)! - public_lakes option keeps API callers on every public lake

### Patch Changes

- [#9392](https://github.com/Bike4Mind/bike4mind/pull/9392) [`5c83101`](https://github.com/Bike4Mind/bike4mind/commit/5c831012725d36e34306aad2c898fa1c3e981e19) Thanks [@onoya](https://github.com/onoya)! - list a remote host's skills in the / picker

- [#9414](https://github.com/Bike4Mind/bike4mind/pull/9414) [`582abab`](https://github.com/Bike4Mind/bike4mind/commit/582ababaeb65eb9698562446da71132b1407f110) Thanks [@cleffrem-dev](https://github.com/cleffrem-dev)! - reject whitespace-only project names on create and rename

## 5.2.0

### Minor Changes

- [#9235](https://github.com/Bike4Mind/bike4mind/pull/9235) [`a9105f0`](https://github.com/Bike4Mind/bike4mind/commit/a9105f055407c3ea042eada90eb22f526c7270d6) Thanks [@ken-b4m](https://github.com/ken-b4m)! - server-advertised tool manifest for overlay MCP tools

### Patch Changes

- [#9243](https://github.com/Bike4Mind/bike4mind/pull/9243) [`24a7a20`](https://github.com/Bike4Mind/bike4mind/commit/24a7a20713dead6d56d63e5c9e8d593f6ea157eb) Thanks [@bike4mind-release-bot](https://github.com/apps/bike4mind-release-bot)! - raise overrides past new high/critical advisories

## 5.1.0

### Minor Changes

- [#9017](https://github.com/Bike4Mind/bike4mind/pull/9017) [`1849bc7`](https://github.com/Bike4Mind/bike4mind/commit/1849bc735a273800607ed4daae2eb2f4e5013f88) Thanks [@maconard](https://github.com/maconard)! - sync the fallback model catalog with live provider data

### Patch Changes

- [#8761](https://github.com/Bike4Mind/bike4mind/pull/8761) [`b4ae328`](https://github.com/Bike4Mind/bike4mind/commit/b4ae328aec44cae4dcdb8ced1e7d2894b7d190ef) Thanks [@maconard](https://github.com/maconard)! - match REST on the 401, rate cost, problems list, call log, and key scopes

- [#8764](https://github.com/Bike4Mind/bike4mind/pull/8764) [`40e9f9b`](https://github.com/Bike4Mind/bike4mind/commit/40e9f9bd99e1b475a7dbcca2f20d413f84fc8cd4) Thanks [@maconard](https://github.com/maconard)! - say why a call or save is refused and what a function reads

- [#8765](https://github.com/Bike4Mind/bike4mind/pull/8765) [`ca34567`](https://github.com/Bike4Mind/bike4mind/commit/ca3456735946639dc7410c4330a94a2adbe382ce) Thanks [@maconard](https://github.com/maconard)! - let a share's recipient review and call the function on every surface

- [#8789](https://github.com/Bike4Mind/bike4mind/pull/8789) [`faf9ace`](https://github.com/Bike4Mind/bike4mind/commit/faf9acee4a7fe84df8024a210f98b42a17c65d71) Thanks [@maconard](https://github.com/maconard)! - list a tool for an admin key only where the server accepts admin

- [#8991](https://github.com/Bike4Mind/bike4mind/pull/8991) [`9170957`](https://github.com/Bike4Mind/bike4mind/commit/9170957dbe963445cb5eed306070e4c2f335b14a) Thanks [@ken-b4m](https://github.com/ken-b4m)! - research run follow-ups

- [#8992](https://github.com/Bike4Mind/bike4mind/pull/8992) [`379aa89`](https://github.com/Bike4Mind/bike4mind/commit/379aa89fc104b46ca5bcd01eec4f0f17fb56d050) Thanks [@ken-b4m](https://github.com/ken-b4m)! - page research search results up to max results

## 5.0.1

### Patch Changes

- [#8702](https://github.com/Bike4Mind/bike4mind/pull/8702) [`57cb747`](https://github.com/Bike4Mind/bike4mind/commit/57cb7473b476d4032b2b0f0540d7d56788264864) Thanks [@vinchi777](https://github.com/vinchi777)! - tighten shell command classification and session approvals

- [#8750](https://github.com/Bike4Mind/bike4mind/pull/8750) [`2244e8c`](https://github.com/Bike4Mind/bike4mind/commit/2244e8cfa4a77790f8db454748f48c2bdd3a12e0) Thanks [@vinchi777](https://github.com/vinchi777)! - keep prompt text, summaries and credentials out of logs and analytics

## 5.0.0

### Major Changes

- [#8557](https://github.com/Bike4Mind/bike4mind/pull/8557) [`862fa66`](https://github.com/Bike4Mind/bike4mind/commit/862fa66be1993684c7d6610daef38970456b04fe) Thanks [@wescarda](https://github.com/wescarda)! - remove the v4 QuestMaster chat-plan path and its questmasterplans readers

### Patch Changes

- [#8527](https://github.com/Bike4Mind/bike4mind/pull/8527) [`c9da20b`](https://github.com/Bike4Mind/bike4mind/commit/c9da20bd0903e95df4333dd797c20c7c8e7397ef) Thanks [@maconard](https://github.com/maconard)! - replace six dependencies and align desktop versions

## 4.10.0

### Minor Changes

- [#8436](https://github.com/Bike4Mind/bike4mind/pull/8436) [`88f0eed`](https://github.com/Bike4Mind/bike4mind/commit/88f0eed44cc701cea5b1f08e58e43616b1e922b0) Thanks [@ken-b4m](https://github.com/ken-b4m)! - undo a lake change through the public API and MCP

- [#8438](https://github.com/Bike4Mind/bike4mind/pull/8438) [`81e1f88`](https://github.com/Bike4Mind/bike4mind/commit/81e1f88cea26079d8beac4e7815b7a6a9132faa1) Thanks [@maconard](https://github.com/maconard)! - list and call functions from the CLI MCP server

- [#8445](https://github.com/Bike4Mind/bike4mind/pull/8445) [`08b784e`](https://github.com/Bike4Mind/bike4mind/commit/08b784efb1f2dea09c41c4320d4e71753bdc9bc3) Thanks [@maconard](https://github.com/maconard)! - share a pinned function with a project, an organization, or named people

- [#8446](https://github.com/Bike4Mind/bike4mind/pull/8446) [`61712ac`](https://github.com/Bike4Mind/bike4mind/commit/61712acbf344243576c5d8ee5b67845aaefe9b80) Thanks [@maconard](https://github.com/maconard)! - review a shared function before it runs, kept while its interface holds

- [#8465](https://github.com/Bike4Mind/bike4mind/pull/8465) [`8ba6c23`](https://github.com/Bike4Mind/bike4mind/commit/8ba6c23d597ff8dfdf966418b1b1818dbe3592a3) Thanks [@maconard](https://github.com/maconard)! - asynchronous function calls for runs longer than a request can wait

### Patch Changes

- [#8435](https://github.com/Bike4Mind/bike4mind/pull/8435) [`70222af`](https://github.com/Bike4Mind/bike4mind/commit/70222afea4779554d914024b78c8bddc5b412774) Thanks [@ken-b4m](https://github.com/ken-b4m)! - apply research changes from MCP without approval forms

- [#8477](https://github.com/Bike4Mind/bike4mind/pull/8477) [`fd108d7`](https://github.com/Bike4Mind/bike4mind/commit/fd108d78049ecf1fd8715eeb102d473a14ff1eb0) Thanks [@maconard](https://github.com/maconard)! - drop unused external imports from the bundle

## 4.9.0

### Minor Changes

- [#7880](https://github.com/Bike4Mind/bike4mind/pull/7880) [`0fe8a0c`](https://github.com/Bike4Mind/bike4mind/commit/0fe8a0c9288b97e98fe011157ac30137509c56c8) Thanks [@onoya](https://github.com/onoya)! - add the versioned image job API and deprecate the quest image routes

- [#7933](https://github.com/Bike4Mind/bike4mind/pull/7933) [`1aa4837`](https://github.com/Bike4Mind/bike4mind/commit/1aa48370bae652aa38e9168be06dbda93358b965) Thanks [@vinchi777](https://github.com/vinchi777)! - add opt-in fullscreen terminal rendering

- [#7950](https://github.com/Bike4Mind/bike4mind/pull/7950) [`8b06612`](https://github.com/Bike4Mind/bike4mind/commit/8b0661274bb784d7e2c7e5596b4bc0c13412cd6e) Thanks [@poysama](https://github.com/poysama)! - classify a moderated chat turn as content_blocked

- [#8066](https://github.com/Bike4Mind/bike4mind/pull/8066) [`c42dbc5`](https://github.com/Bike4Mind/bike4mind/commit/c42dbc5eece3a386388916a5240fa34560f789ac) Thanks [@jjmarfa](https://github.com/jjmarfa)! - write_todos on the shared plan schema with an Ink plan block

- [#8081](https://github.com/Bike4Mind/bike4mind/pull/8081) [`c26dfbd`](https://github.com/Bike4Mind/bike4mind/commit/c26dfbd83dfa1102d716242200b4a95c9571b148) Thanks [@ken-b4m](https://github.com/ken-b4m)! - let Spaces be a listing audience

- [#8182](https://github.com/Bike4Mind/bike4mind/pull/8182) [`693ce9e`](https://github.com/Bike4Mind/bike4mind/commit/693ce9e68710b1675531f2f056ed332a0cd4a88f) Thanks [@ken-b4m](https://github.com/ken-b4m)! - MCP tools to set up and maintain lake research

- [#8186](https://github.com/Bike4Mind/bike4mind/pull/8186) [`0607d38`](https://github.com/Bike4Mind/bike4mind/commit/0607d3899aed4bb1d6f107804180891bbc6e5491) Thanks [@onoya](https://github.com/onoya)! - require existing scopes on API-key routes for batch, artifacts, publish and userinfo

- [#8193](https://github.com/Bike4Mind/bike4mind/pull/8193) [`a58c365`](https://github.com/Bike4Mind/bike4mind/commit/a58c365f63d54c74bccc497917ebfd6c9f9d84b7) Thanks [@ken-b4m](https://github.com/ken-b4m)! - record structured research changes and file events in lake history

### Patch Changes

- [#7881](https://github.com/Bike4Mind/bike4mind/pull/7881) [`5fbab72`](https://github.com/Bike4Mind/bike4mind/commit/5fbab7254c6c4767b420bf87c67b591e31b0a771) Thanks [@michaeljymsgutierrez](https://github.com/michaeljymsgutierrez)! - show the real site on web search source chips

- [#7929](https://github.com/Bike4Mind/bike4mind/pull/7929) [`b394721`](https://github.com/Bike4Mind/bike4mind/commit/b394721a8a5413aac2e59a51f0faffa42de58615) Thanks [@juicewaa](https://github.com/juicewaa)! - drop unused picomatch dependency

## 4.8.0

### Minor Changes

- [#7811](https://github.com/Bike4Mind/bike4mind/pull/7811) [`b97dca6`](https://github.com/Bike4Mind/bike4mind/commit/b97dca6d9d94ac731253ebbeefd802c1d24c1d54) Thanks [@vinchi777](https://github.com/vinchi777)! - add session Studio generation and asset workspaces

## 4.7.0

### Minor Changes

- [#7604](https://github.com/Bike4Mind/bike4mind/pull/7604) [`92b4837`](https://github.com/Bike4Mind/bike4mind/commit/92b483768e5c33d0c2027c8f707a290b8bca490f) Thanks [@angelolao](https://github.com/angelolao)! - add local peer session messaging

### Patch Changes

- [#7506](https://github.com/Bike4Mind/bike4mind/pull/7506) [`9292bd0`](https://github.com/Bike4Mind/bike4mind/commit/9292bd03611f9abbb1e70523fb1ac0883b5558cf) Thanks [@onoya](https://github.com/onoya)! - move the CLI default off Sonnet 4.5 and alert only on a sustained deprecated-model rate

- [#7667](https://github.com/Bike4Mind/bike4mind/pull/7667) [`2e57e2e`](https://github.com/Bike4Mind/bike4mind/commit/2e57e2ee13d2ece2b33e8977ff3cbf33ead633ea) Thanks [@onoya](https://github.com/onoya)! - make browser file uploads create-only

- [#7818](https://github.com/Bike4Mind/bike4mind/pull/7818) [`946319d`](https://github.com/Bike4Mind/bike4mind/commit/946319db9c6ddcf5c3a9018ab4a881eacd3c5d74) Thanks [@poysama](https://github.com/poysama)! - publish the services package as @bike4mind/services-core

## 4.6.0

### Minor Changes

- [#7479](https://github.com/Bike4Mind/bike4mind/pull/7479) [`7159763`](https://github.com/Bike4Mind/bike4mind/commit/7159763ebef29dc8fd6987fdbefae6dc0245555c) Thanks [@onoya](https://github.com/onoya)! - add an api-keys:manage scope for the user API key routes

- [#7493](https://github.com/Bike4Mind/bike4mind/pull/7493) [`26b8b3c`](https://github.com/Bike4Mind/bike4mind/commit/26b8b3c644315d0928ee7e085fc171c62c9c4fd6) Thanks [@vinchi777](https://github.com/vinchi777)! - pull-based notebook mirror feed and b4m mirror command

### Patch Changes

- [#7281](https://github.com/Bike4Mind/bike4mind/pull/7281) [`75b38d8`](https://github.com/Bike4Mind/bike4mind/commit/75b38d872011560872cca26cd71f7bd0e5e1882c) Thanks [@ken-b4m](https://github.com/ken-b4m)! - require skills:write for API keys on the skill routes

- [#7373](https://github.com/Bike4Mind/bike4mind/pull/7373) [`e78ee5e`](https://github.com/Bike4Mind/bike4mind/commit/e78ee5e321a9a3a27351bc8d266c0c0bee302b1c) Thanks [@poysama](https://github.com/poysama)! - map the direct Sonnet 4.5 id to Sonnet 5.5 before its retirement

- [#7392](https://github.com/Bike4Mind/bike4mind/pull/7392) [`c01cde3`](https://github.com/Bike4Mind/bike4mind/commit/c01cde3f4b9a59e2eb92efd0e25b771ebf297276) Thanks [@onoya](https://github.com/onoya)! - remove the dead WebSocket completion path

## 4.5.0

### Minor Changes

- [#6820](https://github.com/Bike4Mind/bike4mind/pull/6820) [`e5e1e29`](https://github.com/Bike4Mind/bike4mind/commit/e5e1e29ed9ddc60d4fae0d506861f67c1a7d5c98) Thanks [@onoya](https://github.com/onoya)! - explain and streamline detection review

- [#6820](https://github.com/Bike4Mind/bike4mind/pull/6820) [`e5e1e29`](https://github.com/Bike4Mind/bike4mind/commit/e5e1e29ed9ddc60d4fae0d506861f67c1a7d5c98) Thanks [@onoya](https://github.com/onoya)! - account-level abuse assessment evidence and corroborated signup bursts

- [#7153](https://github.com/Bike4Mind/bike4mind/pull/7153) [`ac0acb7`](https://github.com/Bike4Mind/bike4mind/commit/ac0acb7376cc558020dc3b81fd45d7f5559e0af8) Thanks [@maconard](https://github.com/maconard)! - retry refused Claude Fable 5.1 and 5.2 chats on Opus 4.8

- [#7170](https://github.com/Bike4Mind/bike4mind/pull/7170) [`187b924`](https://github.com/Bike4Mind/bike4mind/commit/187b924b017417548b5e3d508ee79d9e9d356891) Thanks [@vinchi777](https://github.com/vinchi777)! - add MCP file upload tool

- [#7190](https://github.com/Bike4Mind/bike4mind/pull/7190) [`88facf4`](https://github.com/Bike4Mind/bike4mind/commit/88facf4cd9c0f8d507cb6f4ddfa749f78fa0c1d5) Thanks [@onoya](https://github.com/onoya)! - accept share and upload tokens in headers and redact path tokens from request logs

### Patch Changes

- [#6822](https://github.com/Bike4Mind/bike4mind/pull/6822) [`721f320`](https://github.com/Bike4Mind/bike4mind/commit/721f3209c2275c6a707daec02ece734362eee923) Thanks [@maconard](https://github.com/maconard)! - show unusable saved SSH servers instead of hiding them

- [#6827](https://github.com/Bike4Mind/bike4mind/pull/6827) [`40310ef`](https://github.com/Bike4Mind/bike4mind/commit/40310ef445c722e3d585037585d2a70ba6685187) Thanks [@maconard](https://github.com/maconard)! - show SSH servers saved without an address and lock their settings

- [#6829](https://github.com/Bike4Mind/bike4mind/pull/6829) [`dbea457`](https://github.com/Bike4Mind/bike4mind/commit/dbea4575b2356cc0b4c627450c71477c61d81780) Thanks [@onoya](https://github.com/onoya)! - retry right after breaking a stale lock

- [#6933](https://github.com/Bike4Mind/bike4mind/pull/6933) [`81e9ca1`](https://github.com/Bike4Mind/bike4mind/commit/81e9ca121b7668616b2efa7714b2f8e4aa9f1fc6) Thanks [@jjmarfa](https://github.com/jjmarfa)! - return a viewer-only shape to readers of a public artifact they have no grant on

- [#6971](https://github.com/Bike4Mind/bike4mind/pull/6971) [`c957dbe`](https://github.com/Bike4Mind/bike4mind/commit/c957dbec656f7b243081a2b3b38c6b40dddcfa33) Thanks [@ken-b4m](https://github.com/ken-b4m)! - round-trip SKILL.md model and stop false missing-file warnings

- [#7060](https://github.com/Bike4Mind/bike4mind/pull/7060) [`9874eac`](https://github.com/Bike4Mind/bike4mind/commit/9874eac7faff3d6680beb0834a2e7f80afddf35c) Thanks [@maconard](https://github.com/maconard)! - offer reasoning effort for gpt-oss under any model name

- [#7064](https://github.com/Bike4Mind/bike4mind/pull/7064) [`ddbd189`](https://github.com/Bike4Mind/bike4mind/commit/ddbd189176458f2436b64b6eb9ace2dfa28553ff) Thanks [@maconard](https://github.com/maconard)! - keep llama-server's no-GPU warning after a restart

- [#7131](https://github.com/Bike4Mind/bike4mind/pull/7131) [`6c3ca64`](https://github.com/Bike4Mind/bike4mind/commit/6c3ca64b29468e19b6091bb8f7579763df25c5fb) Thanks [@maconard](https://github.com/maconard)! - stale composer settings after switching chats

## 4.4.0

### Minor Changes

- [#6814](https://github.com/Bike4Mind/bike4mind/pull/6814) [`d42d87d`](https://github.com/Bike4Mind/bike4mind/commit/d42d87df084411984595a2ca56d8c55252b99ee8) Thanks [@maconard](https://github.com/maconard)! - find and save model servers of any kind over ssh

- [#6815](https://github.com/Bike4Mind/bike4mind/pull/6815) [`763126b`](https://github.com/Bike4Mind/bike4mind/commit/763126b28325007c1c0fd8088896b65c5f7ef999) Thanks [@maconard](https://github.com/maconard)! - detect intel gpus and size them for sycl and vulkan

### Patch Changes

- [#6792](https://github.com/Bike4Mind/bike4mind/pull/6792) [`09ee8d1`](https://github.com/Bike4Mind/bike4mind/commit/09ee8d1cb0541e12ef93ac03b54b153c54b92407) Thanks [@maconard](https://github.com/maconard)! - keep the saved config and session in sync, and fix mcp enable/disable

- [#6793](https://github.com/Bike4Mind/bike4mind/pull/6793) [`c676608`](https://github.com/Bike4Mind/bike4mind/commit/c6766084fc6d7851e7094d741d16724da9c27b2d) Thanks [@maconard](https://github.com/maconard)! - clearer mcp enable/disable messages

- [#6803](https://github.com/Bike4Mind/bike4mind/pull/6803) [`2c7fdfe`](https://github.com/Bike4Mind/bike4mind/commit/2c7fdfe2fbe5dc68ce729ee20f5b3c25204be497) Thanks [@onoya](https://github.com/onoya)! - enrich assessment campaign context

## 4.3.0

### Minor Changes

- [#6790](https://github.com/Bike4Mind/bike4mind/pull/6790) [`841f45f`](https://github.com/Bike4Mind/bike4mind/commit/841f45fed7786b1f104861e2466a93e2d02cf264) Thanks [@maconard](https://github.com/maconard)! - chat with local models without signing in

## 4.2.0

### Minor Changes

- [#5951](https://github.com/Bike4Mind/bike4mind/pull/5951) [`630bf8f`](https://github.com/Bike4Mind/bike4mind/commit/630bf8f19d08321065c8c1d8f5f9b47c8d907540) Thanks [@maconard](https://github.com/maconard)! - add a Curated models tab with per-machine picks and fit badges

- [#5985](https://github.com/Bike4Mind/bike4mind/pull/5985) [`35539ab`](https://github.com/Bike4Mind/bike4mind/commit/35539ab4f28537ddc2146789d676f6397ef33285) Thanks [@juicewaa](https://github.com/juicewaa)! - review pending signup risk scores with approve and suspend actions

- [#6079](https://github.com/Bike4Mind/bike4mind/pull/6079) [`af19cd4`](https://github.com/Bike4Mind/bike4mind/commit/af19cd40f6fbb6fc1e22542a7ac2c6f4dcfbfbab) Thanks [@maconard](https://github.com/maconard)! - add mcp serve --local to serve the local model tools without a backend

- [#6080](https://github.com/Bike4Mind/bike4mind/pull/6080) [`0d99c48`](https://github.com/Bike4Mind/bike4mind/commit/0d99c4879a345e8b97e7e2465a3f5e8f0c744dde) Thanks [@maconard](https://github.com/maconard)! - rate model fit for this machine in b4m models and MCP models_pull

- [#6090](https://github.com/Bike4Mind/bike4mind/pull/6090) [`e582260`](https://github.com/Bike4Mind/bike4mind/commit/e582260cb28548d339c51fca82c168fe05391c5f) Thanks [@maconard](https://github.com/maconard)! - store a Hugging Face token for private and gated repos

- [#6157](https://github.com/Bike4Mind/bike4mind/pull/6157) [`d1975be`](https://github.com/Bike4Mind/bike4mind/commit/d1975be5dad2165854d7918f1c45fc333653f566) Thanks [@cleffrem-dev](https://github.com/cleffrem-dev)! - add an admin held-grants tab with bulk release, undo and a next-day release cron

- [#6289](https://github.com/Bike4Mind/bike4mind/pull/6289) [`3120c62`](https://github.com/Bike4Mind/bike4mind/commit/3120c626b6eba9ea9a98fb73a5481071de3bce12) Thanks [@maconard](https://github.com/maconard)! - read vLLM aliases, LoRA adapters and context, and chat without tools when they cannot fit

- [#6304](https://github.com/Bike4Mind/bike4mind/pull/6304) [`80da24f`](https://github.com/Bike4Mind/bike4mind/commit/80da24fc8cc6ab639347bf5f70d8e155e3b0cb2f) Thanks [@maconard](https://github.com/maconard)! - read Desktop's saved model servers

- [#6311](https://github.com/Bike4Mind/bike4mind/pull/6311) [`7584b87`](https://github.com/Bike4Mind/bike4mind/commit/7584b87589a6c9974658af8bd22deb5c6081ce32) Thanks [@maconard](https://github.com/maconard)! - chat with OpenAI-compatible model servers

- [#6321](https://github.com/Bike4Mind/bike4mind/pull/6321) [`dc3bd33`](https://github.com/Bike4Mind/bike4mind/commit/dc3bd338e28511993050319df56b0da00d554f99) Thanks [@maconard](https://github.com/maconard)! - offer the hosted server first on a fresh install when a default is baked

- [#6322](https://github.com/Bike4Mind/bike4mind/pull/6322) [`08cd6cc`](https://github.com/Bike4Mind/bike4mind/commit/08cd6ccc0439fa9949750c3f730e7246a9d68250) Thanks [@maconard](https://github.com/maconard)! - show a sign-in link with the code filled in and a key to copy it

- [#6323](https://github.com/Bike4Mind/bike4mind/pull/6323) [`7a0ff80`](https://github.com/Bike4Mind/bike4mind/commit/7a0ff802ff3c6a9898d511f35fea47cf04667653) Thanks [@maconard](https://github.com/maconard)! - remember input history across sessions

- [#6324](https://github.com/Bike4Mind/bike4mind/pull/6324) [`c26e2b4`](https://github.com/Bike4Mind/bike4mind/commit/c26e2b412c2d4560dc65d77477a836cf768f3f05) Thanks [@maconard](https://github.com/maconard)! - list Desktop's model servers and keep their credentials for the CLI

- [#6327](https://github.com/Bike4Mind/bike4mind/pull/6327) [`2083472`](https://github.com/Bike4Mind/bike4mind/commit/208347241525eb99b8dd670dcbb1c4d6685ad4e8) Thanks [@maconard](https://github.com/maconard)! - chat with models on saved model servers

- [#6341](https://github.com/Bike4Mind/bike4mind/pull/6341) [`f44ea7a`](https://github.com/Bike4Mind/bike4mind/commit/f44ea7aef1753fcf57cc2ecf7be983fb7d515597) Thanks [@maconard](https://github.com/maconard)! - chat with model servers over SSH

- [#6343](https://github.com/Bike4Mind/bike4mind/pull/6343) [`bf84a67`](https://github.com/Bike4Mind/bike4mind/commit/bf84a679d2745d44288cbe7948069bc0bc3369fb) Thanks [@maconard](https://github.com/maconard)! - show where a model pull lands and list it in Settings > Permissions

- [#6344](https://github.com/Bike4Mind/bike4mind/pull/6344) [`3fca898`](https://github.com/Bike4Mind/bike4mind/commit/3fca898cbe9aca22a1fb0e8b9101151e66de72df) Thanks [@maconard](https://github.com/maconard)! - add Use in chat to installed models on the Models screen

- [#6346](https://github.com/Bike4Mind/bike4mind/pull/6346) [`63277be`](https://github.com/Bike4Mind/bike4mind/commit/63277beff7ba20349e3408f90c20eab09c3cd958) Thanks [@maconard](https://github.com/maconard)! - publish the curated list JSON Schema

- [#6347](https://github.com/Bike4Mind/bike4mind/pull/6347) [`ab11f32`](https://github.com/Bike4Mind/bike4mind/commit/ab11f3210fcb6096a3f91b8c8f7e5234102047ab) Thanks [@maconard](https://github.com/maconard)! - probe host facts and Ollama settings for a model host

- [#6349](https://github.com/Bike4Mind/bike4mind/pull/6349) [`5b7fab4`](https://github.com/Bike4Mind/bike4mind/commit/5b7fab4434e43a61e96de478f15295d2fd29ccc8) Thanks [@maconard](https://github.com/maconard)! - verify and cache the signed curated list

- [#6351](https://github.com/Bike4Mind/bike4mind/pull/6351) [`69d81a3`](https://github.com/Bike4Mind/bike4mind/commit/69d81a3573ed10c138eee720f04163a8454ac4d1) Thanks [@maconard](https://github.com/maconard)! - add b4m-host with host facts on a local socket

- [#6352](https://github.com/Bike4Mind/bike4mind/pull/6352) [`5cb5ed3`](https://github.com/Bike4Mind/bike4mind/commit/5cb5ed37bcacd59e769cdbffeb0c199b26559973) Thanks [@allan-gar2x](https://github.com/allan-gar2x)! - ask for macOS Local Network access and hint when it is declined

- [#6353](https://github.com/Bike4Mind/bike4mind/pull/6353) [`bfcc016`](https://github.com/Bike4Mind/bike4mind/commit/bfcc0163c707605ebdc4490369f592cfe3ec8e9c) Thanks [@maconard](https://github.com/maconard)! - serve the curated list from the app

- [#6354](https://github.com/Bike4Mind/bike4mind/pull/6354) [`a958e9d`](https://github.com/Bike4Mind/bike4mind/commit/a958e9d340db6bb826ff09fdb10a8126e1d9aced) Thanks [@maconard](https://github.com/maconard)! - run model pulls as server jobs

- [#6365](https://github.com/Bike4Mind/bike4mind/pull/6365) [`454bb2a`](https://github.com/Bike4Mind/bike4mind/commit/454bb2a037089bf47128eb11fb9a20a023d680e0) Thanks [@onoya](https://github.com/onoya)! - let curated entries declare a minimum CLI version

- [#6550](https://github.com/Bike4Mind/bike4mind/pull/6550) [`6ec5a16`](https://github.com/Bike4Mind/bike4mind/commit/6ec5a165248f2e077bebe3083f9eb9943f2fece6) Thanks [@maconard](https://github.com/maconard)! - per-model context, draft tokens and keep-alive for local models

- [#6574](https://github.com/Bike4Mind/bike4mind/pull/6574) [`4728a74`](https://github.com/Bike4Mind/bike4mind/commit/4728a747083d5b5365e2e5f8e7619bcb5e45a067) Thanks [@maconard](https://github.com/maconard)! - match curated builds by weights digest and GGUF file name

- [#6581](https://github.com/Bike4Mind/bike4mind/pull/6581) [`cb5c965`](https://github.com/Bike4Mind/bike4mind/commit/cb5c96598ae730a3f20f153947cd363cdd5fdeb3) Thanks [@maconard](https://github.com/maconard)! - import split Hugging Face GGUF builds into Ollama from the model hub

- [#6582](https://github.com/Bike4Mind/bike4mind/pull/6582) [`9fc9914`](https://github.com/Bike4Mind/bike4mind/commit/9fc9914b6b2f0fc65cafaa574bf612f161ef6e8f) Thanks [@maconard](https://github.com/maconard)! - start and stop the local Ollama or llama-server from Desktop

- [#6628](https://github.com/Bike4Mind/bike4mind/pull/6628) [`ed15e54`](https://github.com/Bike4Mind/bike4mind/commit/ed15e5430671d170c35bb11c68bbe7d302b6a610) Thanks [@maconard](https://github.com/maconard)! - curated catalog v3 with modality, license labels and runtime profiles

- [#6631](https://github.com/Bike4Mind/bike4mind/pull/6631) [`8bcf9a4`](https://github.com/Bike4Mind/bike4mind/commit/8bcf9a4f88ab7cc9a98bb503db31feae9c5f2824) Thanks [@maconard](https://github.com/maconard)! - use Desktop's per-model settings when chatting with a local Ollama model

### Patch Changes

- [#6151](https://github.com/Bike4Mind/bike4mind/pull/6151) [`b43218e`](https://github.com/Bike4Mind/bike4mind/commit/b43218e7637b5820bce4b5559321f4b04c9672e6) Thanks [@jebie](https://github.com/jebie)! - route Linux sandbox egress through the allowlisting proxy

- [#6244](https://github.com/Bike4Mind/bike4mind/pull/6244) [`f131766`](https://github.com/Bike4Mind/bike4mind/commit/f131766e0742364e263664430ad8fb6f88271936) Thanks [@maconard](https://github.com/maconard)! - give CLI curated pulls Desktop's checks and redact credentials in pull streams

- [#6264](https://github.com/Bike4Mind/bike4mind/pull/6264) [`cc86fba`](https://github.com/Bike4Mind/bike4mind/commit/cc86fba4df7e0a8b28349df75569deb953ef5850) Thanks [@onoya](https://github.com/onoya)! - map retired Anthropic Opus 4 ids and fail cleanly on unknown models

- [#6275](https://github.com/Bike4Mind/bike4mind/pull/6275) [`70be4dc`](https://github.com/Bike4Mind/bike4mind/commit/70be4dce93edfdc12d9241678204b2ccc8ee103c) Thanks [@onoya](https://github.com/onoya)! - record cache tokens and session on completion usage rows

- [#6305](https://github.com/Bike4Mind/bike4mind/pull/6305) [`6665433`](https://github.com/Bike4Mind/bike4mind/commit/666543307808ab0f5d23c76c8b433b90e6add94c) Thanks [@maconard](https://github.com/maconard)! - share model server transport, probing and tool hints

- [#6330](https://github.com/Bike4Mind/bike4mind/pull/6330) [`641fc97`](https://github.com/Bike4Mind/bike4mind/commit/641fc97249f2ae850c18ec007a42f980b83d3bbf) Thanks [@maconard](https://github.com/maconard)! - say when b4m -p is waiting on stdin

- [#6348](https://github.com/Bike4Mind/bike4mind/pull/6348) [`8b22f54`](https://github.com/Bike4Mind/bike4mind/commit/8b22f541f9dcc5dd139e800ecacf9aea7cddcfac) Thanks [@maconard](https://github.com/maconard)! - share the curated source and keyring between Desktop and the CLI

- [#6350](https://github.com/Bike4Mind/bike4mind/pull/6350) [`2e13a67`](https://github.com/Bike4Mind/bike4mind/commit/2e13a67fed4d5a68a9454e581eb327c8676f5678) Thanks [@maconard](https://github.com/maconard)! - share pull approval checks between Desktop, the CLI and a model host

- [#6357](https://github.com/Bike4Mind/bike4mind/pull/6357) [`603fb55`](https://github.com/Bike4Mind/bike4mind/commit/603fb5543902dd9532965900ec4160891e193671) Thanks [@maconard](https://github.com/maconard)! - match fit verdicts to what loads near the memory limit

- [#6368](https://github.com/Bike4Mind/bike4mind/pull/6368) [`b3261fe`](https://github.com/Bike4Mind/bike4mind/commit/b3261fe2a8286e35783637b322d65274d9f82ad4) Thanks [@maconard](https://github.com/maconard)! - clear stale Use in chat errors and recognize a host by its own names

- [#6405](https://github.com/Bike4Mind/bike4mind/pull/6405) [`0733c28`](https://github.com/Bike4Mind/bike4mind/commit/0733c28d72ca80595d1f2d23084d5712cc65110a) Thanks [@maconard](https://github.com/maconard)! - clearer local model messages for SSH, WSL and embeddings

- [#6480](https://github.com/Bike4Mind/bike4mind/pull/6480) [`c959137`](https://github.com/Bike4Mind/bike4mind/commit/c95913786fbe3f42d5e2bfcd6c0185574309bb11) Thanks [@ktdejesus](https://github.com/ktdejesus)! - bill web search and web fetch per provider call

- [#6569](https://github.com/Bike4Mind/bike4mind/pull/6569) [`eb8615b`](https://github.com/Bike4Mind/bike4mind/commit/eb8615b3ab4a8ec4b846f542724170daae402c1a) Thanks [@maconard](https://github.com/maconard)! - add non-thinking sampling for Qwen3.5 and Qwen3.8 to the curated list

- [#6595](https://github.com/Bike4Mind/bike4mind/pull/6595) [`ad23e54`](https://github.com/Bike4Mind/bike4mind/commit/ad23e54e50f90338244b8edda20044f0611ea50a) Thanks [@maconard](https://github.com/maconard)! - attach a running local ollama when no host is configured

- [#6596](https://github.com/Bike4Mind/bike4mind/pull/6596) [`244cce6`](https://github.com/Bike4Mind/bike4mind/commit/244cce65f63d5adc87fff1bded8b8503cfb0c125) Thanks [@maconard](https://github.com/maconard)! - skip the nvidia npu row in nvidia-smi output

## 4.1.0

### Minor Changes

- [#5271](https://github.com/Bike4Mind/bike4mind/pull/5271) [`aa80549`](https://github.com/Bike4Mind/bike4mind/commit/aa8054946833fbe7b083f239c7d073d74d48d871) Thanks [@poysama](https://github.com/poysama)! - let the shared provider keys authenticate through workload identity federation on AWS

- [#5856](https://github.com/Bike4Mind/bike4mind/pull/5856) [`8130f1b`](https://github.com/Bike4Mind/bike4mind/commit/8130f1b603aa55befc0dbffe59bfa809b660b531) Thanks [@maconard](https://github.com/maconard)! - add b4m models commands for local models

- [#5857](https://github.com/Bike4Mind/bike4mind/pull/5857) [`5b64eb3`](https://github.com/Bike4Mind/bike4mind/commit/5b64eb3bdb8f166df837093b4f8bedcb3e8a3d23) Thanks [@maconard](https://github.com/maconard)! - add model tools to b4m mcp serve

- [#5925](https://github.com/Bike4Mind/bike4mind/pull/5925) [`dcc1738`](https://github.com/Bike4Mind/bike4mind/commit/dcc1738d6bb757e0de97a87a4d4baf5af1a673f3) Thanks [@julsanchez](https://github.com/julsanchez)! - serve Skill Market authoring to API keys under /api/v1 with a skills:write scope

### Patch Changes

- [#5649](https://github.com/Bike4Mind/bike4mind/pull/5649) [`49c0fa5`](https://github.com/Bike4Mind/bike4mind/commit/49c0fa56e8d0f735adc540fe5d7f533b41e534de) Thanks [@julsanchez](https://github.com/julsanchez)! - Recover the tools of a streamable-HTTP MCP server after it expires an idle session: the CLI bundles @bike4mind/mcp, whose client now starts a new session on a 404 and retries the call once.

- [#5421](https://github.com/Bike4Mind/bike4mind/pull/5421) [`3beb481`](https://github.com/Bike4Mind/bike4mind/commit/3beb4812789587be08ce490f4293b01ead4cfe5b) Thanks [@onoya](https://github.com/onoya)! - sanitize untrusted text through one terminal escaping layer

- [#5559](https://github.com/Bike4Mind/bike4mind/pull/5559) [`c668716`](https://github.com/Bike4Mind/bike4mind/commit/c668716920ee4cd0147bf9711cb3235844cc13b7) Thanks [@choyno](https://github.com/choyno)! - tighten sandbox path defaults and host git invocation

- [#5562](https://github.com/Bike4Mind/bike4mind/pull/5562) [`60bb993`](https://github.com/Bike4Mind/bike4mind/commit/60bb9933603f8f61a15a85425dbf386c486e5dc3) Thanks [@choyno](https://github.com/choyno)! - scope session approval for shell commands to the approved command

- [#5566](https://github.com/Bike4Mind/bike4mind/pull/5566) [`aee3b68`](https://github.com/Bike4Mind/bike4mind/commit/aee3b683f830087b8ca9ef272a54cd8c432ce8e6) Thanks [@michaeljymsgutierrez](https://github.com/michaeljymsgutierrez)! - lower sound-effects prompt cap to 450 chars

- [#5571](https://github.com/Bike4Mind/bike4mind/pull/5571) [`25c233f`](https://github.com/Bike4Mind/bike4mind/commit/25c233f13123129551704ef1906810bb9a3266a3) Thanks [@onoya](https://github.com/onoya)! - remove the unused Keep command handler

- [#5616](https://github.com/Bike4Mind/bike4mind/pull/5616) [`56ad0d4`](https://github.com/Bike4Mind/bike4mind/commit/56ad0d415fb07e69fb65105284014169e5463a5c) Thanks [@choyno](https://github.com/choyno)! - enforce the sandbox network allowlist at the sandbox boundary

- [#5641](https://github.com/Bike4Mind/bike4mind/pull/5641) [`bd09831`](https://github.com/Bike4Mind/bike4mind/commit/bd09831db3775906aee7aca9ba9fe421fd36f15e) Thanks [@julsanchez](https://github.com/julsanchez)! - match --allowedTools mcp__<server>__* against MCP tools

- [#5642](https://github.com/Bike4Mind/bike4mind/pull/5642) [`534bb10`](https://github.com/Bike4Mind/bike4mind/commit/534bb10a49564c827a6d6150045636de7f6c15c9) Thanks [@julsanchez](https://github.com/julsanchez)! - skip the folder-trust prompt on a host launch with a queued prompt

## 4.0.0

### Major Changes

- [#5483](https://github.com/Bike4Mind/bike4mind/pull/5483) [`bf81707`](https://github.com/Bike4Mind/bike4mind/commit/bf81707cf7211ad846748bc012454ec79e721504) Thanks [@choyno](https://github.com/choyno)! - require a bearer token for mcp serve --http

### Minor Changes

- [#5162](https://github.com/Bike4Mind/bike4mind/pull/5162) [`3d73686`](https://github.com/Bike4Mind/bike4mind/commit/3d7368634829f526d919c5b09bbb704d95c04348) Thanks [@julsanchez](https://github.com/julsanchez)! - upload local skills and publish them to the Skill Market

- [#5168](https://github.com/Bike4Mind/bike4mind/pull/5168) [`cb1220f`](https://github.com/Bike4Mind/bike4mind/commit/cb1220fd8fb877a50bd8a5cefbb9124794d2a1c0) Thanks [@julsanchez](https://github.com/julsanchez)! - add b4m skills push to import a SKILL.md as a skill

- [#5212](https://github.com/Bike4Mind/bike4mind/pull/5212) [`8541a8e`](https://github.com/Bike4Mind/bike4mind/commit/8541a8e776eacefc3f241e15060493355333cf92) Thanks [@jebie](https://github.com/jebie)! - load deferred tools via tool_reference on Anthropic models

- [#5219](https://github.com/Bike4Mind/bike4mind/pull/5219) [`d8bd931`](https://github.com/Bike4Mind/bike4mind/commit/d8bd931acf4e64c953a632f500c87c8040743686) Thanks [@michaeljymsgutierrez](https://github.com/michaeljymsgutierrez)! - serve solver tools from the stdio MCP server

- [#5315](https://github.com/Bike4Mind/bike4mind/pull/5315) [`758a71f`](https://github.com/Bike4Mind/bike4mind/commit/758a71f49506ea81f3e665f0e179e10b123d449c) Thanks [@TRAP-RCG](https://github.com/TRAP-RCG)! - add Bob site-read tools to the B4M MCP server

- [#5428](https://github.com/Bike4Mind/bike4mind/pull/5428) [`d0f839c`](https://github.com/Bike4Mind/bike4mind/commit/d0f839cb64f6db020c5184c038dca4a971cfed47) Thanks [@jebie](https://github.com/jebie)! - native tool search on Bedrock

- [#5430](https://github.com/Bike4Mind/bike4mind/pull/5430) [`ba24fb7`](https://github.com/Bike4Mind/bike4mind/commit/ba24fb71a1c8ef55208cd4799f380883d76329db) Thanks [@onoya](https://github.com/onoya)! - queue steering and follow-up messages with race-safe cancel

- [#5452](https://github.com/Bike4Mind/bike4mind/pull/5452) [`753dde5`](https://github.com/Bike4Mind/bike4mind/commit/753dde5096907966ae493c52748f38522a774fb6) Thanks [@vinchi777](https://github.com/vinchi777)! - collapse skill groups and list only SKILL.md as a skill

- [#5481](https://github.com/Bike4Mind/bike4mind/pull/5481) [`40fa1d2`](https://github.com/Bike4Mind/bike4mind/commit/40fa1d2890551fb9f2cf6933be3725652ee8e655) Thanks [@vinchi777](https://github.com/vinchi777)! - list every model-invocable skill in the agent prompt

### Patch Changes

- [#5240](https://github.com/Bike4Mind/bike4mind/pull/5240) [`06b1887`](https://github.com/Bike4Mind/bike4mind/commit/06b1887b08c3fc4544168b6421e5aacfd1509627) Thanks [@jarlacut](https://github.com/jarlacut)! - return retryable 503 when Ollama or local image listing fails

- [#5300](https://github.com/Bike4Mind/bike4mind/pull/5300) [`40c9433`](https://github.com/Bike4Mind/bike4mind/commit/40c9433f8be4b9c7df8bd1ddffe9d0fe24cb062e) Thanks [@vinchi777](https://github.com/vinchi777)! - show a started session before its worktree is ready

- [#5313](https://github.com/Bike4Mind/bike4mind/pull/5313) [`e9a2ece`](https://github.com/Bike4Mind/bike4mind/commit/e9a2ece4478baa42ad0a3e4d95752d8e79c7a9a5) Thanks [@onoya](https://github.com/onoya)! - run redaction, output cap and checkpoint in the tool gateway

- [#5460](https://github.com/Bike4Mind/bike4mind/pull/5460) [`0741792`](https://github.com/Bike4Mind/bike4mind/commit/074179264f77d6c72938e1d9769c906727d1b801) Thanks [@vinchi777](https://github.com/vinchi777)! - classify upstream caller errors

- [#5507](https://github.com/Bike4Mind/bike4mind/pull/5507) [`920dd45`](https://github.com/Bike4Mind/bike4mind/commit/920dd4527f5a7e68dab5043cf5ec6fef7f6eb9d4) Thanks [@jjmarfa](https://github.com/jjmarfa)! - report hearth hook stdin errors and failed POSTs

## 3.4.0

### Minor Changes

- [#5191](https://github.com/Bike4Mind/bike4mind/pull/5191) [`a68d013`](https://github.com/Bike4Mind/bike4mind/commit/a68d013d2a4c7a59268f3bfbb2ed9b343a0a36c0) Thanks [@jjmarfa](https://github.com/jjmarfa)! - Add the `decide` server tool to the CLI and shared tool schemas, with deployment-aware availability and permission handling.

- [#5154](https://github.com/Bike4Mind/bike4mind/pull/5154) [`2d33506`](https://github.com/Bike4Mind/bike4mind/commit/2d33506efd4f95460139dedb554780ac544be23c) Thanks [@julsanchez](https://github.com/julsanchez)! - export skills to Claude Code as SKILL.md and import SKILL.md into new skills

## 3.3.0

### Minor Changes

- [#4996](https://github.com/Bike4Mind/bike4mind/pull/4996) [`de55441`](https://github.com/Bike4Mind/bike4mind/commit/de554410692906f78ff0c6f51c6edbdb26b4b760) Thanks [@onoya](https://github.com/onoya)! - ask before retrying a sandbox-denied command outside the sandbox

- [#5161](https://github.com/Bike4Mind/bike4mind/pull/5161) [`ded54cd`](https://github.com/Bike4Mind/bike4mind/commit/ded54cd85be360b44f87070416c46c30918a627f) Thanks [@julsanchez](https://github.com/julsanchez)! - RemoteSkillSource: opt-in `includeImports` (Skill Market imports kept and marked `untrusted`, for hosts that run them wrapped as untrusted content) and `invalidate()` to refetch inside the TTL. CLI behaviour is unchanged.

## 3.2.0

### Minor Changes

- [#4966](https://github.com/Bike4Mind/bike4mind/pull/4966) [`167e186`](https://github.com/Bike4Mind/bike4mind/commit/167e186fb7ee88df6a07b6e3539a0a72c92e2f0f) Thanks [@onoya](https://github.com/onoya)! - typed response schemas for quest plans, quest timeout and groups

### Patch Changes

- [#4969](https://github.com/Bike4Mind/bike4mind/pull/4969) [`697c9a6`](https://github.com/Bike4Mind/bike4mind/commit/697c9a6326b28232ecb44befe662b0dcbc8de617) Thanks [@erikbethke](https://github.com/erikbethke)! - match the MCP Registry name casing to the Bike4Mind org login

- [#4989](https://github.com/Bike4Mind/bike4mind/pull/4989) [`6a2291f`](https://github.com/Bike4Mind/bike4mind/commit/6a2291f29592aff2a57f1d48b88d105b90d10a7b) Thanks [@onoya](https://github.com/onoya)! - derive tool policy from per-tool descriptors in a tool gateway

- [#4991](https://github.com/Bike4Mind/bike4mind/pull/4991) [`06f2578`](https://github.com/Bike4Mind/bike4mind/commit/06f2578e3753ee70ad8df59b3b3ed16fd6c754a1) Thanks [@michaeljymsgutierrez](https://github.com/michaeljymsgutierrez)! - extract the CLI tool search into b4m-core/agents

## 3.1.0

### Minor Changes

- [#4935](https://github.com/Bike4Mind/bike4mind/pull/4935) [`5a491df`](https://github.com/Bike4Mind/bike4mind/commit/5a491df942d3af2691ee0d2873aa77128efd5285) Thanks [@onoya](https://github.com/onoya)! - add create_artifact tool to the B4M MCP server

## 3.0.0

### Major Changes

- [#4331](https://github.com/Bike4Mind/bike4mind/pull/4331) [`0cbe715`](https://github.com/Bike4Mind/bike4mind/commit/0cbe71548676fdbe7647fef37058133753b426e8) Thanks [@dea0030](https://github.com/dea0030)! - require an explicit authOrigin on ToolContext

- [#4724](https://github.com/Bike4Mind/bike4mind/pull/4724) [`6711c5f`](https://github.com/Bike4Mind/bike4mind/commit/6711c5fe5f8d9c9f1d37e5ba7739fd9a3678a13a) Thanks [@onoya](https://github.com/onoya)! - serve generated media through short-lived signed URLs

### Minor Changes

- [#4187](https://github.com/Bike4Mind/bike4mind/pull/4187) [`8ad3249`](https://github.com/Bike4Mind/bike4mind/commit/8ad32497393db0a4a0d01b419ca398a276d46b11) Thanks [@vinchi777](https://github.com/vinchi777)! - emit a toolStarted frame when a tool call opens

- [#4210](https://github.com/Bike4Mind/bike4mind/pull/4210) [`b9a1e41`](https://github.com/Bike4Mind/bike4mind/commit/b9a1e41588a85d9ff0f38447c84bfc403880cdbf) Thanks [@julsanchez](https://github.com/julsanchez)! - fail send_message on errored/stopped turns and stop the turn on cancel

- [#4211](https://github.com/Bike4Mind/bike4mind/pull/4211) [`9f7195a`](https://github.com/Bike4Mind/bike4mind/commit/9f7195a28ff0128a595428a065bdf3a8c986c0bf) Thanks [@julsanchez](https://github.com/julsanchez)! - add a typed @bike4mind/sdk client generated from the OpenAPI spec

- [#4670](https://github.com/Bike4Mind/bike4mind/pull/4670) [`70eb763`](https://github.com/Bike4Mind/bike4mind/commit/70eb7633ee731cce9f4a41667cccd0e37bd87419) Thanks [@vinchi777](https://github.com/vinchi777)! - add the Electron desktop client

- [#4671](https://github.com/Bike4Mind/bike4mind/pull/4671) [`e522492`](https://github.com/Bike4Mind/bike4mind/commit/e5224921043739026e3a234e9dd29e6d5f8ee7b5) Thanks [@julsanchez](https://github.com/julsanchez)! - add the Skill Market (publish, safety scan, review, import, rate)

- [#4694](https://github.com/Bike4Mind/bike4mind/pull/4694) [`eb0a121`](https://github.com/Bike4Mind/bike4mind/commit/eb0a121eb1e0b31f9f5359c984b20d8b6b9fdec9) Thanks [@onoya](https://github.com/onoya)! - stream assistant text to the TUI as it arrives

- [#4725](https://github.com/Bike4Mind/bike4mind/pull/4725) [`89ed029`](https://github.com/Bike4Mind/bike4mind/commit/89ed029b1cccec68a5651b3843da2a769e1746ea) Thanks [@julsanchez](https://github.com/julsanchez)! - show Bike4Mind account skills in Customize and the picker

- [#4768](https://github.com/Bike4Mind/bike4mind/pull/4768) [`0d96e9e`](https://github.com/Bike4Mind/bike4mind/commit/0d96e9e68a8082930b44ddf7153523f77532efb8) Thanks [@onoya](https://github.com/onoya)! - add publish_artifact tool to the B4M MCP server

- [#4772](https://github.com/Bike4Mind/bike4mind/pull/4772) [`6ea5a12`](https://github.com/Bike4Mind/bike4mind/commit/6ea5a12fd1255269b4b78ece0b2db57e46b350be) Thanks [@onoya](https://github.com/onoya)! - repair the transcript before every model request

- [#4786](https://github.com/Bike4Mind/bike4mind/pull/4786) [`0c814ff`](https://github.com/Bike4Mind/bike4mind/commit/0c814ffd06baa6d5f9199c8c9eaaee07a137f1c6) Thanks [@onoya](https://github.com/onoya)! - typed model-call errors and one retry decision

- [#4863](https://github.com/Bike4Mind/bike4mind/pull/4863) [`0bab465`](https://github.com/Bike4Mind/bike4mind/commit/0bab4656ac106d0513dc34a53e789ae03bd76430) Thanks [@vinchi777](https://github.com/vinchi777)! - report reasoning tokens in the completions usage event

- [#4899](https://github.com/Bike4Mind/bike4mind/pull/4899) [`f0bb340`](https://github.com/Bike4Mind/bike4mind/commit/f0bb3402751dc6f7dd9c514b0b8e32dad97ef4c5) Thanks [@onoya](https://github.com/onoya)! - route every CLI-built tool through the permission wrapper

### Patch Changes

- [#4372](https://github.com/Bike4Mind/bike4mind/pull/4372) [`57a3bdb`](https://github.com/Bike4Mind/bike4mind/commit/57a3bdb8e9ae0004ce01d384dfcd2fcd827c1e33) Thanks [@erikbethke](https://github.com/erikbethke)! - one picker row per model, keyboard-selectable cards, catalog-only Gemini ids

- [#4414](https://github.com/Bike4Mind/bike4mind/pull/4414) [`d075a46`](https://github.com/Bike4Mind/bike4mind/commit/d075a46d5310069e45521a88928ec9ac710b325e) Thanks [@jarlacut](https://github.com/jarlacut)! - return real HTTP status for pre-stream completion failures

- [#4466](https://github.com/Bike4Mind/bike4mind/pull/4466) [`48016b1`](https://github.com/Bike4Mind/bike4mind/commit/48016b142b5168e849acf2454b2421ff0747cd0d) Thanks [@erikbethke](https://github.com/erikbethke)! - add explicit uploadFile for local-file uploads

- [#4599](https://github.com/Bike4Mind/bike4mind/pull/4599) [`37a8844`](https://github.com/Bike4Mind/bike4mind/commit/37a8844e98868251b1725987d427f8810c86faeb) Thanks [@michaeljymsgutierrez](https://github.com/michaeljymsgutierrez)! - rate-limit WS JWT completions at the cli cap

- [#4698](https://github.com/Bike4Mind/bike4mind/pull/4698) [`80a4077`](https://github.com/Bike4Mind/bike4mind/commit/80a4077b2690c53e5ae8b2e881c55e049c11fc05) Thanks [@onoya](https://github.com/onoya)! - make the @ file crawl async, bounded and gitignore-correct

- [#4705](https://github.com/Bike4Mind/bike4mind/pull/4705) [`abe12eb`](https://github.com/Bike4Mind/bike4mind/commit/abe12ebe0f3ef3f6ff3f1e9badedcac156cece48) Thanks [@onoya](https://github.com/onoya)! - start the CLI faster by skipping the update wait and heavy imports

- [#4709](https://github.com/Bike4Mind/bike4mind/pull/4709) [`22e6f85`](https://github.com/Bike4Mind/bike4mind/commit/22e6f85410139977e665ba89a42766dfa136e30d) Thanks [@onoya](https://github.com/onoya)! - stop token counting, checkpoint git and @ file reads from freezing the TUI

- [#4716](https://github.com/Bike4Mind/bike4mind/pull/4716) [`d8018c3`](https://github.com/Bike4Mind/bike4mind/commit/d8018c3be42b71e394dd4de07e5e0d7d126f78c5) Thanks [@jarlacut](https://github.com/jarlacut)! - hide and reject unusable Bedrock models

- [#4733](https://github.com/Bike4Mind/bike4mind/pull/4733) [`8b8fb20`](https://github.com/Bike4Mind/bike4mind/commit/8b8fb20167f5905631212800ffb27517412cdccb) Thanks [@onoya](https://github.com/onoya)! - run ! shell commands without freezing the TUI

- [#4805](https://github.com/Bike4Mind/bike4mind/pull/4805) [`bef1cdf`](https://github.com/Bike4Mind/bike4mind/commit/bef1cdfe235fa4dcb1e83b2c34f1854b9a601b69) Thanks [@erikbethke](https://github.com/erikbethke)! - declare BUSL-1.1 license on the CLI and SDK packages

- [#4813](https://github.com/Bike4Mind/bike4mind/pull/4813) [`91f136e`](https://github.com/Bike4Mind/bike4mind/commit/91f136e63f596f7cc06162754a3c55c7d701457a) Thanks [@erikbethke](https://github.com/erikbethke)! - point model aliases at active models

- [#4896](https://github.com/Bike4Mind/bike4mind/pull/4896) [`f26469d`](https://github.com/Bike4Mind/bike4mind/commit/f26469da76796c614c0a3d47cfc3b71a671fac49) Thanks [@onoya](https://github.com/onoya)! - run MCP, skill and other wrapped tools instead of rejecting them

- [#4906](https://github.com/Bike4Mind/bike4mind/pull/4906) [`20607df`](https://github.com/Bike4Mind/bike4mind/commit/20607df0e21e734bdf9d0dcbea573297f5d1bbd2) Thanks [@onoya](https://github.com/onoya)! - stop signing users out on transient or racing token refreshes

## 2.1.0

### Minor Changes

- [#4039](https://github.com/Bike4Mind/bike4mind/pull/4039) [`766aef9`](https://github.com/Bike4Mind/bike4mind/commit/766aef961bc8b721247f51a53b8f1f8ecb052aa3) Thanks [@jjmarfa](https://github.com/jjmarfa)! - return datalake_tag from GET /api/v1/data-lakes

- [#4041](https://github.com/Bike4Mind/bike4mind/pull/4041) [`d926531`](https://github.com/Bike4Mind/bike4mind/commit/d926531cee78330864ca4144ba303a6b0a3c64b6) Thanks [@vinchi777](https://github.com/vinchi777)! - add generate_image MCP tool

- [#4054](https://github.com/Bike4Mind/bike4mind/pull/4054) [`5d1d429`](https://github.com/Bike4Mind/bike4mind/commit/5d1d42996972fa555319d56d8bda375bf9d4eb2c) Thanks [@julsanchez](https://github.com/julsanchez)! - add list, get and create project tools to the MCP server

- [#4056](https://github.com/Bike4Mind/bike4mind/pull/4056) [`20adbdd`](https://github.com/Bike4Mind/bike4mind/commit/20adbdd525e80075f9d7dadf810de4ad65e83fca) Thanks [@julsanchez](https://github.com/julsanchez)! - add rename/clone/delete notebook tools to mcp serve

- [#4109](https://github.com/Bike4Mind/bike4mind/pull/4109) [`1d78b45`](https://github.com/Bike4Mind/bike4mind/commit/1d78b4565729be4bd00b676e09080c3768743101) Thanks [@onoya](https://github.com/onoya)! - report send_message progress while the reply is generated

- [#4111](https://github.com/Bike4Mind/bike4mind/pull/4111) [`8fa77ac`](https://github.com/Bike4Mind/bike4mind/commit/8fa77acfb4991a300fd63ca9e7adf6758d2bb367) Thanks [@onoya](https://github.com/onoya)! - expose Briefcase prompts as MCP prompts

### Patch Changes

- [#3961](https://github.com/Bike4Mind/bike4mind/pull/3961) [`658303a`](https://github.com/Bike4Mind/bike4mind/commit/658303af566aece2e8fdc716a96a984a34abb3e7) Thanks [@vinchi777](https://github.com/vinchi777)! - bound the live trace under an open prompt and keep the trace on abort

- [#3962](https://github.com/Bike4Mind/bike4mind/pull/3962) [`34f491c`](https://github.com/Bike4Mind/bike4mind/commit/34f491c62e641d1121c15923364a8ec162512cdc) Thanks [@jjmarfa](https://github.com/jjmarfa)! - calibrate CLI token estimates to the session model

- [#3972](https://github.com/Bike4Mind/bike4mind/pull/3972) [`f3f5853`](https://github.com/Bike4Mind/bike4mind/commit/f3f585305efb9c7053c1901fda332584a9af3d7b) Thanks [@julsanchez](https://github.com/julsanchez)! - raise sharp and shell-quote overrides past new advisories

- [#3976](https://github.com/Bike4Mind/bike4mind/pull/3976) [`d3690b4`](https://github.com/Bike4Mind/bike4mind/commit/d3690b461873e0f11989284a6f1d8f66e32ebe7f) Thanks [@onoya](https://github.com/onoya)! - bump @modelcontextprotocol/sdk past GHSA-6qxp-vccf-f47h

- [#4047](https://github.com/Bike4Mind/bike4mind/pull/4047) [`8af61ce`](https://github.com/Bike4Mind/bike4mind/commit/8af61ce21605847ddceb5d9d3b5901ba7706d19f) Thanks [@jarlacut](https://github.com/jarlacut)! - type AgentStep toolInput as unknown

- [#4122](https://github.com/Bike4Mind/bike4mind/pull/4122) [`0838962`](https://github.com/Bike4Mind/bike4mind/commit/0838962cc87930266d8b4918c081b3dc4bade3eb) Thanks [@julsanchez](https://github.com/julsanchez)! - stop API keys posting as the human actor, record event origin, validate delegations

- [#4139](https://github.com/Bike4Mind/bike4mind/pull/4139) [`e9afd46`](https://github.com/Bike4Mind/bike4mind/commit/e9afd4637c67a4fee0c1a25a5dae8f0d8eab6e61) Thanks [@julsanchez](https://github.com/julsanchez)! - stop streaming tagged reasoning text to completions callers

## 2.0.0

### Major Changes

- [#3884](https://github.com/Bike4Mind/bike4mind/pull/3884) [`31d4623`](https://github.com/Bike4Mind/bike4mind/commit/31d46236619fd7e0c2be3f3bc4d34ee69314e682) Thanks [@onoya](https://github.com/onoya)! - deliver all generated audio through one shared module, by URL when oversized

### Patch Changes

- [#3858](https://github.com/Bike4Mind/bike4mind/pull/3858) [`ad14801`](https://github.com/Bike4Mind/bike4mind/commit/ad14801acd6de3230b2dc9819586f402ae047cb4) Thanks [@juicewaa](https://github.com/juicewaa)! - derive quest reply text from replies[] on poll and wait bodies

## 1.4.0

### Minor Changes

- [#3836](https://github.com/Bike4Mind/bike4mind/pull/3836) [`2483e86`](https://github.com/Bike4Mind/bike4mind/commit/2483e86cb8ac92ed12fd719140337416b7947381) Thanks [@onoya](https://github.com/onoya)! - async post-edit diagnostics loop

- [#3843](https://github.com/Bike4Mind/bike4mind/pull/3843) [`2c3ed54`](https://github.com/Bike4Mind/bike4mind/commit/2c3ed543d7d596805a352a0e93a1cbe124d09d9d) Thanks [@onoya](https://github.com/onoya)! - add MCP text to speech tool

- [#3851](https://github.com/Bike4Mind/bike4mind/pull/3851) [`07d3d0d`](https://github.com/Bike4Mind/bike4mind/commit/07d3d0dabe5d7b79575aa5da18838d2c313c63bb) Thanks [@vinchi777](https://github.com/vinchi777)! - accept the b4m-desktop client in the device flow

- [#3865](https://github.com/Bike4Mind/bike4mind/pull/3865) [`0beaa0e`](https://github.com/Bike4Mind/bike4mind/commit/0beaa0e53469277116632c1c46055bdbfe904ccb) Thanks [@julsanchez](https://github.com/julsanchez)! - add data lake tools to b4m mcp serve

### Patch Changes

- [#3698](https://github.com/Bike4Mind/bike4mind/pull/3698) [`3412bf6`](https://github.com/Bike4Mind/bike4mind/commit/3412bf663a5068ed68e712d276790e00754eb7db) Thanks [@jjmarfa](https://github.com/jjmarfa)! - distinguish a missing credential from an expired session

- [#3747](https://github.com/Bike4Mind/bike4mind/pull/3747) [`fc67333`](https://github.com/Bike4Mind/bike4mind/commit/fc673338c4450638acb93708a423298141b98e28) Thanks [@julsanchez](https://github.com/julsanchez)! - escape untrusted text in CLI approval and question prompts

- [#3749](https://github.com/Bike4Mind/bike4mind/pull/3749) [`52c290e`](https://github.com/Bike4Mind/bike4mind/commit/52c290eb2a6812aaaee1c47fd321ca2301dbd99f) Thanks [@julsanchez](https://github.com/julsanchez)! - name a missing verification URL and strip control chars from login strings

- [#3837](https://github.com/Bike4Mind/bike4mind/pull/3837) [`9d7b298`](https://github.com/Bike4Mind/bike4mind/commit/9d7b298a2b71380b1f3202f50b230e5ef33ac4e9) Thanks [@jjmarfa](https://github.com/jjmarfa)! - isolate API-key chat sessions from the user's open notebook

- [#3872](https://github.com/Bike4Mind/bike4mind/pull/3872) [`061bb61`](https://github.com/Bike4Mind/bike4mind/commit/061bb61868b98e855f72aaf29d61d469b93ea88c) Thanks [@onoya](https://github.com/onoya)! - restore the model after a custom-command model override

## 1.3.0

### Minor Changes

- [#3703](https://github.com/Bike4Mind/bike4mind/pull/3703) [`31f1547`](https://github.com/Bike4Mind/bike4mind/commit/31f15478fe43bea7b7d76a4104d87cf9abf812d7) Thanks [@julsanchez](https://github.com/julsanchez)! - name the bound account on login and only auto-open same-origin verification URLs

- [#3708](https://github.com/Bike4Mind/bike4mind/pull/3708) [`2628352`](https://github.com/Bike4Mind/bike4mind/commit/2628352ca0036977581c53846d3b2b6133fc1e78) Thanks [@julsanchez](https://github.com/julsanchez)! - require approval of each repo MCP server definition before spawning

### Patch Changes

- [#3394](https://github.com/Bike4Mind/bike4mind/pull/3394) [`fb13127`](https://github.com/Bike4Mind/bike4mind/commit/fb13127fa17159715f2465edc13aa79ba9fbb371) Thanks [@cleffrem-dev](https://github.com/cleffrem-dev)! - scan artifact tags, titles and tool-output results in linear time

- [#3605](https://github.com/Bike4Mind/bike4mind/pull/3605) [`3b49048`](https://github.com/Bike4Mind/bike4mind/commit/3b49048715891aac4f5d427f717980c5626bd4d3) Thanks [@onoya](https://github.com/onoya)! - bump axios to 1.20.0 for seven high-severity advisories

- [#3701](https://github.com/Bike4Mind/bike4mind/pull/3701) [`71cb783`](https://github.com/Bike4Mind/bike4mind/commit/71cb7835d59579ea20349dfa9988ac015c2eae5f) Thanks [@julsanchez](https://github.com/julsanchez)! - ignore a model-supplied confirmedFuzzyHash in edit_local_file

- [#3706](https://github.com/Bike4Mind/bike4mind/pull/3706) [`edfe671`](https://github.com/Bike4Mind/bike4mind/commit/edfe6718c78309af24d2057d0d428e5dea7f208d) Thanks [@erikbethke](https://github.com/erikbethke)! - bump vulnerable dependencies (HIGH)

## 1.2.0

### Minor Changes

- [#3036](https://github.com/Bike4Mind/bike4mind/pull/3036) [`31e0dd9`](https://github.com/Bike4Mind/bike4mind/commit/31e0dd9a905a7a125f7489efc951a7d21157bc17) Thanks [@julsanchez](https://github.com/julsanchez)! - harden the CLI trust boundary against a hostile cloned repo

  Behavior changes (all user-visible effects of hardening the CLI against an untrusted clone):

  - The shared utils barrel no longer runs `dotenv.config()` on import, so a project-local `.env` is no longer auto-loaded. Configuration now resolves from the real process environment. Set the variables in your shell (or your process manager) instead of relying on a cwd `.env`.
  - Non-YAML frontmatter in a skill, command, or agent file (e.g. a `---js` fence) no longer evaluates; such frontmatter is treated as empty instead of running code at load time.
  - A `--session-id`/`--resume` value outside the strict session-id charset is now rejected up front rather than used as a filesystem path component.
  - A project skill/command/agent whose file is a symlink escaping the project root is refused when loading from an untrusted checkout.
  - A `global` or `remote` skill whose name is reserved (a built-in or live feature/plugin command) is no longer advertised to the model or invokable, matching the dispatch gate.
  - Agent lifecycle hooks (PreToolUse/PostToolUse/Stop and friends) that previously ran their shell command unprompted are now gated through the same permission prompt as any other shell command, and can be denied. Trusting the project folder loads the hook definitions; it no longer pre-authorizes the commands they carry.
  - A `.b4m/checkpoints.json` whose root is not an object (e.g. a committed `[]`) no longer overwrites the metadata container, so checkpoints created after such a file is read are kept across restarts instead of being silently discarded.

- [#3173](https://github.com/Bike4Mind/bike4mind/pull/3173) [`c5caa17`](https://github.com/Bike4Mind/bike4mind/commit/c5caa1792c8d7bb54da303842d74aa0e76ecee86) Thanks [@julsanchez](https://github.com/julsanchez)! - Harden the CLI sandbox network gate. Network egress is now fail-closed by default: with the sandbox enabled, all IP egress is denied unless it is explicitly turned on, and the runtime treats network as enabled only when a filtering proxy is actually running (no command sequence can leave the flag on with no proxy). Adds a `/sandbox:network <on|off>` command to toggle egress at runtime. When enabled, HTTP(S)_PROXY-aware clients are filtered against the allowed-domain list; raw sockets bypass the proxy, so leave egress off to deny all outbound connections.

### Patch Changes

- [#3172](https://github.com/Bike4Mind/bike4mind/pull/3172) [`319d72b`](https://github.com/Bike4Mind/bike4mind/commit/319d72b4431751e1531015bfa2e2111ee071865a) Thanks [@julsanchez](https://github.com/julsanchez)! - escape control chars in the permission-prompt Arguments block

- [#3173](https://github.com/Bike4Mind/bike4mind/pull/3173) [`c5caa17`](https://github.com/Bike4Mind/bike4mind/commit/c5caa1792c8d7bb54da303842d74aa0e76ecee86) Thanks [@julsanchez](https://github.com/julsanchez)! - confine sandbox writable root and honor network.enabled

- [#3177](https://github.com/Bike4Mind/bike4mind/pull/3177) [`052574d`](https://github.com/Bike4Mind/bike4mind/commit/052574d726ef6bdd2042f07b592e404135f34774) Thanks [@julsanchez](https://github.com/julsanchez)! - re-confirm silent fuzzy edit_local_file edits under trust/auto-accept

- [#3178](https://github.com/Bike4Mind/bike4mind/pull/3178) [`cdab71d`](https://github.com/Bike4Mind/bike4mind/commit/cdab71dd2e14ad509746f7a037d11c2b9601cf66) Thanks [@julsanchez](https://github.com/julsanchez)! - authenticate the bridge peer before disclosing hookSecret

- [#3218](https://github.com/Bike4Mind/bike4mind/pull/3218) [`9050e73`](https://github.com/Bike4Mind/bike4mind/commit/9050e73ced9ca0c6c9d6344abcc5f8346841fc04) Thanks [@julsanchez](https://github.com/julsanchez)! - escape Unicode bidi/isolate overrides in the permission prompt

## 1.1.0

### Minor Changes

- [#3035](https://github.com/Bike4Mind/bike4mind/pull/3035) [`fce5f89`](https://github.com/Bike4Mind/bike4mind/commit/fce5f89e763183642afcce37706252073aa20baf) Thanks [@julsanchez](https://github.com/julsanchez)! - gate repo config, MCP, hooks and skills behind a per-project trust decision

### Patch Changes

- [#2848](https://github.com/Bike4Mind/bike4mind/pull/2848) [`c6c35c3`](https://github.com/Bike4Mind/bike4mind/commit/c6c35c3ac15cf06526b4503bf4a18cef7a929b30) Thanks [@choyno](https://github.com/choyno)! - surface the credit-exhaustion classifier and emit type on both chat surfaces

- [#3058](https://github.com/Bike4Mind/bike4mind/pull/3058) [`c2ff307`](https://github.com/Bike4Mind/bike4mind/commit/c2ff307506fc29e14b7d88fabb0dce89f01a2085) Thanks [@onoya](https://github.com/onoya)! - report omitted research file references

- [#3112](https://github.com/Bike4Mind/bike4mind/pull/3112) [`b9ddc38`](https://github.com/Bike4Mind/bike4mind/commit/b9ddc386391140d6bdd30ee5b00ba8324f68b98a) Thanks [@julsanchez](https://github.com/julsanchez)! - route every model-callable tool through the permission wrapper and shared path validator

## 1.0.0

### Major Changes

- [#2778](https://github.com/Bike4Mind/bike4mind/pull/2778) [`f3d4563`](https://github.com/Bike4Mind/bike4mind/commit/f3d4563c442e4471fd37d3bf35baac96095f5fc5) Thanks [@onoya](https://github.com/onoya)! - keep the LLM tool closure out of the package barrel

### Patch Changes

- [#2823](https://github.com/Bike4Mind/bike4mind/pull/2823) [`a4e980d`](https://github.com/Bike4Mind/bike4mind/commit/a4e980d956c721aa734dde981420adcb4bfaa243) Thanks [@onoya](https://github.com/onoya)! - escape dynamic regex inputs and guard dynamic object writes

## 0.22.0

### Minor Changes

- [#2762](https://github.com/Bike4Mind/bike4mind/pull/2762) [`adc900a`](https://github.com/Bike4Mind/bike4mind/commit/adc900ab152e00d3324bc228ac73c98a5cb5e2ef) Thanks [@maconard](https://github.com/maconard)! - add DeepSeek as a first-party provider and close Moonshot gaps

## 0.21.0

### Minor Changes

- [#2417](https://github.com/Bike4Mind/bike4mind/pull/2417) [`b85c4ae`](https://github.com/Bike4Mind/bike4mind/commit/b85c4aea800dd4513ca3c749d6dd80705d7c21e6) Thanks [@ken-b4m](https://github.com/ken-b4m)! - add caller-supplied systemPrompt field to POST /api/chat

### Patch Changes

- [#2076](https://github.com/Bike4Mind/bike4mind/pull/2076) [`0b11eb7`](https://github.com/Bike4Mind/bike4mind/commit/0b11eb73ef02ce7acbf9fdfab991e36cec755ef7) Thanks [@TRAP-RCG](https://github.com/TRAP-RCG)! - make the published package installable, and add the MCP registry entry

- [#2138](https://github.com/Bike4Mind/bike4mind/pull/2138) [`9c5588c`](https://github.com/Bike4Mind/bike4mind/commit/9c5588c25e8025755ebe0eab77c4af208ef27538) Thanks [@onoya](https://github.com/onoya)! - derive every sub-quest status surface from one enum

- [#2345](https://github.com/Bike4Mind/bike4mind/pull/2345) [`e285e73`](https://github.com/Bike4Mind/bike4mind/commit/e285e738ff13227869492811f1a10865d6d82f03) Thanks [@vinchi777](https://github.com/vinchi777)! - hide gemini-2.5-flash and redirect pinned sessions

- [#2379](https://github.com/Bike4Mind/bike4mind/pull/2379) [`9e88972`](https://github.com/Bike4Mind/bike4mind/commit/9e889727a1d83a25e38ccec9354c6ffbb2150b70) Thanks [@vinchi777](https://github.com/vinchi777)! - skip npm's audit when removing a plugin

## 0.20.2

### Patch Changes

- [#1801](https://github.com/Bike4Mind/bike4mind/pull/1801) [`e49346a`](https://github.com/Bike4Mind/bike4mind/commit/e49346a617d10bc8ec15b05e0626975d85e2a720) Thanks [@onoya](https://github.com/onoya)! - stop benign concurrent refreshes from revoking healthy sessions

- [#1886](https://github.com/Bike4Mind/bike4mind/pull/1886) [`e7d93b8`](https://github.com/Bike4Mind/bike4mind/commit/e7d93b8ff0a10b16ad54b93eafea3f5681eec4b4) Thanks [@onoya](https://github.com/onoya)! - discover skills and agents behind symlinks

- [#1891](https://github.com/Bike4Mind/bike4mind/pull/1891) [`7edcf84`](https://github.com/Bike4Mind/bike4mind/commit/7edcf84060227e9384274dccbbde54c197d25425) Thanks [@onoya](https://github.com/onoya)! - stop reasoning from starving the visible answer

## 0.20.1

### Patch Changes

- Updated dependencies [[`c7b5854`](https://github.com/Bike4Mind/bike4mind/commit/c7b5854b3a02afdcd4d8c480d93f1005d5ee47c6)]:
  - @bike4mind/hearth@0.3.0

## 0.20.0

### Minor Changes

- [#672](https://github.com/Bike4Mind/bike4mind/pull/672) [`b102c56`](https://github.com/Bike4Mind/bike4mind/commit/b102c56e0599dc4465c6935f016fe453cac92f11) Thanks [@vinchi777](https://github.com/vinchi777)! - use SSE-only transport for LLM completions

  Completions no longer attempt the WebSocket transport, which fixed the indefinite
  "thinking" hang on stacks whose realtime relay emits `streamed_chat_completion`
  instead of the CLI's chunk protocol. Two WebSocket-only capabilities go with it:
  the Keep command relay (web HUD executing commands on the local machine) and
  WebSocket-based server-side tool execution (tools now run CLI-side). Feature
  modules that consume realtime events (Tavern's activity stream) keep their socket.

- [#1090](https://github.com/Bike4Mind/bike4mind/pull/1090) [`38a8ba8`](https://github.com/Bike4Mind/bike4mind/commit/38a8ba8ebd7bf047916ed3df399bda5b5893a488) Thanks [@erikbethke](https://github.com/erikbethke)! - Treat Hearth log content as data, never instructions

  Every `hearth_*` read now arrives inside an envelope marking it untrusted, and the
  system prompt states that log content is data to report rather than instructions
  to follow, that a delegation is a request to surface rather than an authorization
  to execute, and that only the user directs the agent's actions. Channel names are
  covered as well as event bodies: a name is 200 characters of unfiltered text
  writable by any `hearth:write` holder, and the agent is told to read channels
  first, so it was the earliest attacker-controlled string in a session.

  Not named `pr-1090.md` deliberately. The auto-changeset workflow owns `pr-<N>.md`
  files and only clears a stale one when the PR type becomes non-publishable, so a
  retitle from `feat(hearth)` to `feat(cli)` left a bump for `@bike4mind/hearth`
  in place - a package this change does not touch. A manually-named changeset is
  outside the workflow's management and is what the repo already does for
  cli-sse-only-transport.md.

- [#606](https://github.com/Bike4Mind/bike4mind/pull/606) [`93c2e0e`](https://github.com/Bike4Mind/bike4mind/commit/93c2e0e5e71c246cf379caac576974c165f5a1c5) Thanks [@vinchi777](https://github.com/vinchi777)! - re-inject live workflow state into context each turn

- [#629](https://github.com/Bike4Mind/bike4mind/pull/629) [`7c7422e`](https://github.com/Bike4Mind/bike4mind/commit/7c7422e6273b12e68c34bcc652a693bc52719c11) Thanks [@jjmarfa](https://github.com/jjmarfa)! - enrich the offline local handoff fallback

- [#669](https://github.com/Bike4Mind/bike4mind/pull/669) [`8effb75`](https://github.com/Bike4Mind/bike4mind/commit/8effb754095aa58a1fbcb70a416e7e03151b38ab) Thanks [@vinchi777](https://github.com/vinchi777)! - load persisted workflow state on session resume ([#593](https://github.com/Bike4Mind/bike4mind/issues/593))

- [#671](https://github.com/Bike4Mind/bike4mind/pull/671) [`a627407`](https://github.com/Bike4Mind/bike4mind/commit/a627407f1c5b1ca68da0e91e1584cca19df90cb3) Thanks [@vinchi777](https://github.com/vinchi777)! - add /model command to switch models directly

- [#697](https://github.com/Bike4Mind/bike4mind/pull/697) [`5beb2cc`](https://github.com/Bike4Mind/bike4mind/commit/5beb2cc807df26706056700bebb9c0d3f9a109e6) Thanks [@erikbethke](https://github.com/erikbethke)! - add hearth feature module with event log tools and Claude Code hook

- [#702](https://github.com/Bike4Mind/bike4mind/pull/702) [`0d81f58`](https://github.com/Bike4Mind/bike4mind/commit/0d81f5886f9053706451bbe527430226ebabe615) Thanks [@maconard](https://github.com/maconard)! - add b4m mcp serve to expose bike4mind as an mcp server

- [#714](https://github.com/Bike4Mind/bike4mind/pull/714) [`b066c96`](https://github.com/Bike4Mind/bike4mind/commit/b066c96cc20a2ec518aad8718ae199e01b310741) Thanks [@cleffrem-dev](https://github.com/cleffrem-dev)! - plugin system for external feature modules

- [#718](https://github.com/Bike4Mind/bike4mind/pull/718) [`d3d47a7`](https://github.com/Bike4Mind/bike4mind/commit/d3d47a7c3d8c52a2d18d189bdf7ad43b68e87307) Thanks [@jjmarfa](https://github.com/jjmarfa)! - widen handoff conversation window to head + tail

- [#911](https://github.com/Bike4Mind/bike4mind/pull/911) [`b30d4af`](https://github.com/Bike4Mind/bike4mind/commit/b30d4af0561241ec08dda8de91a4fa31ec368c26) Thanks [@jjmarfa](https://github.com/jjmarfa)! - expose file, project and artifact MCP resources

### Patch Changes

- [#603](https://github.com/Bike4Mind/bike4mind/pull/603) [`1f53b07`](https://github.com/Bike4Mind/bike4mind/commit/1f53b07e25ea79e8de334d0200a9ac8f1ab9ffdd) Thanks [@onoya](https://github.com/onoya)! - sync durable workflow state each turn so compaction keeps it

- [#605](https://github.com/Bike4Mind/bike4mind/pull/605) [`e7bb9dc`](https://github.com/Bike4Mind/bike4mind/commit/e7bb9dc2874c0876b098f4373b73023009078a86) Thanks [@onoya](https://github.com/onoya)! - invalidate usage cache when /compact swaps the session

- [#637](https://github.com/Bike4Mind/bike4mind/pull/637) [`61df8ce`](https://github.com/Bike4Mind/bike4mind/commit/61df8ced554f980d9e18390e694e07c0362bef1a) Thanks [@onoya](https://github.com/onoya)! - declare transitive npm deps bundled from @bike4mind/* packages

- [#670](https://github.com/Bike4Mind/bike4mind/pull/670) [`6e8d3ba`](https://github.com/Bike4Mind/bike4mind/commit/6e8d3ba7e944e937854aab26e7729d7114c9b329) Thanks [@vinchi777](https://github.com/vinchi777)! - repaint live frame on terminal resize

- [#793](https://github.com/Bike4Mind/bike4mind/pull/793) [`d083562`](https://github.com/Bike4Mind/bike4mind/commit/d08356278004a036c0c90d079b655ecb8260ba21) Thanks [@onoya](https://github.com/onoya)! - stop bundling server-only services/utils code into the CLI ([#660](https://github.com/Bike4Mind/bike4mind/issues/660))

- [#809](https://github.com/Bike4Mind/bike4mind/pull/809) [`88f7d2f`](https://github.com/Bike4Mind/bike4mind/commit/88f7d2f92ca825a34c16fc4ff991abcd5a5c1ed8) Thanks [@poysama](https://github.com/poysama)! - remediate transitive Dependabot vulns via pnpm overrides

- Updated dependencies [[`e565ba9`](https://github.com/Bike4Mind/bike4mind/commit/e565ba9e34555694eb58ef608a38dc9aba210989), [`7649b72`](https://github.com/Bike4Mind/bike4mind/commit/7649b72711987dc50e07b21cb0659c4b32f56221), [`a25e9ff`](https://github.com/Bike4Mind/bike4mind/commit/a25e9ff98a714cbca6980a8902e309bb6263de5e), [`04f4964`](https://github.com/Bike4Mind/bike4mind/commit/04f4964b1630bdf1e5cd178d7d6bff1bc28adb58), [`8a899b2`](https://github.com/Bike4Mind/bike4mind/commit/8a899b26677a9fab54b5652ba9c06f429b2a5abe), [`25bc463`](https://github.com/Bike4Mind/bike4mind/commit/25bc46318510bc2631d86692995c1335397d62a6), [`ccd97cd`](https://github.com/Bike4Mind/bike4mind/commit/ccd97cda43b3344ca99b5a8fa81f7819ff701ade), [`42b99f8`](https://github.com/Bike4Mind/bike4mind/commit/42b99f8a22137a01c951a60ab67cef7273e9f43b), [`87425da`](https://github.com/Bike4Mind/bike4mind/commit/87425dafa8b98d5bae718dd52763483b24aee1b5), [`dd5355f`](https://github.com/Bike4Mind/bike4mind/commit/dd5355f5c98d23fc93a603dc9a24a5da18226b16), [`fc5bfd8`](https://github.com/Bike4Mind/bike4mind/commit/fc5bfd8c3e5b14453c7d79ecfe589537b9f5eec6), [`db1655c`](https://github.com/Bike4Mind/bike4mind/commit/db1655c7072131f55b3dbdeb5a212768786fe9ef), [`e56ac60`](https://github.com/Bike4Mind/bike4mind/commit/e56ac603af3e5bb6333d63137d97c695794175a6)]:
  - @bike4mind/hearth@0.2.0

## 0.19.0

### Minor Changes

- Version, document, and strictly validate the headless stream-JSON protocol.

  Every headless event (and the `json` result/error object) now carries a
  `schemaVersion` + stable `runId`; the full contract is documented in
  `packages/cli/docs/headless-protocol.md`. Permission decisions surface in-band
  as `permission_request` / `permission_decision` events, and a new
  `--permission-policy` flag drives unattended runs without blanket
  auto-approval.

  Note: `B4M_ADDITIONAL_DIRS` is now validated strictly - a malformed value (not a
  JSON array of strings) fails the run with a clear error instead of being
  silently ignored.

- guided first-run backend onboarding (picker + dev-mode default)

- parse-based shell command risk classification (not tool-name/regex only)

- expose the agent over ACP via a 'b4m acp' subcommand

- backgroundable + pollable shell sessions for bash_execute

- background shell session UX -- live indicators + reaping

- recursion-depth cap and permission clamp for subagents

- record operational-model and KB embedding usage

### Patch Changes

- model API endpoint as discriminated union, fail loud when unconfigured

- stop WS auth rejections from becoming zombie connections + graceful revoke

- make the Zustand store the single source of truth for the session

- unify on a rich message model + a ConversationContext deep module

- shared streaming-completion core for both LLM transports

- redact secrets + enforce output ceiling on all tool return paths

- freeze deferred-tool directory snapshot to keep system-prompt cache stable

- replace exceljs with write-excel-file in excel_generation

- extract slash-command dispatch into a registry

- extract the turn lifecycle into session/turnController
