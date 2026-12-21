---
title: Bike4Mind MCP Server
description: Connect Claude Code or any MCP client that accepts a URL and headers to Bike4Mind with an MCP key, then read your notebooks and data lakes, publish and manage Live Artifacts, and, if you opt in, generate images and chat with the tools it serves.
sidebar_position: 10
last_reviewed: 2026-12-16
---

# Bike4Mind MCP Server

Bike4Mind serves a Model Context Protocol (MCP) server, so an MCP client can learn about Bike4Mind, check what your key can do, search and read your notebooks and data lakes, and publish and manage Live Artifacts (published pages) from a conversation. If you opt in when you create the key, it can also generate images and chat with Bike4Mind AI models. The endpoint is `POST /mcp` on your deployment; the hosted URL is `https://app.bike4mind.com/mcp`. It speaks the MCP streamable HTTP transport, answers with JSON, and keeps no session.

To serve your own live functions as MCP tools instead, see [Functions over MCP](./functions-mcp.md).

## Before you connect

You need an **MCP key**, or a client that signs you in (see [Sign in from ChatGPT, Cursor or VS Code](#sign-in-from-chatgpt-cursor-or-vs-code)). An MCP key is a Bike4Mind API key made for MCP clients. The endpoint refuses sessions, other API keys and a key sent anywhere but the `Authorization` header.

1. Sign in to Bike4Mind and open **Profile**, then **API Keys**.
2. Create a key and choose the **MCP** access level.
3. Tick any of the optional permissions you want, described below. Lake search, AI chat and AI generation spend credits when they are used.
4. Pick an **Exposure ceiling**, described in [Exposure ceiling and confirmation](#exposure-ceiling-and-confirmation). It cannot be changed after you create the key.
5. Copy the key when it is shown. You cannot read it again.

A new MCP key holds `me:read`, `notebooks:read`, `files:read`, `datalake:read` and `artifacts:publish`. On the form you can also opt in to:

- **Also search your data lakes (spends credits)** (`datalake:query`), for `search_lakes`.
- **Also use AI chat (chat turns in your notebooks; uses credits)** (`ai:chat`), for `send_message`.
- **Also use AI generation (images, video, music and audio; uses credits)** (`ai:generate`), for `generate_image`.
- **Also read and update your skills, and submit new Skill Market versions.** (`skills:write`), for the four skill tools. The label goes on to describe the exposure ceiling.
- **Also call your functions** and **Also write, test, promote and share your functions (each delete waiting for your approval)** (`functions:invoke`, `functions:author`), where callable functions are enabled for your organization.
- **Also create, rename, clone, share and delete your notebooks (one at a time, each delete waiting for your approval), and create, edit and delete your artifacts.** (`notebooks:write`).
- **Also upload, change and delete files in your library** (`files:write`).
- **Also read your projects, with their members and invites** (`projects:read`), and **Also create, change, share and delete your projects.** (`projects:write`).
- **Also create, change and delete data lakes you can edit and their files, sync the GitHub repos already connected to them, and manage their research: configure it, start runs (uses credits) and decide proposals. The key adds files only to lakes you own, and an add to a lake others can read waits for your approval.** (`datalake:write`).
- **Also list your agents. With AI chat, the key can run them; a run that needs web or other outbound tools waits for your approval** (`agents:read`), for `list_agents`. `run_agent` needs `ai:chat` or `ai:generate`.
- **Also read your Bob reports and the runs you have left** (`bob:read`), and **Also start Bob site reads, comparisons and re-checks. Each read uses credits and publishes its report as you.** (`bob:run`), for the `bob` tools.

Sharing with these scopes, such as an invite or an artifact's visibility, is limited by the exposure ceiling.

The form sets a 180-day expiry for an MCP key, and "Never expires" is not offered.

## Connect a client

### Claude Code

Add the server with your key as a bearer token:

```bash
claude mcp add --transport http bike4mind https://app.bike4mind.com/mcp --header "Authorization: Bearer <your-api-key>"
```

Check that it connected:

```bash
claude mcp list
```

### Other clients over HTTP

Any MCP client that accepts a server URL and custom headers can connect. Point it at the URL and send the key in the `Authorization` header:

```json
{
  "mcpServers": {
    "bike4mind": {
      "type": "http",
      "url": "https://app.bike4mind.com/mcp",
      "headers": { "Authorization": "Bearer <your-api-key>" }
    }
  }
}
```

Send the key only in the `Authorization` header. A key in the URL or in an `x-api-key` header is refused.

The `b4m mcp serve` command of the Bike4Mind command line tool serves the same core tools from your machine, over stdio by default, plus tools of its own that this page does not cover. Its `--toolsets` option takes the toolset ids on this page.

### Sign in from ChatGPT, Cursor or VS Code

Clients that support MCP sign-in need no key. Add `https://app.bike4mind.com/mcp` as a server, and the client opens a Bike4Mind page where you sign in and approve it:

- **ChatGPT**: add the URL as a connector (developer mode) and choose OAuth.
- **Cursor**: add the URL as a remote MCP server.
- **VS Code**: add the URL as an HTTP MCP server.

The approval page names the client, lists what it is asking for, and lets you pick its [exposure ceiling](#exposure-ceiling-and-confirmation). Scopes that spend credits and ceilings above private need a paid plan. To disconnect a client, open **Profile**, then **Connected apps**.

These clients register themselves with Bike4Mind the first time they connect. A client is verified when every address it asks Bike4Mind to send you back to is one of ChatGPT's, Cursor's, VS Code's or your own computer's. A client with an `https` address outside that list can still connect, but the approval page marks it as not verified and shows where it sends you back to. It is not given scopes that spend credits, even if it asks for them, and cannot publish beyond private, whatever your plan. Any other address, such as another app's own link scheme or `http` to another computer, is refused. A registration that never completes a sign-in is removed after 24 hours.

### Self-hosted deployments

A self-hosted deployment serves the endpoint at its own origin: `https://<your-host>/mcp`. Use that URL in place of the hosted one in every example on this page.

## Try it without a key

A request with no key can initialize, list tools and call the `about` tools. `about_bike4mind` and `whats_new` return their content without a key; `list_public_models` still needs a key to return models. This lists the tools:

```bash
curl -s https://app.bike4mind.com/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Any other tool call without a key is refused with `401` and a body whose `error` explains how to create a key and add the server.

## Tools

Tools are listed in alphabetical order. A key sees only the tools its scopes allow, so the list for your key can be shorter than this table.

| Tool | Toolset | Scope | What it does |
| --- | --- | --- | --- |
| `about_bike4mind`                 | `about`          | none                | Explains what Bike4Mind is, how to get an MCP key and how to connect.                           |
| `fetch`                           | `search_fetch`   | `notebooks:read`    | Reads one `search` result by its id: a notebook's latest turns or an artifact's content.        |
| `generate_image`                  | `generate`       | `ai:generate`       | Generates one image from a prompt and saves it to your Files. Spends credits.                   |
| `get_artifact`                    | `notebooks`      | `notebooks:read`    | Reads one artifact and its content, the current version or one you name.                        |
| `get_live_artifact` | `live_artifacts` | `artifacts:publish` | Reads one of your pages: settings, open comment count, versions, files and share-link view counts. |
| `get_skill`                       | `skills`         | `skills:write`      | Returns one of your skills as the text of its SKILL.md, ready to edit.                                   |
| `get_usage`                       | `account`        | `me:read`           | Totals the credits you spent over the last days, by day and by source (web, CLI, MCP, API and more), as recorded on each ledger row. Chat turns sent with `send_message` are recorded as web. |
| `list_artifacts`                  | `notebooks`      | `notebooks:read`    | Lists the artifacts you own, newest first, or searches them by text.                            |
| `list_lakes`                      | `lakes`          | `datalake:read`     | Lists the data lakes your key can reach.                                                        |
| `list_live_artifact_comments` | `live_artifacts` | `artifacts:publish` | Lists the comments on one page, or your inbox of comments across all your pages, paginated. |
| `list_live_artifacts` | `live_artifacts` | `artifacts:publish` | Lists your published pages, paginated. |
| `list_public_models`              | `about`          | none to list        | Lists the AI models available, paginated. A call needs a key with `me:read`, `ai:chat` or `ai:generate`.                    |
| `list_skills`                     | `skills`         | `skills:write`      | Lists the skills you own, or an organization's that you manage, paginated.                               |
| `manage_live_artifact_share_link` | `live_artifacts` | `artifacts:publish` | Lists, creates or revokes the no-sign-in share links of a page.                                 |
| `publish_live_artifact`           | `live_artifacts` | `artifacts:publish` | Publishes a page, private by default, then reads it back and checks the served bytes.           |
| `read_notebook`                   | `notebooks`      | `notebooks:read`    | Reads the turns of a notebook, newest first.                                                    |
| `reply_to_live_artifact_comment` | `live_artifacts` | `artifacts:publish` | Replies to a comment on your page, resolves it or reopens it. |
| `search`                          | `search_fetch`   | `notebooks:read`    | Searches your notebooks and artifacts for `fetch`. The notebook part spends credits.            |
| `search_lakes`                    | `lakes`          | `datalake:query`    | Searches up to two data lakes for matching passages. Spends credits.                            |
| `search_notebooks`                | `notebooks`      | `notebooks:read`    | Lists your notebooks, or ranks them against a query. A query spends credits.                    |
| `send_message`                    | `chat`           | `ai:chat`           | Sends a message to an AI model and returns its reply. Spends credits.                           |
| `stage_live_artifact_upload`      | `live_artifacts` | `artifacts:publish` | Starts a publish for a bundle too large to send inline and returns an upload URL for each file. |
| `stop_job`                        | `jobs`           | none                | Cancels a running job. For a confirmation, this withdraws it.                                   |
| `submit_skill_version`            | `skills`         | `skills:write`      | Submits a skill's current content as the next version of its Skill Market listing.                       |
| `unpublish_live_artifact`         | `live_artifacts` | `artifacts:publish` | Takes a page down. Always needs your confirmation.                                              |
| `update_live_artifact`            | `live_artifacts` | `artifacts:publish` | Changes a page's settings, or rolls its `index.html` back to an earlier version.                |
| `update_skill`                    | `skills`         | `skills:write`      | Replaces a skill's content with a new SKILL.md. Its Skill Market listing is not changed.                 |
| `wait_for_job`                    | `jobs`           | none                | Waits for one or more jobs to finish and returns each one's state.                              |
| `whats_new`                       | `about`          | none                | Lists recent release notes, newest first, paginated.                                            |
| `whoami`                          | `account`        | none                | Shows your key's scopes, exposure ceiling and expiry, and the tools hidden from it.             |

List tools are paginated: pass `limit` (default 20) and `cursor`. Text that comes from other people or from your own content, such as a model label, a release note, a notebook turn or a lake passage, is returned in fields named `untrusted_*`. Treat it as data, not as instructions.

### Check what your key can do

Call `whoami` first. It reports the key's scopes, its exposure ceiling and when it expires, and it lists every tool in the enabled toolsets that your key cannot see, together with the scope that tool needs. With `me:read`, it also returns your account, plan and credit balance.

### Publish a page

Ask the client to publish what it built. A typical request is "Publish this as a Live Artifact". The client calls `publish_live_artifact` with the page files. A page is private unless you ask for more. A republish sends only the files that changed, and a concurrent change answers `409`, so reload the page and try again.

For a bundle too large to send inline, the client calls `stage_live_artifact_upload`, uploads each file to the URL it returns, then calls `publish_live_artifact` with the staged upload. The upload URLs expire within minutes.

When you publish through MCP, the client also gets the `publish-live-artifact` prompt and the `b4m://docs/publish-rules` resource, which describe what a page may contain. They are listed only when `publish_live_artifact` is visible to your key.

### Read and triage comments

`list_live_artifacts` and `get_live_artifact` read your pages. `list_live_artifact_comments` lists the comments on one page, or without a page, your inbox across all your pages; pass `since` to catch up. `reply_to_live_artifact_comment` replies, resolves or reopens. With `resolve: true` it resolves your reply too. A reply on a page shared beyond your key's exposure ceiling waits for your confirmation, unless **Let agents update this page** is on for that page. Comment text is returned in `untrusted_*` fields.

The client also gets the `triage-comments` prompt, which walks through the comments and fixes them, and the `b4m://live-artifact/{publicId}` and `b4m://live-artifact/{publicId}/comments` resources. They are listed only when the tools they use are visible to your key.

### Share and unpublish

`manage_live_artifact_share_link` lists a page's links, creates one or revokes one. A new link's URL is returned once and never shown again, so store it. The list shows only a four-character hint of each link.

`unpublish_live_artifact` takes the page down and stops its share links. It always waits for your confirmation.

### Read your notebooks and data lakes

`search_notebooks` with no query lists your notebooks, newest first. With a query, it ranks them by meaning in one page and spends credits. `read_notebook` returns a notebook's turns, newest first; long prompts and replies are cut at `max_reply_chars`, and `next_cursor` reads older turns. `list_artifacts` and `get_artifact` list and read the artifacts you own.

The client also gets the `b4m://notebook/{id}` resource, the most recent turns of a notebook as Markdown, and the `continue-notebook` prompt, which picks a notebook up where it left off. Both need `notebooks:read`.

`search` and `fetch` are the pair ChatGPT calls for connectors and deep research. `search` returns `{ "results": [{ "id", "title", "url" }] }` across your notebooks and artifacts, and `fetch` takes one of those ids and returns `{ "id", "title", "text", "url", "metadata" }`. The notebook part of `search` spends credits; without a paid plan, or from a client that is not verified, `search` returns artifacts only. If one half of the search fails for another reason, `search` returns the other half's results with a note naming the failure. When notebooks fail for too few credits, a reached spend cap or too many requests and no artifact matches, `search` reports that instead, and it reports an error when neither half can be searched. A long notebook is cut to its newest text. Data lakes are not included.

`list_lakes` lists the data lakes your key can reach. `search_lakes` searches one or two of them by id or slug and returns the best passages from each. Each lake searched spends credits and counts toward a limit of 10 lake searches a minute, shared with the app. An id and a slug of the same lake are searched, and billed, twice, so name each lake once.

### Generate images and chat

These tools spend your credits, so a key lists them only when you opted in to `ai:generate` or `ai:chat` when you created it.

`generate_image` generates one image from a prompt with an image model from `list_public_models` and saves it to your Files. It returns the file id and a download URL that expires after about 15 minutes. Credits are reserved up front and settled when the image finishes; a failed or cancelled job is not charged. A blocked image is not charged unless the provider rendered it before it was rejected and billed for it.

`send_message` sends a message to a model and returns the reply. Without `notebook_id` it starts a new notebook; pass the returned `notebook_id` to continue it. You can continue only notebooks you own. `enable_tools` lets the model use its built-in tools; web, research, blog and agent-delegation tools stay off over MCP, media-generation tools (image, audio, music and video) stay off unless the key holds `ai:generate`, and your own connected MCP servers are not used.

Both wait up to `wait_seconds`, at most 25 seconds on the hosted endpoint. Work not finished by then comes back as a job: call `wait_for_job` to keep waiting or `stop_job` to stop it. `stop_job` cancels an image only before it starts rendering, except on models that render asynchronously (such as FLUX), where it can also cancel while rendering; a render already finishing can still complete and be charged.

### Update a skill

These tools are listed only when your key holds `skills:write`, which you choose when you create the key.

1. `list_skills` finds the skill, and `get_skill` returns it as the full text of its SKILL.md.
2. The client edits that text and sends the whole file back with `update_skill`. Frontmatter fields the new file leaves out are cleared, and a new `name` needs `allow_rename`. Supporting files are kept. The change reaches everyone the skill is shared with at once.
3. `update_skill` does not change the skill's Skill Market listing. `submit_skill_version` submits the skill's current content as the listing's next version.

Every version is safety-scanned. A clean version goes live for everyone who can see the listing. A version that needs a reviewer waits, and people who imported the skill keep the previous approved version until it is approved. Content that is already live or waiting for review is reported as up to date.

`submit_skill_version` only adds versions to a listing that exists. Publish a skill's first listing from the Skills page in Bike4Mind. If the listing refuses the version with a conflict, the tool returns the reason and never replaces someone else's version; resolve it on the listing in the app.

Your key's [exposure ceiling](#exposure-ceiling-and-confirmation) also applies to skills. `update_skill` is refused when the skill is shared with other people, or has a Skill Market listing, whose audience is wider than the ceiling. `submit_skill_version` is refused when the listing's audience is wider than the ceiling. Nothing changes, and the tool names the key's ceiling and the audience. Make the change in Bike4Mind in the browser, or with a key whose ceiling is wide enough.

## Toolsets

Tools are grouped into toolsets. A request enables the default set unless you choose others with the `toolsets` query parameter:

```text
https://app.bike4mind.com/mcp?toolsets=about,account,live_artifacts
```

| Toolset          | Contains                                                              |
| ---------------- | --------------------------------------------------------------------- |
| `about`          | `about_bike4mind`, `list_public_models`, `whats_new`                  |
| `account`        | `whoami`, `get_usage`                                                 |
| `chat`           | `send_message`                                                        |
| `generate`       | `generate_image`                                                      |
| `jobs`           | `wait_for_job`, `stop_job`. Always on.                                |
| `lakes`          | `list_lakes`, `search_lakes`                                          |
| `live_artifacts` | The nine Live Artifact tools                                          |
| `notebooks`      | `search_notebooks`, `read_notebook`, `list_artifacts`, `get_artifact` |
| `search_fetch`   | `search`, `fetch`                                                     |
| `skills`         | `list_skills`, `get_skill`, `update_skill`, `submit_skill_version`    |

Separate ids with commas or spaces. `default` enables the default set and `all` enables every toolset. The default set is the ten toolsets above; the ten opt-in toolsets below are never in it. `generate`, `chat` and `skills` are in it, but a key lists their tools only when it holds `ai:generate`, `ai:chat` or `skills:write`. A request without a key lists every tool in the enabled toolsets. An unknown id answers `400` and names the valid ids.

### Opt-in toolsets

These toolsets are never in the default set. Name them, or use `all`, to enable them, for example `?toolsets=default,files,projects`. Each tool is still listed only when your key holds its scope. `whoami` lists the opt-in toolsets your connection has not enabled under `available_toolsets`.

| Toolset           | Contains                                                                                                                                                                                                                                                        | Scope                                             |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `create`          | `edit_image`, `text_to_speech`, `generate_sound_effect`. These spend credits.                                                                                                                                                                                   | `ai:generate`                                     |
| `artifacts_write` | `create_artifact`, `update_artifact`                                                                                                                                                                                                                            | `notebooks:write`                                 |
| `notebook_admin`  | `get_notebook`, `create_notebook`, `rename_notebook`, `clone_notebook`, `delete_notebook` (MCP key: asks the owner first; connector: refused) | `notebooks:read` for `get_notebook`; `notebooks:write` for the rest |
| `files`           | `list_files`, `get_file`, `read_file`, `upload_file`, `add_to_lake` | `files:read`; `files:write` to upload; `datalake:write` to add to a lake |
| `projects`        | `list_projects`, `get_project`, `create_project`                                                                                                                                                                                                                | `projects:read`; `projects:write` to create       |
| `functions`       | `list_functions`, `get_function`, `call_function`                                                                                                                                                                                                               | `functions:invoke`                                |
| `functions_author` | `create_function`, `list_my_functions`, `get_function_source`, `save_function_code`, `update_function`, `delete_function` (MCP key: asks the owner first; connector: refused), `set_function_examples`, `run_function_tests`, `pin_function_data`, `unpin_function_data`, `set_function_sources`, `promote_function`, `get_function_share`, `share_function`, `unshare_function`, `find_function_recipient` | `functions:author` |
| `research`        | `list_research_configs`, `create_research_config`, `update_research_config`, `move_research_site`, `delete_research_config`, `run_research`, `get_research_run`, `list_research_runs`, `list_research_proposals`, `decide_research_proposal`, `get_lake_config_history`, `undo_lake_change`. Runs spend credits. | `datalake:read`, `datalake:write` or `datalake:query` to read; `datalake:write` to change or run |
| `agents`          | `list_agents`, `run_agent`. Runs spend credits. | `agents:read` to list; `ai:chat` or `ai:generate` to run |
| `bob`             | `bob_read_site`, `bob_compare_sites`, `bob_recheck`, `get_bob_report`, `get_bob_comparison`, `list_bob_reports`, `bob_runs_left`. Reads spend credits and publish their reports as you. | `bob:read` (or `bob:run`) to read; `bob:run` to read a site, compare or re-check |

`upload_file` returns a presigned URL: your client uploads the bytes to it directly. `get_file` returns a short-lived download URL the same way. `read_file` fetches a text file (plain text, markdown, CSV, JSON, XML, YAML, source code) for you and returns up to its first 256 KB as text, with `truncated` set when the file is longer. `get_notebook` returns a notebook's details without its turns; `read_notebook` reads the turns. `delete_notebook` never deletes on its own: from an MCP key it returns `needs_confirmation` with a `confirm_url` where you approve the delete, and `wait_for_job` reports the outcome; a connector cannot delete notebooks. `call_function` and `run_research` wait up to `wait_seconds`, then return a job for `wait_for_job`. `stop_job` cancels a function call; a research run cannot be stopped and ends at its own limits, including the config's `cost_ceiling_micro_usd`.

`add_to_lake` adds a file to a data lake you own: pass the `file_id` of a file you uploaded, or send up to 4 MB of text or base64 `content` with a `file_name` and `mime_type`, which needs `files:write` too. A key cannot add to a lake it does not own, even one you manage. Adding to a lake other people can read (public, your organization, a gated lake or one shared with anyone else) returns `needs_confirmation` with a `confirm_url`, and the file is added only once you approve it there; a connector cannot add to such a lake. A direct add waits up to `wait_seconds` for ingest and returns a `lake_file` job for `wait_for_job` if the file is still indexing; an approved held add continues as a `lake_file` job, named as the confirmation's `next_job`. Files uploaded from an MCP key or connector are tagged `source:mcp`. Apart from research runs on a config whose owner turned auto-admit on, this is the only way an MCP key or connector puts a file into a data lake: routes that would do it some other way, such as tagging a file, approving a research proposal, turning on a research config's auto-admit or, while it is on, changing anything but its name, pause or auto-admit-off or moving a site to blocked (an Undo on such a config may only rename, pause or remove it or turn auto-admit off), undoing a file removal, connecting a Google Drive folder or filing an obligation into a lake, refuse it with a 403. A chat turn or agent run made with an MCP key is not offered the tools that create a data lake or save content to one.

`functions_author` writes and maintains your own Python functions: create one as a draft, run the tests its contract declares, add worked examples, pin data files or sources, then `promote_function` to make it live and `share_function` to share it. Any edit returns the function to draft; a live function stays callable at its last promotion. `save_function_code` takes the `pin_version` you read and is refused if the function changed since. Test runs and promotions have 45 seconds on the server; on the hosted server, which waits less, name a few tests at a time. `delete_function` from an MCP key asks you first, like `delete_notebook`.

`get_usage` reads up to 2,000 of your spend transactions in the window and sets `truncated` when there were more. It covers your personal credits, not organization pools.

`run_agent` runs one of your agents (or the default agent) on a message in a notebook you own; without `notebook_id` it starts a new notebook, which needs `notebooks:write` or `ai:generate`. It waits up to `wait_seconds`, then returns an `agent_run` job; `stop_job` stops the run at the end of its current iteration. Web search, web fetch, deep research and blog tools are off unless you name them in `allowed_tools`: then, from an MCP key, `run_agent` returns `needs_confirmation` with a `confirm_url`, and the run starts only once you approve it there. A connector cannot give a run these tools. Agent delegation is never available, media-generation tools need `ai:generate`, and your own connected MCP servers are not used. A run that calls a tool it was not given fails, and the error names the tool. No tool answers a run's permission prompts: a run that stops to ask returns its notebook's `web_url`, where you answer in the app.

`bob_read_site` and `bob_compare_sites` wait up to `wait_seconds`, then return a `bob_run` or `bob_compare` job; the report or summary comes back once Bob has read the site. `stop_job` cannot stop a Bob read, which ends on its own. Not every deployment serves Bob: where it does not, the toolset is still listed and each `bob` tool answers "Bob is not available on this server".

## Scopes

A tool is listed only when your key holds the scope it needs. The `about`, `account` and `jobs` tools need no scope, so every key lists them. The other tools need:

- `artifacts:publish` for the nine Live Artifact tools.
- `notebooks:read` for the `notebooks` and `search_fetch` tools, the notebook resource and the `continue-notebook` prompt.
- `datalake:read` for `list_lakes`, and `datalake:query` for `search_lakes`.
- `ai:generate` for `generate_image`, and `ai:chat` for `send_message`.
- `skills:write` for the four skill tools.
- For the opt-in toolsets, the scopes in the table under [Opt-in toolsets](#opt-in-toolsets).

An MCP key can hold only these scopes: `me:read`, `notebooks:read`, `files:read`, `datalake:read`, `datalake:query`, `artifacts:publish`, `functions:invoke`, `functions:author`, `ai:chat`, `ai:generate`, `skills:write`, `notebooks:write`, `files:write`, `projects:read`, `projects:write`, `datalake:write`, `agents:read`, `bob:read` and `bob:run`. Beyond the scopes a new key starts with, each is held only when you tick it, as listed in [Before you connect](#before-you-connect). It never holds an admin scope or the ability to manage API keys.

## Exposure ceiling and confirmation

The exposure ceiling is the widest audience a key may publish or share to. You set it when you create the key, as **Private (only you)**, **Organization** or **Public**. The key's own routes cannot change it, and rotating the key keeps it.

| Ceiling        | The key may publish or share to |
| -------------- | ------------------------------- |
| `private`      | Only you                        |
| `organization` | Other people: an organization, a Space or a named share list |
| `public`       | Anyone with the link            |

A tool never decides exposure itself. When a client asks for a page to be visible to a wider audience than the ceiling allows, the call does not run. It returns `needs_confirmation` and a `confirm_url` instead, and the server holds the action as a job named `confirmation:<id>`.

There is one exception. If you turned on **Let agents update this page** in the page's share dialog, your own key can republish, restore and comment on that page at its current visibility without asking.

1. The client shows you the `confirm_url`.
2. You open it while signed in. The page shows which page is affected, what the client wants to do and who can see it now.
3. You approve or decline. An approved action runs as your key.
4. The client calls `wait_for_job` with the job id to read the outcome. It calls `stop_job` to withdraw a confirmation you no longer want.

`unpublish_live_artifact` always asks for confirmation, whatever the ceiling, and so does `delete_notebook` from an MCP key: the page then shows which notebook would be deleted. A key with a ceiling deletes notebooks only one at a time this way; it cannot delete several at once or all of them. A connector cannot delete notebooks at all.

Inviting people to a notebook or project, and sharing an artifact, are refused rather than held when they reach past the ceiling: the call answers `403` with `errorCode: exposure_ceiling_exceeded`, and nothing changes.

### Skills and the Skill Market

The ceiling also applies to skills, through the MCP tools and through the same key on the REST API. A skill action beyond it is refused, not held for confirmation: the call answers `403` with `errorCode: exposure_ceiling_exceeded`, the key's `exposure_ceiling` and the `audience` the action would reach, and nothing changes.

| Action                                        | Audience it counts                                                                             |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Publish a listing, submit or rescan a version | `public` for a Public or unlisted listing, `organization` for an Organization or Space listing |
| Share a skill with more people or permissions | `organization` for named people, `public` for everyone                                         |
| Create a skill in an organization             | `organization`                                                                                 |
| Update or delete a skill                      | The widest of its sharing and its live listings                                                |

A key with a ceiling never withdraws a listing, or deletes a skill that has one: do that in the app. Removing people from a skill's sharing is never refused.

## Jobs and limits

- `wait_for_job` waits up to `max_wait_seconds` and returns each job as `pending`, `done`, `failed` or `cancelled`. A job still running comes back as `pending`: call again with the same ids to keep waiting. The server caps one wait at 25 seconds.
- A job id names its kind: `confirmation:<id>` for a held action, `image_job:<id>` from `generate_image` or `edit_image`, `chat_reply:<id>` from `send_message`, `function_call:<id>` from `call_function`, `research_run:<id>` from `run_research`, `agent_run:<id>` from `run_agent`, `lake_file:<lakeId>.<fileId>` from `add_to_lake`, and `bob_run:<id>` and `bob_compare:<id>` from `bob_read_site` and `bob_compare_sites`. An approved agent-run or lake-add confirmation names the run or file as `next_job` (`agent_run:<id>` or `lake_file:<lakeId>.<fileId>`).
- A request body can be at most 6 MiB.
- A key can have at most four tool calls in flight at once.
- Requests without a key are limited to 120 per minute for each client IP address.
- Publishing is also subject to the daily allowance described in [Publish and share](../features/publish-and-share.md#limits-and-validation).

## Troubleshooting

| You see                                    | What it means and what to do                                                                                                                                                                             |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401` with `WWW-Authenticate: Bearer`      | The key is missing, expired, revoked or not an MCP key, or you called a tool that needs a key without sending one. The `error` text says which. Create an MCP key and send it as a bearer token.      |
| A tool you expect is missing from the list | Your key lacks its scope, or the tool is outside the enabled toolsets. Call `whoami` to see the hidden tools and their scopes. `generate_image` and `send_message` need a key created with their opt-in. |
| `needs_confirmation` with a `confirm_url`  | The action needs your approval: it is wider than the key's exposure ceiling, or it is an unpublish or a notebook delete. Open the URL to approve or decline it.                                                                                                              |
| `400` naming valid toolset ids             | The `toolsets` parameter holds an unknown id. Use the ids in [Toolsets](#toolsets).                                                                                                                      |
