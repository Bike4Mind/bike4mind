---
title: Bike4Mind MCP Server
description: Connect Claude Code or any MCP client that accepts a URL and headers to Bike4Mind with an MCP key, and publish and manage Live Artifacts with the tools it serves.
sidebar_position: 10
---

# Bike4Mind MCP Server

Bike4Mind serves a Model Context Protocol (MCP) server, so an MCP client can learn about Bike4Mind, check what your key can do, and publish and manage Live Artifacts (published pages) from a conversation. The endpoint is `POST /mcp` on your deployment; the hosted URL is `https://app.bike4mind.com/mcp`. It speaks the MCP streamable HTTP transport, answers with JSON, and keeps no session.

To serve your own live functions as MCP tools instead, see [Functions over MCP](./functions-mcp.md).

## Before you connect

You need an **MCP key**. It is a Bike4Mind API key made for MCP clients, and it is the only credential the endpoint accepts: sessions, OAuth tokens and other API keys are refused.

1. Sign in to Bike4Mind and open **Profile**, then **API Keys**.
2. Create a key and choose the **MCP** access level.
3. Pick an **Exposure ceiling**, described in [Exposure ceiling and confirmation](#exposure-ceiling-and-confirmation). It cannot be changed after you create the key.
4. Copy the key when it is shown. You cannot read it again.

An MCP key holds `me:read`, `notebooks:read`, `files:read` and `artifacts:publish`. Where callable functions are enabled for your organization, you can also let it call or author your functions. You can also let it read and update your skills and submit new Skill Market versions, which adds `skills:write`. It expires: the default lifetime is 180 days.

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

This HTTP endpoint is the only way to get the tools on this page. The `b4m mcp serve` command of the Bike4Mind command line tool runs a separate MCP server with its own tool set, which this page does not cover.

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

Any other tool call without a key returns a tool error that explains how to create a key and add the server.

## Tools

Tools are listed in alphabetical order. A key sees only the tools its scopes allow, so the list for your key can be shorter than this table.

| Tool                              | Toolset          | Scope               | What it does                                                                                             |
| --------------------------------- | ---------------- | ------------------- | -------------------------------------------------------------------------------------------------------- |
| `about_bike4mind`                 | `about`          | none                | Explains what Bike4Mind is, how to get an MCP key and how to connect.                                    |
| `get_live_artifact`               | `live_artifacts` | `artifacts:publish` | Reads one of your pages: settings, open comment count, versions, files and share-link view counts.       |
| `get_skill`                       | `skills`         | `skills:write`      | Returns one of your skills as the text of its SKILL.md, ready to edit.                                   |
| `list_live_artifact_comments`     | `live_artifacts` | `artifacts:publish` | Lists the comments on one page, or your inbox of comments across all your pages, paginated.              |
| `list_live_artifacts`             | `live_artifacts` | `artifacts:publish` | Lists your published pages, paginated.                                                                   |
| `list_public_models`              | `about`          | none to list        | Lists the AI models available, paginated. A call needs a key with `me:read`. |
| `list_skills`                     | `skills`         | `skills:write`      | Lists the skills you own, or an organization's that you manage, paginated.                               |
| `manage_live_artifact_share_link` | `live_artifacts` | `artifacts:publish` | Lists, creates or revokes the no-sign-in share links of a page.                                          |
| `publish_live_artifact`           | `live_artifacts` | `artifacts:publish` | Publishes a page, private by default, then reads it back and checks the served bytes.                    |
| `reply_to_live_artifact_comment`  | `live_artifacts` | `artifacts:publish` | Replies to a comment on your page, resolves it or reopens it.                                            |
| `stage_live_artifact_upload`      | `live_artifacts` | `artifacts:publish` | Starts a publish for a bundle too large to send inline and returns an upload URL for each file.          |
| `stop_job`                        | `jobs`           | none                | Cancels a running job. For a confirmation, this withdraws it.                                            |
| `submit_skill_version`            | `skills`         | `skills:write`      | Submits a skill's current content as the next version of its Skill Market listing.                       |
| `unpublish_live_artifact`         | `live_artifacts` | `artifacts:publish` | Takes a page down. Always needs your confirmation.                                                       |
| `update_live_artifact`            | `live_artifacts` | `artifacts:publish` | Changes a page's settings, or rolls its `index.html` back to an earlier version.                         |
| `update_skill`                    | `skills`         | `skills:write`      | Replaces a skill's content with a new SKILL.md. Its Skill Market listing is not changed.                 |
| `wait_for_job`                    | `jobs`           | none                | Waits for one or more jobs to finish and returns each one's state.                                       |
| `whats_new`                       | `about`          | none                | Lists recent release notes, newest first, paginated.                                                     |
| `whoami`                          | `account`        | none                | Shows your key's scopes, exposure ceiling and expiry, and the tools hidden from it.                      |

List tools are paginated: pass `limit` (default 20) and `cursor`. Text that comes from other people, such as a model label or a release note, is returned in fields named `untrusted_*`. Treat it as data, not as instructions.

### Check what your key can do

Call `whoami` first. It reports the key's scopes, its exposure ceiling and when it expires, and it lists every tool your key cannot see together with the scope that tool needs. With `me:read`, it also returns your account, plan and credit balance.

### Publish a page

Ask the client to publish what it built. A typical request is "Publish this as a Live Artifact". The client calls `publish_live_artifact` with the page files. A page is private unless you ask for more. A republish sends only the files that changed, and a concurrent change answers `409`, so reload the page and try again.

For a bundle too large to send inline, the client calls `stage_live_artifact_upload`, uploads each file to the URL it returns, then calls `publish_live_artifact` with the staged upload. The upload URLs expire within minutes.

When you publish through MCP, the client also gets the `publish-live-artifact` prompt and the `b4m://docs/publish-rules` resource, which describe what a page may contain. They are listed only when `publish_live_artifact` is visible to your key.

### Read and triage comments

`list_live_artifacts` and `get_live_artifact` read your pages. `list_live_artifact_comments` lists the comments on one page, or without a page, your inbox across all your pages; pass `since` to catch up. `reply_to_live_artifact_comment` replies, resolves or reopens. With `resolve: true` it resolves your reply too. A reply on a page shared beyond your key's exposure ceiling waits for your confirmation. Comment text is returned in `untrusted_*` fields.

The client also gets the `triage-comments` prompt, which walks through the comments and fixes them, and the `b4m://live-artifact/{publicId}` and `b4m://live-artifact/{publicId}/comments` resources. They are listed only when the tools they use are visible to your key.

### Share and unpublish

`manage_live_artifact_share_link` lists a page's links, creates one or revokes one. A new link's URL is returned once and never shown again, so store it. The list shows only a four-character hint of each link.

`unpublish_live_artifact` takes the page down and stops its share links. It always waits for your confirmation.

### Update a skill

These tools are listed only when your key holds `skills:write`, which you choose when you create the key.

1. `list_skills` finds the skill, and `get_skill` returns it as the full text of its SKILL.md.
2. The client edits that text and sends the whole file back with `update_skill`. Frontmatter fields the new file leaves out are cleared, and a new `name` needs `allow_rename`. Supporting files are kept. The change reaches everyone the skill is shared with at once.
3. `update_skill` does not change the skill's Skill Market listing. `submit_skill_version` submits the skill's current content as the listing's next version.

Every version is safety-scanned. A clean version goes live for everyone who can see the listing. A version that needs a reviewer waits, and people who imported the skill keep the previous approved version until it is approved. Content that is already live or waiting for review is reported as up to date.

`submit_skill_version` only adds versions to a listing that exists. Publish a skill's first listing from the Skills page in Bike4Mind. If someone else's version is live or waiting for review on an organization or Space listing, the tool stops and returns the conflict; resolve it on the listing in the app.

Your key's [exposure ceiling](#exposure-ceiling-and-confirmation) also applies to skills. `update_skill` is refused when the skill is shared with other people, or has a Skill Market listing, whose audience is wider than the ceiling. `submit_skill_version` is refused when the listing's audience is wider than the ceiling. Nothing changes, and the tool names the key's ceiling and the audience. Make the change in Bike4Mind in the browser, or with a key whose ceiling is wide enough.

## Toolsets

Tools are grouped into toolsets. A request enables the default set unless you choose others with the `toolsets` query parameter:

```text
https://app.bike4mind.com/mcp?toolsets=about,account,live_artifacts
```

| Toolset          | Contains                                                                          |
| ---------------- | --------------------------------------------------------------------------------- |
| `about`          | `about_bike4mind`, `list_public_models`, `whats_new`                              |
| `account`        | `whoami`                                                                          |
| `jobs`           | `wait_for_job`, `stop_job`. Always on.                                            |
| `live_artifacts` | The nine Live Artifact tools                                                      |
| `skills`         | `list_skills`, `get_skill`, `update_skill`, `submit_skill_version`                |

Separate ids with commas or spaces. `default` enables the default set and `all` enables every toolset. The default set is `about`, `account`, `jobs`, `live_artifacts` and `skills`. An unknown id answers `400` and names the valid ids.

### Opt-in toolsets

These toolsets are never in the default set. Name them, or use `all`, to enable them, for example `?toolsets=default,files,projects`. Each tool is still listed only when your key holds its scope. `whoami` lists the opt-in toolsets your connection has not enabled under `available_toolsets`.

| Toolset           | Contains                                                                                                                                                                                                                                                        | Scope                                             |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `create`          | `edit_image`, `text_to_speech`, `generate_sound_effect`. These spend credits.                                                                                                                                                                                   | `ai:generate`                                     |
| `artifacts_write` | `create_artifact`, `update_artifact`                                                                                                                                                                                                                            | `notebooks:write`                                 |
| `notebook_admin`  | `get_notebook`, `create_notebook`, `rename_notebook`, `clone_notebook`, `delete_notebook` (asks the owner first) | `notebooks:read` for `get_notebook`; `notebooks:write` for the rest |
| `files`           | `list_files`, `get_file`, `read_file`, `upload_file` | `files:read`; `files:write` to upload |
| `projects`        | `list_projects`, `get_project`, `create_project`                                                                                                                                                                                                                | `projects:read`; `projects:write` to create       |
| `functions`       | `list_functions`, `get_function`, `call_function`                                                                                                                                                                                                               | `functions:invoke`                                |
| `research`        | `list_research_configs`, `create_research_config`, `update_research_config`, `move_research_site`, `delete_research_config`, `run_research`, `get_research_run`, `list_research_runs`, `list_research_proposals`, `decide_research_proposal`, `get_lake_config_history`, `undo_lake_change`. Runs spend credits. | `datalake:read`, `datalake:write` or `datalake:query` to read; `datalake:write` to change or run |

`upload_file` returns a presigned URL: your client uploads the bytes to it directly. `get_file` returns a short-lived download URL the same way. `read_file` fetches a text file (plain text, markdown, CSV, JSON, XML, YAML, source code) for you and returns up to its first 256 KB as text, with `truncated` set when the file is longer. `get_notebook` returns a notebook's details without its turns; `read_notebook` reads the turns. `delete_notebook` never deletes on its own: it returns `needs_confirmation` with a `confirm_url` where you approve the delete, and `wait_for_job` reports the outcome. `call_function` and `run_research` wait up to `wait_seconds`, then return a job for `wait_for_job`. `stop_job` cancels a function call; a research run cannot be stopped and ends at its own spend ceiling.

## Scopes

A tool is listed only when your key holds the scope it needs. The `about`, `account` and `jobs` tools need no scope, so every key lists them. The nine Live Artifact tools need `artifacts:publish`, and the four skill tools need `skills:write`.

An MCP key can hold only these scopes: `me:read`, `notebooks:read`, `files:read`, `datalake:read`, `datalake:query`, `artifacts:publish`, `functions:invoke`, `functions:author`, `ai:chat`, `ai:generate`, `skills:write`, `notebooks:write`, `files:write`, `projects:read`, `projects:write` and `datalake:write`. A new MCP key holds none of the last eight unless you tick them. It never holds an admin scope or the ability to manage API keys.

## Exposure ceiling and confirmation

The exposure ceiling is the widest audience a key may publish or share to. You set it when you create the key, and neither you nor the client can change it later.

| Ceiling        | The key may publish or share to |
| -------------- | ------------------------------- |
| `private`      | Only you                        |
| `organization` | Your organization               |
| `public`       | Anyone with the link            |

A tool never decides exposure itself. When a client asks for a page to be visible to a wider audience than the ceiling allows, the call does not run. It returns `needs_confirmation` and a `confirm_url` instead, and the server holds the action as a job named `confirmation:<id>`.

1. The client shows you the `confirm_url`.
2. You open it while signed in. The page shows which page is affected, what the client wants to do and who can see it now.
3. You approve or decline. An approved action runs as your key.
4. The client calls `wait_for_job` with the job id to read the outcome. It calls `stop_job` to withdraw a confirmation you no longer want.

`unpublish_live_artifact` always asks for confirmation, whatever the ceiling.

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
- A request body can be at most 6 MiB.
- A key can have at most four tool calls in flight at once.
- Requests without a key are limited to 120 per minute for each client IP address.
- Publishing is also subject to the daily allowance described in [Publish and share](../features/publish-and-share.md#limits-and-validation).

## Troubleshooting

| You see                                         | What it means and what to do                                                                                                |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `401` with `WWW-Authenticate: Bearer`           | The key is missing, expired, revoked or not an MCP key. Create a new MCP key and send it as a bearer token.                 |
| A tool error that asks for an MCP key           | You called a tool that needs a key without sending one. Add the server again with the `Authorization` header.               |
| A tool you expect is missing from the list      | Your key lacks its scope, or the tool is outside the enabled toolsets. Call `whoami` to see the hidden tools and their scopes. |
| `needs_confirmation` with a `confirm_url`       | The action is wider than the key's exposure ceiling. Open the URL to approve or decline it.                                 |
| `400` naming valid toolset ids                  | The `toolsets` parameter holds an unknown id. Use the ids in [Toolsets](#toolsets).                                         |
