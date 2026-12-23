---
title: MCP Integration
description: Connect external Model Context Protocol servers to the B4M CLI, where they are configured, and how their tools are approved.
sidebar_position: 5
last_reviewed: 2026-12-16
---

# MCP Integration

You connect external Model Context Protocol (MCP) servers to the B4M CLI so the agent can use their tools.

## What is MCP?

MCP (Model Context Protocol) is an open-source standard for connecting AI applications to external systems such as data sources and tools. See the [MCP site](https://modelcontextprotocol.io/).

To go the other way and expose Bike4Mind to an MCP client, see [Serve Bike4Mind as an MCP server](./mcp-server.md).

## Quick start: GitHub

The [GitHub MCP setup guide](./github-mcp-setup.md) covers GitHub in detail. A minimal entry that runs GitHub's own server image in Docker:

```json
{
  "mcpServers": {
    "github": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN",
        "ghcr.io/github/github-mcp-server"
      ],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "<your-token>"
      }
    }
  }
}
```

A variable passed with `-e NAME` must also be listed in the server's `env` block; see [Environment variables](#environment-variables).

## Server types

Every server entry is exactly one of:

- **stdio**: it has a `command` (and optional `args`). The CLI starts the process and talks to it over stdin and stdout.
- **HTTP**: it has a `url` (and optional `headers`). The CLI connects to that streamable-HTTP endpoint.

An entry with neither `command` nor `url`, or with both, fails validation. What happens then depends on the file: an invalid `~/.bike4mind/config.json` prints "Global config validation error" and the CLI runs with the default configuration; an invalid project file is ignored and the error is printed.

### Docker

```json
{
  "mcpServers": [
    {
      "name": "github",
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "-e", "GITHUB_PERSONAL_ACCESS_TOKEN",
        "ghcr.io/github/github-mcp-server"
      ],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "<your-token>"
      },
      "enabled": true
    }
  ]
}
```

- `-i` keeps stdin open, which the stdio connection needs.
- `--rm` removes the container when it exits.
- `-e VAR` passes the variable into the container. It must also be in this server's `env` block, because the server process does not inherit your shell environment.

Docker must be installed and running.

### npx or any executable

```json
{
  "mcpServers": [
    {
      "name": "filesystem",
      "command": "npx",
      "args": [
        "-y",
        "@modelcontextprotocol/server-filesystem",
        "/path/to/allowed/dir"
      ],
      "env": {},
      "enabled": true
    }
  ]
}
```

A bare command name such as `npx` or `node` is found through the `PATH` the server process receives.

### HTTP

```json
{
  "mcpServers": {
    "my-remote": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

## Environment variables

A stdio server process is not started with your whole shell environment. It gets the `env` block of its entry, on top of the MCP SDK's default set: `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and `USER` on macOS and Linux, and a fixed Windows set (including `APPDATA`, `PATH`, `TEMP`, `USERNAME` and `USERPROFILE`) on Windows.

Everything in `env` is passed through, so `HTTPS_PROXY`, `NO_PROXY` and a `PATH` your wrapper needs all work. Keys that make the runtime load code before the server starts are withheld: names starting with `NODE_`, `LD_` or `DYLD_`, and `ELECTRON_RUN_AS_NODE` (matched case-insensitively). Withheld key names are logged; their values are not.

## Where servers are configured

| File | Scope |
|---|---|
| `~/.bike4mind/config.json` | Your user config. `b4m mcp add`, `remove`, `enable` and `disable` write here. |
| `.mcp.json` | Project root. |
| `.bike4mind/config.json` | Project root. |
| `.bike4mind/local.json` | Project root. |

The project root is the nearest parent folder that contains `.git`, or the current folder when there is none.

### How the files combine

- **Your user config always wins.** A project file cannot replace a server that `~/.bike4mind/config.json` defines with the same name; that project entry is dropped.
- Among the project files, a later one replaces an earlier one by name, in this order: `.mcp.json`, then `.bike4mind/config.json`, then `.bike4mind/local.json`.
- **Project files load only in a trusted folder.** Until you trust the folder (at the startup prompt, or with `/trust folder`; see [`/trust`](./commands.md#trust)), its MCP servers are not loaded at all. After `/trust folder`, restart `b4m` to start them.
- **`B4M_NO_PROJECT_CONFIG=1` turns project files off.** With it set, the CLI reads none of the three project files, even in a trusted folder.
- **Each enabled project server needs your approval.** When you start `b4m` in a terminal, it lists the project servers not yet approved (name, command or URL, env key names with values shown only for keys such as `PATH` that change what runs, and header key names) and offers **Skip - don't start these this session** or **Approve all - start these servers (asks again if they change)**. **Skip** saves nothing, so the prompt comes back at the next start. Approval is stored per folder in `~/.bike4mind/config.json` and covers the exact definition, including env and header values, so any change asks again. `/untrust folder` clears the folder's approvals. A project server with `"enabled": false` needs no approval, since it does not start.
- **Without a terminal prompt, unapproved servers stay off.** When the CLI cannot ask (no terminal, a host app launched it with a prompt, a headless `-p` run, or `b4m acp`), it prints a warning that starts "Skipping", names the servers and tells you to run `b4m` interactively in the folder to approve them.

### Launch flags

| Flag | Effect |
|---|---|
| `--mcp-config <file>` | Adds the servers in that JSON file (`{ "mcpServers": ... }`, object or array form) for this run, without the approval prompt. A server it names replaces one with the same name from any config file. A missing or invalid file prints an error and adds nothing. |
| `--strict-mcp-config` | With `--mcp-config`, connects only the servers in that file and ignores the MCP servers in every config file. If that file is missing or invalid, no server connects. Without `--mcp-config` it has no effect. |

## Configuration format

`mcpServers` can be an object keyed by server name, or an array of entries with a `name` field. Both forms work in all four files and in a `--mcp-config` file.

**Object form:**

```json
{
  "mcpServers": {
    "github": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<your-token>" },
      "enabled": true
    },
    "context7": {
      "command": "npx",
      "args": ["-y", "@upstash/context7-mcp"]
    }
  }
}
```

**Array form:**

```json
{
  "mcpServers": [
    {
      "name": "context7",
      "command": "npx",
      "args": ["-y", "@upstash/context7-mcp"],
      "env": {},
      "enabled": true
    }
  ]
}
```

### Fields

| Field | Type | Notes |
|---|---|---|
| `name` | string | Array form only. In the object form, the key is the name. |
| `type` | `"stdio"` or `"http"` | Optional. The CLI picks the transport from `command` or `url`, not from this field. |
| `command` | string | stdio servers. |
| `args` | string array | stdio servers. Optional. |
| `url` | string | HTTP servers. |
| `headers` | string map | HTTP servers. Optional. |
| `env` | string map | stdio servers. Optional. Defaults to empty. |
| `enabled` | boolean | Optional. Defaults to `true`. |

## Managing servers

### Inside the CLI

Run `/mcp` (alias `/mcp:list`) to see MCP server status and connected tools. See [Commands](./commands.md#mcp).

### From the shell

```bash
b4m mcp list
b4m mcp add <name> -- <command> [args...]
b4m mcp remove <name>
b4m mcp enable <name>
b4m mcp disable <name>
```

- `b4m mcp list` prints each server with **Enabled** or **Disabled**, its command (or its URL, for an HTTP server), and its env variable names. It lists your user config's servers; in a trusted folder, the project servers you approved and the project servers set to `"enabled": false`; and the servers from `--mcp-config` when you pass it.
- `b4m mcp add` needs the `--` separator between the name and the command. The name may contain only letters, digits, dashes and underscores, and must not already be in the list `b4m mcp list` shows. The server is saved to `~/.bike4mind/config.json` with an empty `env` and is available the next time you start the CLI. To add env variables, edit the file.
- `b4m mcp remove` removes only servers saved in `~/.bike4mind/config.json`. For a server from a project file or from `--mcp-config`, it refuses and tells you where the server comes from; to remove one of those, edit that file. If you remove a saved server and another source defines the same name, the command tells you that definition remains.
- `b4m mcp enable` and `b4m mcp disable` change only servers saved in `~/.bike4mind/config.json`. For a server from a project file or from `--mcp-config`, they refuse and tell you to change it in that file.

```bash
b4m mcp add context7 -- npx -y @upstash/context7-mcp
b4m mcp add filesystem -- npx -y @modelcontextprotocol/server-filesystem /allowed/path
b4m mcp disable context7
```

## Using MCP tools

Each tool is offered to the agent as `<server>__<tool>`, with the server name lowercased (for example `context7__<tool>`). Two entries for the same server under different names therefore give separate tool sets.

### Permissions

An MCP tool asks before it runs. The prompt shows the tool name and its arguments and offers **Allow once**, **Allow for this session** and **Deny**. An MCP tool cannot be trusted permanently: `/trust <tool>` on one answers that it "cannot be trusted (it's in the 'prompt_always' category)".

After you choose **Allow for this session**, it runs without a prompt for the rest of the session.

Plan mode refuses MCP tools, because they are not read-only. In a headless `-p` run, the rules in [Permissions in headless mode](./flags.md#permissions-in-headless-mode) decide.

## Troubleshooting

- **A server does not connect.** Connection failures are written to the session debug log in `~/.bike4mind/debug/` and, with `b4m --verbose`, to the console. The server's own stderr output is not shown.
- **A project server does not start.** Check that the folder is trusted and that you approved the server. A server whose name is also in `~/.bike4mind/config.json` never starts from the project file.
- **A tool is missing.** Check that `enabled` is not `false`, and run `/mcp` to see the server's state. The CLI caches each server's tool list in `~/.bike4mind/mcp-schema-cache.json` and, while the server's definition is unchanged, offers the cached tools at startup and connects in the background. A tool the server added since then appears the next time you start the CLI.
- **Docker servers.** Run `docker ps` to check that Docker is running.

## Multiple instances

Give each instance its own name:

```json
{
  "mcpServers": [
    {
      "name": "github-personal",
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<personal-token>" },
      "enabled": true
    },
    {
      "name": "github-work",
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<work-token>" },
      "enabled": true
    }
  ]
}
```

## Next steps

- [GitHub MCP setup](./github-mcp-setup.md) - GitHub integration guide.
- [Serve Bike4Mind as an MCP server](./mcp-server.md) - the opposite direction.
- [Configuration](./configuration.md) - general CLI configuration.
- [Commands](./commands.md) - `/mcp` and the trust commands.
- [Troubleshooting](./troubleshooting.md) - common problems.
