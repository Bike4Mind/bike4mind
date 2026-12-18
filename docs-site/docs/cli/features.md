---
title: Features Guide
description: How the B4M CLI agent uses tools, asks for permission, saves sessions, loads context files, writes debug logs and handles input while it works.
sidebar_position: 6
last_reviewed: 2026-12-16
---

# Features Guide

This page explains how the B4M CLI agent works with tools, permissions, sessions, context files and debug logs.

## The agent

The CLI runs a ReAct (reasoning and acting) agent. In each iteration the model can call tools, read their results and call more tools, until it gives a final answer or reaches the iteration limit.

---

## Built-in tools

Some tools run on Bike4Mind's servers and the rest run locally in your CLI process. The tables below list some of the built-in tools.

### Server-side tools

These tools are sent to the Bike4Mind API and run there. They are available only when you are signed in.

| Tool | What it does |
|------|--------------|
| `web_search` | Searches the web to find pages about a topic. |
| `web_fetch` | Reads the content of a specific URL. |
| `weather_info` | Gets current weather from the OpenWeather API for a latitude and longitude. |

`web_search` and `web_fetch` can be billed in credits: a search answered by SerpAPI and a fetch through hosted Firecrawl are charged, while SearXNG searches, cached results and other fetches are free. When your account cannot cover a charge, the call does not run and the agent is told to ask you to add credits. See [Server-side tools](./tools.md#server-side-tools).

### Local tools

| Tool | What it does |
|------|--------------|
| `file_read` | Reads a file from the local filesystem. |
| `create_file` | Creates a new file or overwrites an existing one, creating parent directories if needed. |
| `edit_local_file` | Replaces one string in a file with new content. The string must match exactly one location in the file. |
| `glob_files` | Finds files that match a glob pattern, such as `src/**/*.ts`, newest first. |
| `grep_search` | Searches file contents for a regular expression and returns the matching lines with file paths and line numbers. |
| `delete_file` | Deletes a file, or a directory when the recursive option is set. |
| `bash_execute` | Runs a shell command. A long-running command can run in the background. |
| `dice_roll` | Returns the sum of rolling a die with a given number of sides a given number of times. |
| `math_evaluate` | Evaluates a math.js expression. |
| `current_datetime` | Gets the current date and time, with timezone support and date calculations. |

---

## Session Management

### Saving sessions

`/save [name]` saves the current conversation. Without a name it keeps the session's current name. A session with no messages is not saved (`Cannot save session with no messages`). On success the CLI prints `Session saved as "<name>"`. For longer sessions it can also generate a handoff for the next session and print where it was written.

`/resume` (alias `/sessions`) opens a selector of your 20 most recent saved sessions. `/clear` (alias `/new`) starts a new session. See [Commands](./commands.md#session-management-commands).

### Session storage

Sessions are saved to `~/.bike4mind/sessions/` as one JSON file per session, named by session id (`<id>.json`). Saved sessions with no messages are deleted when the list is read. Each file holds the conversation messages, token usage, the agent's steps for each reply and session metadata.

---

## Context Files

The CLI loads project-specific instructions from context files and includes them in the agent's system prompt.

### Supported files

Project files are read from your project root: the nearest folder at or above the working directory that contains `.git`, or the working directory when there is none. They are checked in this order, and the first one found is used:

1. `CLAUDE.local.md` - personal instructions, intended to be gitignored (highest priority)
2. `CLAUDE.md` - project instructions
3. `AGENTS.md` - cross-tool standard
4. `AI.local.md` - personal instructions, intended to be gitignored
5. `AI.md` - project instructions
6. `INSTRUCTIONS.md` - project instructions (lowest priority)

Global files, in `~/.bike4mind/`, checked in this order:

1. `AI.local.md` - personal global instructions
2. `AI.md` - global instructions

### How it works

- The CLI loads the first matching file from each layer, global and project, and joins them with the global content first and a `---` separator between them.
- A file must be 100KB or smaller. A symlink is rejected. In either case, or if the file cannot be read, the CLI shows a `Context file error` at startup and does not try the next file in that layer.
- The project layer is skipped when the project folder is not trusted. See [`/trust folder`](./commands.md#trust).
- A section headed `# Compact Instructions` or `## Compact Instructions` in a context file is used as guidance when the conversation is compacted.

### Example

Create a `CLAUDE.md` in your project:

```markdown
# Project Instructions

- Always use TypeScript strict mode
- Prefer functional components with hooks
- Run tests before committing
```

On startup the CLI prints the file it loaded:

```text
Project context: CLAUDE.md
```

For a global file it prints `Global context: AI.md` (or `AI.local.md`).

---

## Tool Permissions

### Permission prompt

Before a tool that needs permission runs, the CLI shows a `Permission Required` prompt with the tool name and its arguments, cut to 500 characters. For `edit_local_file` and `bash_execute` the arguments are hidden and a preview is shown instead. The choices are:

- **Allow once** - permit this execution only
- **Allow for this session** - stop asking for the rest of the session. For a shell command the label names the commands it remembers.
- **Always allow (trust this tool)** - trust the tool; not offered for a tool that cannot be trusted
- **Deny** - block this execution

Press a number to pick a choice, `y` for the first choice or `n` to deny, or use the arrow keys and Enter.

When the OS [sandbox](./sandbox/index.md) denies a command, the CLI asks whether to retry it without the sandbox. In the default screen mode this prompt is titled `Sandbox Blocked`, and it offers **Retry once without sandbox**, **Allow this command unsandboxed for the session** and **Deny**. Auto-accept mode, trusted tools and `--allowedTools` never answer it. It is not shown:

- when [`allowUnsandboxedCommands`](./sandbox/configuration.md#allowunsandboxedcommands) is `false`: the agent gets the sandbox error back
- for a command started in the background (`run_in_background` or `yield_time_ms`)
- for the same command in the same directory after you allowed it for the session, unless the CLI rates it high-risk
- when nobody can answer, as in a headless run: the agent gets the sandbox error back

### Which tools ask

- `dice_roll`, `math_evaluate` and `current_datetime` run without asking, unless your configuration denies them.
- `file_read`, `glob_files`, `grep_search`, `web_search`, `web_fetch` and `weather_info` ask until you trust them.
- `create_file`, `edit_local_file`, `delete_file` and `bash_execute` cannot be trusted. Their prompt still offers **Allow for this session**, except for a shell command whose scope the CLI cannot determine.
- MCP tools cannot be trusted either.

In auto-accept mode (Shift+Tab cycles the mode) file edits and prompt-by-default tools run without a prompt; shell commands, git commits and pushes, skills and MCP tools still ask (see [Auto-accept mode](./tools.md#auto-accept-mode)). When the sandbox is active in `auto-allow` mode, a `bash_execute` command that runs inside it does not ask. A high-risk shell command always asks, even then. In plan mode, tools that are not read-only are refused instead of prompting.

### Trusted tools

Manage automatic execution with slash commands:

- `/trusted` shows the folder-trust status for the project and lists every trusted tool.
- `/trust <tool-name>` trusts a tool and asks where to save that choice: this project only, the whole team, or globally. The two project choices need a trusted folder. A tool that cannot be trusted, or that your configuration denies, is refused. See [Trusting tools](./tools.md#trusting-tools) for how each choice is saved.
- `/untrust <tool-name>` removes a tool from the trusted list for this session and from `~/.bike4mind/config.json`, and prints `Tool '<tool-name>' removed from trusted list`. A trust saved in the project's `.bike4mind/local.json` or `.bike4mind/config.json` stays in that file.

See [Commands](./commands.md#tool-permission-commands) for the full behavior.

---

## Debug Logging

### Automatic logs

Every interactive session and every headless (`-p`) run writes a log to `~/.bike4mind/debug/<session-id>.txt`, whether or not you pass `--verbose`. An ACP session does not write one. The directory is created with mode 0700 and each file with mode 0600. Each line is `[timestamp] [LEVEL] message`, with the levels DEBUG, INFO, WARN and ERROR. An error entry can also record the error's details.

```bash
# List all debug logs
ls -lh ~/.bike4mind/debug/

# Follow a session's log while it runs
tail -f ~/.bike4mind/debug/<session-id>.txt
```

### Verbose mode

Without `--verbose`, DEBUG messages go only to the log file. With `--verbose` (alias `-v`), they are also shown in the console. `--debug-stream` adds every streaming event and implies `--verbose`.

### Log retention

When an interactive session starts, the CLI deletes files in `~/.bike4mind/debug/` that were last modified more than 30 days ago.

---

## Typing while the agent works

You can keep typing while a turn is running. Nothing you send is dropped, and a second turn never starts in parallel with the first.

- **Enter** steers the running turn. The message is added to the agent's next model request, which is sent after the current batch of tool calls finishes. If the agent has just answered and has iterations left, it reopens to take the message into account. A message the turn never reaches runs as the next turn.
- **Tab** queues the message as a follow-up. It runs as a new turn once the current one ends. Everything still queued at that point runs together as a single turn, in the order you sent it.
- **Esc** cancels the turn and moves any queued messages back into the input, where you can edit and resend them or clear them with Ctrl+C.

Queued messages appear above the input. Follow-ups are labelled `[next turn]`.

## Optional fullscreen mode

Run `b4m --fullscreen` to use the terminal's alternate screen. It needs an interactive terminal on both stdin and stdout; otherwise the CLI keeps its normal output. The default normal-screen mode is unchanged.

The alternate screen has no native scrollback, so press Ctrl+O to browse completed messages:

- Left and Right change the message.
- Up, Down, PageUp and PageDown scroll the message text.
- Ctrl+O again returns to the input.

A message's agent steps are shown as plain JSON text below its body. Command help and diagnostics are kept separately (the most recent 64K characters) and do not become conversation messages. Retained diagnostics are printed after the original screen is restored on exit. While a permission prompt is open, PageUp and PageDown scroll its pending arguments and preview without approving or denying.

---

## Next steps

- [Getting started](./getting-started.md)
- [Configuration](./configuration.md)
- [Commands](./commands.md)
- [Self-hosted Ollama](./local-models.md)
- [MCP integration](./mcp-integration.md)
- [Examples](./examples.md)
