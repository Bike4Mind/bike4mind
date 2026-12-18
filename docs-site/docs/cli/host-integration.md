---
title: Run b4m inside a host app
description: Launch flags, lifecycle hooks and folder-trust behavior that let another application drive b4m as its agent engine.
sidebar_position: 17
last_reviewed: 2026-12-16
---

# Run b4m inside a host app

An application can launch `b4m` as its agent engine by passing a set of claude-compatible launch flags, which the CLI turns into session configuration.

This page covers the flags, the lifecycle hooks a host can listen to, and how a host launch treats an untrusted folder. If you use `b4m` yourself in a terminal, you do not need it.

## Prerequisites

- `b4m` installed. See [Getting Started](./getting-started.md).
- A host that can start `b4m` with command-line arguments and a working directory.

## Supported flags

`bin/bike4mind-cli.mjs` parses these flags and exports them as `B4M_*` environment variables, which the runtime reads. Flags that `b4m` does not declare are not rejected, and a positional prompt does not switch the CLI to headless mode, so the interactive terminal UI stays in place.

| Flag | Environment variable | Effect |
| --- | --- | --- |
| `--mcp-config <file>` | `B4M_MCP_CONFIG_FILE` | Loads MCP servers from a JSON file shaped like `{ "mcpServers": {...} }`. A server entry accepts `type` (`stdio` or `http`), `url` and `headers`, so you can connect over HTTP with per-launch headers such as a Bearer token. The path is resolved to an absolute path. |
| `--strict-mcp-config` | `B4M_STRICT_MCP_CONFIG` | Uses only the servers from `--mcp-config`. Servers from your config file and from `.mcp.json` are ignored. If the file is missing or invalid, no MCP servers load. Without `--mcp-config` it has no effect. |
| `--append-system-prompt <text>` | `B4M_APPEND_SYSTEM_PROMPT` | Appends the text verbatim to the end of the system prompt. |
| `--allowedTools <patterns>` | `B4M_ALLOWED_TOOLS` | Approves matching tools without a permission prompt. Each value may be a space-separated list, which `b4m` splits on whitespace. `*` in a pattern matches any sequence of characters. A shell command the CLI rates high risk, or an edit whose match is fuzzy, still prompts, and plan mode still refuses tools that are not read-only. A command the [sandbox](./sandbox/index.md) blocks stays blocked. |
| `--settings <json>` | `B4M_SETTINGS_JSON` | Inline JSON. Only its `hooks` field is used (see [Lifecycle hooks](#lifecycle-hooks)). Malformed JSON is ignored. |
| `--session-id <id>` | `B4M_SESSION_ID` | Starts a new session with this id instead of a random UUID. |
| `--resume <id>` | `B4M_RESUME_ID` | Resumes the existing session with this id. |
| `<prompt>` (positional) | `B4M_INITIAL_PROMPT` | Submits the text as the first turn once startup completes. The session stays interactive. Only the first positional word or quoted string is used. |

A positional prompt is ignored when you also pass `-p`, or when the first word is one of the subcommands `mcp`, `plugin`, `skills`, `models`, `update`, `doctor`, `mirror`, `acp` or `host`.

### MCP servers

When you pass `--mcp-config` without `--strict-mcp-config`, the injected servers merge over the other configured servers by name. An injected server replaces a repository server of the same name, and that repository server does not start.

If the file is missing, `b4m` prints `--mcp-config file not found: <path>` and continues without it. A file that fails validation prints `--mcp-config validation error:` followed by the details, and a file that cannot be read or parsed prints `Failed to load --mcp-config file:`. In both cases the launch continues without the file.

### Tool patterns

A pattern such as `mcp__example__*` approves every tool from the MCP server named `example`. MCP tools are matched both by their internal `<server>__<tool>` name and by the `mcp__<server>__<tool>` form, so either style of pattern works. The `mcp__` form applies only to tools that come from an MCP server.

### Session ids

An id passed to `--session-id` or `--resume` may contain only letters, digits, `_` and `-`. Anything else prints `Invalid session id (--session-id / B4M_SESSION_ID): must match ^[A-Za-z0-9_-]+$` (or the `--resume` variant) and exits with status 1.

If you pass `--resume` with an id that has no saved session, `b4m` prints `No conversation found with session ID <id>` to stderr and exits with status 1. A host can match that string to start a new session instead.

When you pin a session with either flag, `/new`, `/clear` and `/compact` keep the same session id, and so does automatic compaction.

## Lifecycle hooks

The `hooks` field of `--settings` runs shell commands at four points in a session. A host can use them to track when `b4m` is waiting on a permission prompt.

```json
{
  "hooks": {
    "Notification": [
      { "matcher": "permission_prompt", "hooks": [{ "type": "command", "command": "cat > /tmp/b4m-waiting" }] }
    ],
    "PostToolUse": [{ "hooks": [{ "type": "command", "command": "rm -f /tmp/b4m-waiting" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "rm -f /tmp/b4m-waiting" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "rm -f /tmp/b4m-waiting" }] }]
  }
}
```

| Event | Fires when |
| --- | --- |
| `Notification` (matcher `permission_prompt`) | An interactive permission prompt starts blocking. |
| `PostToolUse` | A tool call finishes and returns a result. A denied call does not fire it. |
| `Stop` | An agent turn ends. |
| `UserPromptSubmit` | A turn starts from a submitted prompt. A turn started by a peer agent does not fire it. |

How hooks run:

- Only entries with `"type": "command"` and a non-empty `command` run. Unknown event names are ignored.
- A group with no `matcher`, an empty `matcher` or `*` matches every event. Otherwise the `matcher` must equal the event's matcher value.
- Each command runs with `bash -c` in the current working directory with a 5000 ms timeout, so `bash` must be on the `PATH`. A failing command never stops the session.
- The command's standard input receives one JSON object, then end of input, so a blocking `cat > <file>` hook returns immediately. The object holds `hook_event_name`, plus `matcher` when the event has one, and `tool_name` for `Notification` and `PostToolUse`.

## Folder trust on a host launch

In an interactive terminal, `b4m` asks you to trust a folder before it loads that folder's repository configuration. The prompt appears when the project root has any of `.bike4mind/config.json`, `.bike4mind/local.json`, `.bike4mind/agents`, `.bike4mind/commands`, `.mcp.json`, `.claude/agents`, `.claude/skills`, `.claude/commands`, or a context file (`CLAUDE.local.md`, `CLAUDE.md`, `AGENTS.md`, `AI.local.md`, `AI.md`, `INSTRUCTIONS.md`). Outside an interactive terminal the folder stays untrusted and no prompt appears.

A launch is treated as a host launch when it has a positional prompt and at least one of `--mcp-config`, `--append-system-prompt`, `--allowedTools`, `--settings`, `--session-id` or `--resume`. `--strict-mcp-config` alone does not count. On a host launch, in an interactive terminal:

- The folder-trust prompt does not appear. An untrusted folder's configuration stays inert for the session, the same as choosing **Not now - keep repo config inert this session**, and nothing is saved. `b4m` prints `Project config in <path> stays inert this session (host launch with a queued prompt; no trust prompt shown). Use /trust folder to trust it later.`
- In a folder you already trust, the prompt that approves repository MCP servers does not appear either. The pending servers stay off and `b4m` prints `Skipping <n> unapproved repo MCP server(s): <names>. Run b4m interactively in <path> to approve them.`

Because repository configuration is inert, pass anything the session needs through `--append-system-prompt` and `--mcp-config`.

## Next steps

- [Configuration](./configuration.md) for config files.
- [MCP integration](./mcp-integration.md) for the MCP server config format.
- [Command reference](./commands.md) for every flag and slash command.
