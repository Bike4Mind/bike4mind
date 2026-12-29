---
title: Flags and Subcommands
description: Launch flags, subcommands and headless mode for the b4m command.
sidebar_position: 19
last_reviewed: 2026-12-16
---

# Flags and Subcommands

This page lists the flags you pass to `b4m` when you start it, its subcommands, and how to run a single prompt without the interactive UI.

## Usage

```bash
b4m [options] ["initial prompt"]
```

A positional prompt seeds and submits the first turn, and the interactive UI stays open:

```bash
b4m "review the recent changes"
```

Run `b4m --help` for the live list of flags.

## Backend flags

These flags choose which Bike4Mind server the CLI talks to. `--dev` and `--prod` keep a separate sign-in for each backend, so switching back reuses the earlier sign-in. See [Choose a backend](./configuration.md#choose-a-backend) for details.

| Flag | Effect |
|------|--------|
| `--dev` | Point the CLI at the local dev server (`http://localhost:3000`) and remember it. `-dev`, `--local` and `-local` do the same. |
| `--prod` | Point the CLI at the default service built into the package and remember it. `-prod`, `--production` and `-production` do the same. If the package has no default service, it stops with an error and changes nothing. |
| `--api-url <url>` | Set a custom server URL, clear the current sign-in, then exit. Only `http://` and `https://` URLs are accepted. |
| `--reset-api` | Clear the custom server URL and the current sign-in, then exit. |

After `b4m mcp serve`, `--local` is that command's own flag instead of the `--dev` alias. With any `b4m mcp` command, `--api-url` and `--reset-api` do not change your saved config or exit; `b4m mcp serve --api-url <url>` points only that server at a backend. See [Serve Bike4Mind as an MCP server](./mcp-server.md).

## Session flags

| Flag | Effect |
|------|--------|
| `--verbose`, `-v` | Show debug logs in the console. |
| `--debug-stream` | Log every streamed server event. Turns on `--verbose`. |
| `--fullscreen` | Use the terminal's alternate screen (TTY only). Ctrl+O browses completed messages. |
| `--no-project-config` | Skip the project's `.bike4mind/` configuration and its `.mcp.json`. |
| `--add-dir <dir>` | Give the agent access to another directory. You can repeat it. |
| `--ollama-host <url>` | Add the models of an Ollama server to the model picker, for example `http://localhost:11434`. |
| `--no-remote-skills` | Skip fetching your Bike4Mind web skills for this run and use local files only. |

The flags a host app passes when it launches `b4m` (`--mcp-config`, `--strict-mcp-config`, `--append-system-prompt`, `--allowedTools`, `--settings`, `--session-id`, `--resume`) are covered in [Run b4m inside a host app](./host-integration.md).

## Info flags

| Flag | Effect |
|------|--------|
| `--help`, `-h` | Show help. |
| `--version`, `-V` | Show the CLI version. |

## Subcommands

| Command | What it does |
|---------|--------------|
| `b4m mcp list` | List configured MCP servers. |
| `b4m mcp add <name> -- <command...>` | Add an MCP server. |
| `b4m mcp remove <name>` | Remove an MCP server. |
| `b4m mcp enable <name>`, `b4m mcp disable <name>` | Turn an MCP server on or off. |
| `b4m mcp serve` | Serve Bike4Mind as an MCP server. See [Serve Bike4Mind as an MCP server](./mcp-server.md). |
| `b4m plugin list`, `add`, `remove` | Manage plugins. See [Plugins](./plugins.md). |
| `b4m skills push <path>` | Create or update a Bike4Mind skill from a local folder, `SKILL.md` or `commands/*.md` file. See [Commands](./commands.md). |
| `b4m models ...` | Find, download and use local models. See [Local Model Commands](./model-commands.md). |
| `b4m mirror <dir>` | Mirror your notebooks into a local bundle. One run syncs once and exits; `--watch <seconds>` keeps syncing, pausing that long between passes. |
| `b4m acp` | Run as an Agent Client Protocol (ACP) stdio server for editors such as Zed. |
| `b4m host <command>` | Run b4m-host, which reports this machine's hardware and Ollama to Bike4Mind. It must be the first argument. |
| `b4m update` | Check for and install CLI updates. |
| `b4m doctor` | Run diagnostic checks on the installation. |

`b4m doctor` checks the Node.js version (24 or later), whether the npm registry is reachable and whether a newer version exists, whether the global npm path is writable, whether ripgrep is available, and whether the config file exists.

## Headless mode

Run one prompt without the interactive UI, for scripts and CI. Text piped to standard input is added to the prompt:

```bash
b4m -p "Summarize CHANGELOG.md"
b4m -p "List the top 3 risks" --output-format json
b4m -p "Fix the failing test" --output-format stream-json
```

| Flag | Effect |
|------|--------|
| `-p`, `--prompt <query>` | Run a single query and exit. |
| `--output-format <format>` | `text` (default), `json` or `stream-json`. `json` also applies to [`b4m models`](./model-commands.md). |
| `--dangerously-skip-permissions` | Allow every tool permission prompt. Use with care. |
| `--permission-policy <file>` | Decide permission prompts from a JSON policy file. |

The output formats:

- `text` prints the final answer.
- `json` prints one JSON object with the answer (`result`), the agent's `steps`, `tokenUsage`, `iterations` and `toolCalls`, plus `schemaVersion` and `runId`. When the run fails, it prints one object with `schemaVersion`, `runId` and `error` (the message) instead, and exits with code 1.
- `stream-json` prints one JSON line per event as it happens (`thought`, `action`, `observation`), then a `result` line. A failure prints an `error` line. Every tool call that needs permission prints a `permission_request` line (`toolName`, `risk`, `kind`), then a `permission_decision` line (`toolName`, `action`, `reason`, `risk`, `kind`) with the decision headless mode made. Every line also carries `schemaVersion` and a `runId` shared by the whole run.

With `text` or `json`, a denied permission prints a warning on standard error instead.

A headless run differs from an interactive session in a few ways:

- Signed out, it uses local models only.
- It never trusts a folder for you. In a folder you have not trusted, the project's configuration, skills, agents and context file are not loaded.
- If the agent asks you a question, it gets an empty answer.

### Permissions in headless mode

Tools that never ask for permission, tools you trusted earlier, and sandboxed commands in the sandbox's auto-allow mode run without a permission prompt. For every other prompt nobody is there to answer, so the CLI decides:

1. With `--dangerously-skip-permissions`, every prompt is allowed.
2. Otherwise, a request to run outside the sandbox or to access another directory is denied.
3. Otherwise, with `--permission-policy`, the policy decides.
4. With no policy, the request is denied.

A policy file has four optional keys. `deny` wins over `allow`, `allow` wins over the risk level, and `defaultAction` applies when nothing matches:

```json
{
  "allow": ["file_read"],
  "deny": ["bash_execute"],
  "maxAutoAllowRisk": "low",
  "defaultAction": "deny"
}
```

`allow` and `deny` list exact tool names. `maxAutoAllowRisk` is `low`, `medium` or `high`. `defaultAction` is `allow` or `deny` and defaults to `deny`. The CLI rejects a policy that sets `maxAutoAllowRisk` together with `"defaultAction": "allow"`, and a policy with unknown keys.

## Next steps

- [Configuration](./configuration.md)
- [Commands](./commands.md)
- [Run b4m inside a host app](./host-integration.md)
