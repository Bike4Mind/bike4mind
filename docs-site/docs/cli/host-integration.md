---
title: Run b4m inside a host app
description: Launch flags, lifecycle hooks and folder-trust behavior that let another application drive b4m as its agent engine.
sidebar_position: 17
---

# Run b4m inside a host app

An application can launch `b4m` as its agent engine by passing a set of claude-compatible launch flags, which the CLI turns into session configuration.

This page covers the flags, the lifecycle hooks a host can listen to, and how a host launch treats an untrusted folder. If you use `b4m` yourself in a terminal, you do not need it.

## Prerequisites

- `b4m` installed and signed in. See [Getting Started](./getting-started.md).
- A host that can start `b4m` with command-line arguments and a working directory.

## Supported flags

`bin/bike4mind-cli.mjs` parses these flags and exports them as `B4M_*` environment variables, which the runtime reads. Flags that `b4m` does not declare are not rejected, and a positional prompt does not switch the CLI to headless mode, so the interactive terminal UI stays in place.

| Flag | Environment variable | Effect |
| --- | --- | --- |
| `--mcp-config <file>` | `B4M_MCP_CONFIG_FILE` | Loads MCP servers from a JSON file shaped like `{ "mcpServers": {...} }`. A server entry accepts `type` (`stdio` or `http`), `url` and `headers`, so you can connect over HTTP with per-launch headers such as a Bearer token. The path is resolved to an absolute path. |
| `--strict-mcp-config` | `B4M_STRICT_MCP_CONFIG` | Uses only the servers from `--mcp-config`. Servers from your config file and from `.mcp.json` are ignored. If the file is missing or invalid, no MCP servers load. |
| `--append-system-prompt <text>` | `B4M_APPEND_SYSTEM_PROMPT` | Appends the text verbatim to the end of the system prompt. |
| `--allowedTools <patterns>` | `B4M_ALLOWED_TOOLS` | Approves matching tools without a permission prompt. Each value may be a space-separated list, which `b4m` splits on whitespace. `*` in a pattern matches any sequence of characters. |
| `--settings <json>` | `B4M_SETTINGS_JSON` | Inline JSON. Only its `hooks` field is used (see [Lifecycle hooks](#lifecycle-hooks)). Malformed JSON is ignored. |
| `--session-id <id>` | `B4M_SESSION_ID` | Starts a new session with this id instead of a random UUID. |
| `--resume <id>` | `B4M_RESUME_ID` | Resumes the existing session with this id. |
| `<prompt>` (positional) | `B4M_INITIAL_PROMPT` | Submits the text as the first turn once startup completes. The session stays interactive. |

A positional prompt is ignored when the first word is one of the subcommands `mcp`, `plugin`, `skills`, `models`, `update`, `doctor`, `mirror`, `acp` or `host`.

### MCP servers

When you pass `--mcp-config` without `--strict-mcp-config`, the injected servers merge over the other configured servers by name. An injected server replaces a repository server of the same name, and that repository server does not start.

If the file is missing, `b4m` prints `--mcp-config file not found: <path>` and continues without it. A file that fails validation prints `--mcp-config validation error:` followed by the details, and the launch continues.

### Tool patterns

A pattern such as `mcp__example__*` approves every tool from the MCP server named `example`. MCP tools are matched both by their internal `<server>__<tool>` name and by the `mcp__<server>__<tool>` form, so either style of pattern works. The `mcp__` form applies only to tools that come from an MCP server.

### Session ids

An id passed to `--session-id` or `--resume` may contain only letters, digits, `_` and `-`. Anything else prints `Invalid session id (--session-id / B4M_SESSION_ID): must match ^[A-Za-z0-9_-]+$` (or the `--resume` variant) and exits with status 1.

If you pass `--resume` with an id that has no saved session, `b4m` prints `No conversation found with session ID <id>` to stderr and exits with status 1. A host can match that string to start a new session instead.

When you pin a session with either flag, `/clear` and `/compact` keep the same session id.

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
| `PostToolUse` | Any tool finishes. |
| `Stop` | An agent turn ends. |
| `UserPromptSubmit` | A prompt is submitted. |

How hooks run:

- Only entries with `"type": "command"` and a non-empty `command` run. Unknown event names are ignored.
- A group with no `matcher`, an empty `matcher` or `*` matches every event. Otherwise the `matcher` must equal the event's matcher value.
- Each command runs in a shell in the current working directory with a 5000 ms timeout. A failing command never stops the session.
- The command's standard input receives one JSON object, then end of input, so a blocking `cat > <file>` hook returns immediately. The object holds `hook_event_name`, plus `matcher` when the event has one, and `tool_name` for `Notification` and `PostToolUse`.

## Folder trust on a host launch

Normally `b4m` asks you to trust a folder before it loads that folder's `CLAUDE.md`, `AGENTS.md`, `.mcp.json`, `.claude/` and `.bike4mind/` configuration.

A launch is treated as a host launch when it has a positional prompt and at least one of `--mcp-config`, `--append-system-prompt`, `--allowedTools`, `--settings`, `--session-id` or `--resume`. `--strict-mcp-config` alone does not count. On a host launch, in an interactive terminal:

- The folder-trust prompt does not appear. An untrusted folder's configuration stays inert for the session, the same as choosing "Not now", and nothing is saved. `b4m` prints `Project config in <path> stays inert this session (host launch with a queued prompt; no trust prompt shown). Use /trust folder to trust it later.`
- The prompt that approves repository MCP servers does not appear either. The pending servers stay off and `b4m` logs `Skipping <n> unapproved repo MCP server(s): <names>. Run b4m interactively in <path> to approve them.`

Because repository configuration is inert, pass anything the session needs through `--append-system-prompt` and `--mcp-config`.

## Next steps

- [Configuration](./configuration.md) for config files.
- [MCP integration](./mcp-integration.md) for the MCP server config format.
- [Command reference](./commands.md) for every flag and slash command.
