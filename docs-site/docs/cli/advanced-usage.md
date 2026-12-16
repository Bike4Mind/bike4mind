---
title: Advanced Usage
description: How b4m loads context files, which tools can be trusted, how to script it in headless mode, and where it writes debug logs.
sidebar_position: 9
last_reviewed: 2026-12-16
---

# Advanced Usage

This page covers context files, tool trust, scripting, MCP server toggles and debug logs in more depth.

## Context files

The CLI adds up to two context files to the agent's instructions: one global file and one project file. When both exist, the global file comes first.

- **Global**: the first of `AI.local.md` and `AI.md` found in `~/.bike4mind/`.
- **Project**: the first of these found in the project directory, in this order: `CLAUDE.local.md`, `CLAUDE.md`, `AGENTS.md`, `AI.local.md`, `AI.md`, `INSTRUCTIONS.md`.

Only one project file is loaded. If a project has both `CLAUDE.local.md` and `CLAUDE.md`, only `CLAUDE.local.md` is used, so put everything the agent needs in that one file.

The project directory is the nearest parent folder that contains `.git`, or the current directory when there is none. The project file loads only when the folder is trusted (`/trust folder`), and never with `--no-project-config`. Context files are read when the CLI starts, so restart `b4m` after you trust a folder or change a file.

A context file that is larger than 100 KB, is a symlink, or cannot be read (for example, permission denied) is not loaded. The CLI then does not try the lower-priority names in that layer, so no file from that layer loads. An interactive session shows a `Context file error` line for it at startup; a headless run does not.

## Tool trust

Each tool has an approval category:

| Category | Behavior | Examples |
|----------|----------|----------|
| Runs without a prompt | Never asks | `math_evaluate`, `current_datetime`, `dice_roll` |
| Prompts until trusted | Asks until you trust it | `file_read`, `glob_files`, `web_search`, `weather_info` |
| Prompts every time | Asks on every call unless you allow it for the session, and cannot be trusted with `/trust` | `bash_execute`, `create_file`, `edit_local_file`, `delete_file`, every MCP tool |

In auto-accept mode (Shift+Tab) `create_file`, `edit_local_file`, `delete_file` and prompt-by-default tools run without a prompt; shell commands, git commits and pushes, skills and MCP tools still ask. A `bash_execute` command that runs inside an active sandbox in `auto-allow` mode does not ask. A command the CLI rates high-risk, or a file edit that only matched approximately, asks even then. A tool your configuration denies or disables is refused in every mode, without a prompt. In plan mode, tools that are not read-only are refused, except a file write under `.b4m-cli/plans/` in the current directory. See [Tools reference](./tools.md#permission-system).

A prompt offers **Allow once**, **Allow for this session** and **Deny**, plus **Always allow (trust this tool)** for a tool that can be trusted. For `bash_execute`, the session option trusts the command's scopes rather than the whole tool: it reads **Allow `git status` commands for the session** (with the scopes of the command being run), and later commands run without a prompt only when all their scopes were allowed. When the CLI cannot work out a scope for the command, the session option is not offered. `/trust` on a tool that prompts every time prints `cannot be trusted (it's in the 'prompt_always' category)`.

`/trust <tool-name>` asks where to save the trust: this project only, the whole team, or globally. The two project choices need a trusted folder. See [/trust](./commands.md#trust). Run `/trusted` to review what is trusted.

## Scripting with headless mode

Use `-p` for scripts. Text piped into `b4m -p` is added to the prompt inside a `<stdin>` block:

```bash
git diff | b4m -p "Review these changes for bugs and security issues"
```

A small wrapper script:

```bash
#!/bin/bash
# b4m-review: review uncommitted changes in a repository
cd "$1" || exit 1
git diff | b4m -p "Review these changes. Give specific feedback with file names."
```

In headless mode nobody answers permission prompts, so a call that would show a prompt is denied unless you pass `--permission-policy` or `--dangerously-skip-permissions`. Calls that run without a prompt, such as trusted tools, still run. See [Headless mode](./flags.md#headless-mode) for the output formats and the permission rules.

## MCP servers

Your global MCP servers are in the `mcpServers` list of `~/.bike4mind/config.json`. A stdio server looks like this:

```json
{
  "mcpServers": [
    {
      "name": "database",
      "command": "node",
      "args": ["/path/to/db-mcp-server.js"],
      "env": {
        "DATABASE_URL": "postgresql://localhost:5432/app"
      },
      "enabled": true
    }
  ]
}
```

`enabled` defaults to `true`. To turn a server in that list on or off without editing the file:

```bash
b4m mcp disable database
b4m mcp enable database
```

The change takes effect the next time you start the CLI.

The model sees each MCP tool as `<server>__<tool>`, with the server name in lowercase (for example `database__query`). The `mcp__<server>__<tool>` form is accepted only in `--allowedTools` patterns. MCP tools are in the category that prompts every time. See [MCP Integration](./mcp-integration.md).

## Sessions

- `/save [name]` saves the session under `~/.bike4mind/sessions`; `/resume` lists the 20 most recent.
- `/context` shows how full the context window is, and `/compact` summarizes the conversation into a new session while keeping the old one.

See [Session management commands](./commands.md#session-management-commands).

## Debug logs

Every interactive session and every headless (`-p`) run writes a debug log to `~/.bike4mind/debug/<session-id>.txt`, whether or not you pass `--verbose`; an ACP session does not. `--verbose` also prints debug messages to the console. Each entry starts with `[YYYY-MM-DD HH:MM:SS] [LEVEL]`, with the time in UTC, where the level is `DEBUG`, `INFO`, `WARN` or `ERROR`.

When an interactive session starts, the CLI deletes files in that folder last modified more than 30 days ago.

```bash
# Follow a session's log from another terminal
tail -f ~/.bike4mind/debug/*.txt

# Find errors
grep "\[ERROR\]" ~/.bike4mind/debug/*.txt
```

## Next steps

- [Features](./features.md)
- [Configuration](./configuration.md)
- [MCP Integration](./mcp-integration.md)
- [Troubleshooting](./troubleshooting.md)
