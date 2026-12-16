---
title: B4M CLI Overview
description: What the b4m command-line agent does, how to install it, and where to go next.
sidebar_position: 1
---

# B4M CLI Overview

The **B4M CLI** (`@bike4mind/cli`) runs a Bike4Mind agent in your terminal: you chat with it, and it uses tools on your machine to read and change files and run commands.

## Key features

### Agent with tools

The agent reasons step by step and calls tools to finish a task. Built-in tools include:

- **Files**: read, create, edit, delete, find (`glob_files`) and search (`grep_search`) files.
- **Shell**: run commands with `bash_execute`.
- **Math, dice and date**: `math_evaluate`, `dice_roll`, `current_datetime`.
- **Web and weather** (when signed in): `web_search`, `web_fetch`, `weather_info`.

### Sessions

- Save a conversation with `/save` and pick it up again with `/resume`.
- `/context` shows how full the context window is; `/compact` summarizes the conversation into a new session.
- `/undo`, `/checkpoints` and `/restore` roll back file changes the agent made.

### MCP servers

Connect Model Context Protocol servers over stdio or HTTP, and manage them with `b4m mcp`. See [MCP Integration](./mcp-integration.md).

### Context files

The CLI loads instructions from a global file in `~/.bike4mind/` and one project file such as `CLAUDE.md` or `AGENTS.md`. See [Advanced Usage](./advanced-usage.md#context-files).

### Permissions

By default, tools that change files or run commands ask before they run. Some tools can be trusted with `/trust` so they stop asking (shell and file-writing tools cannot; see [Tool trust](./advanced-usage.md#tool-trust)), and repo config, agents, skills and MCP servers load only after `/trust folder`. Sign-in uses the OAuth device flow.

### Sandbox

The sandbox is off by default. When you turn it on, on macOS (Seatbelt) and Linux (Bubblewrap) it runs `bash_execute` commands with OS-level filesystem isolation; on Windows, or when the sandbox runtime is not installed, commands run unsandboxed with the normal permission prompts. Inside the sandbox, network access is off by default; when you turn it on, it goes through a proxy with a domain allowlist. Violations are recorded. See [Sandbox](./sandbox/index.md).

### Terminal interface

- Built with Ink (React for the terminal).
- Markdown replies with syntax-highlighted code.
- A diff preview in the permission prompt before a file edit.

### Debug logs

Interactive sessions and headless (`-p`) runs write a debug log to `~/.bike4mind/debug/`; ACP mode does not. `--verbose` also prints debug messages to the console. See [Advanced Usage](./advanced-usage.md#debug-logs).

### Your own backend

Point the CLI at a self-hosted Bike4Mind instance with `--api-url` or `/set-api`. See [Configuration](./configuration.md#choose-a-backend).

## Quick start

```bash
# Install globally
npm install -g @bike4mind/cli

# Run it
b4m

# Or run without installing
npx @bike4mind/cli
```

If you start signed out and no local model is available, the CLI starts sign-in for you. Otherwise run `/login` in the session. See [First Run](./getting-started.md#first-run).

The CLI needs Node.js 24 or later.

## Example interactions

```text
> List all TypeScript files in this project
> Explain what src/index.ts does

/save my-work    # Save the current conversation
/resume          # List saved sessions and resume one
```

## Architecture

- **UI**: Ink (React for terminals)
- **Language**: TypeScript, published as ES modules
- **State**: Zustand
- **Models**: Bike4Mind cloud models when signed in, and local Ollama models (see [Local Models](./local-models.md))
- **Tools**: built-in tools plus MCP servers

## Next steps

- [Getting Started](./getting-started.md) - install and first run
- [Commands Reference](./commands.md) - every slash command
- [Flags and Subcommands](./flags.md) - launch flags, subcommands and headless mode
- [Configuration](./configuration.md) - choose a backend and customize your setup
- [Sandbox](./sandbox/index.md) - command isolation
- [Serve Bike4Mind as an MCP server](./mcp-server.md)
- [Plugins](./plugins.md)
- [Local session messaging](./peer-messaging.md)
- [Run b4m inside a host app](./host-integration.md)
- [Examples](./examples.md)
- [Develop the CLI from Source](./development.md)
