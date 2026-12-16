---
title: GitHub MCP Setup
description: Connect the B4M CLI to GitHub's official MCP server so the agent can work with your repositories, issues and pull requests.
sidebar_position: 6
last_reviewed: 2026-12-16
---

# GitHub MCP Setup

You connect the B4M CLI to GitHub's official MCP server, `github/github-mcp-server`, so the agent can read and change your repositories, issues and pull requests from the terminal.

## Prerequisites

- Docker installed and running. The server runs from the public image `ghcr.io/github/github-mcp-server`.
- A GitHub personal access token. Create a fine-grained token at https://github.com/settings/personal-access-tokens/new. The server can use many GitHub APIs, so grant only the permissions you are comfortable giving an AI agent.

## 1. Add the server to your CLI config

Add the server to `~/.bike4mind/config.json`:

```json
{
  "mcpServers": {
    "github": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "-e",
        "GITHUB_PERSONAL_ACCESS_TOKEN",
        "ghcr.io/github/github-mcp-server"
      ],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "<your-github-token>"
      }
    }
  }
}
```

Put the token in the `env` block. The CLI does not pass your shell environment to an MCP server: the server process gets only a small base set (`HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and `USER` on macOS and Linux; on Windows a set such as `APPDATA`, `PATH`, `TEMP` and `USERPROFILE`) plus the variables in its `env` block. The CLI leaves out `env` entries whose names start with `NODE_`, `LD_` or `DYLD_`, and `ELECTRON_RUN_AS_NODE`. A token you only `export` in your shell never reaches the container. The CLI does not expand `${VAR}` references in `env` values either.

`-e GITHUB_PERSONAL_ACCESS_TOKEN` with no value tells Docker to copy that variable from its own environment, which the CLI fills from the `env` block, into the container.

## 2. Check the server is configured

```bash
b4m mcp list
```

For each server the list shows its name with `Enabled` or `Disabled`, its command line (`Command: docker run -i --rm -e GITHUB_PERSONAL_ACCESS_TOKEN ghcr.io/github/github-mcp-server`), and, when the server has an `env` block, an `Env vars:` line. The line shows the names of the `env` variables, not their values. Start the CLI again after a change: servers connect when it starts.

## Project `.mcp.json`

You can also define the server in a `.mcp.json` file at the project root (the nearest folder with `.git`, or the current folder outside Git), in the same `mcpServers` shape. An `mcpServers` entry in the project's `.bike4mind/config.json` or `.bike4mind/local.json` is treated the same way. The CLI starts such a server only after you trust the folder and then approve the server:

- The folder trust prompt offers **Trust this folder - load its config, agents, skills and MCP servers**.
- The server approval prompt offers **Approve all - start these servers (asks again if they change)**. A change to the server definition, including an `env` value, asks again.
- A server with the same name in `~/.bike4mind/config.json` wins; the project definition is ignored.
- On any run without an interactive terminal, including headless mode (`--prompt` or `-p`), the CLI shows no approval prompt: it skips project servers that are not approved and prints a warning that names them.
- In a folder you have not trusted, the CLI does not read the project files, so it starts none of their servers and prints no warning about them. Trust the folder from the startup prompt or with `/trust folder`.
- With `B4M_NO_PROJECT_CONFIG=1` set, the CLI reads no project files, so it starts no project servers.

A `.mcp.json` whose `env` block holds the token holds a secret. Keep such a file out of version control.

## Tool names

The CLI prefixes every MCP tool with the server name in lower case and two underscores. With the server named `github`, GitHub's `issue_read` tool becomes `github__issue_read`. Two servers named `github-personal` and `github-work` give `github-personal__issue_read` and `github-work__issue_read`, so you can configure one per account, each with its own token.

The agent picks the tools itself when you ask about GitHub. For how the CLI asks before it runs an MCP tool, see [MCP integration](./mcp-integration.md#permissions).

## Available tools

When you set no toolsets, the GitHub server enables its default toolsets: `context`, `repos`, `issues`, `pull_requests` and `users`. They include, among others:

| Toolset | Tools |
|---|---|
| `context` | `get_me` |
| `issues` | `issue_read`, `issue_write`, `list_issues`, `search_issues`, `add_issue_comment` |
| `pull_requests` | `list_pull_requests`, `pull_request_read`, `create_pull_request`, `merge_pull_request` |
| `repos` | `get_file_contents`, `list_branches`, `list_commits`, `get_commit`, `search_code`, `search_repositories` |

The full list is in the [GitHub MCP server README](https://github.com/github/github-mcp-server).

### Choose toolsets

To enable other toolsets, such as `projects`, set `GITHUB_TOOLSETS` and forward it to the container:

```json
{
  "mcpServers": {
    "github": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "-e",
        "GITHUB_PERSONAL_ACCESS_TOKEN",
        "-e",
        "GITHUB_TOOLSETS",
        "ghcr.io/github/github-mcp-server"
      ],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "<your-github-token>",
        "GITHUB_TOOLSETS": "default,projects"
      }
    }
  }
}
```

## GitHub Enterprise

For GitHub Enterprise Server or GitHub Enterprise Cloud with data residency, set `GITHUB_HOST` the same way: add `"-e", "GITHUB_HOST"` to `args` and `"GITHUB_HOST": "https://<your-hostname>"` to `env`. For GitHub Enterprise Server, prefix the hostname with `https://`. For data residency, use `https://<your-subdomain>.ghe.com`.

## Troubleshooting

### The GitHub tools do not appear

The CLI hides the server's own error output. Run the container yourself with the token set, to see why it fails. In a macOS or Linux shell:

```bash
docker ps
docker pull ghcr.io/github/github-mcp-server
GITHUB_PERSONAL_ACCESS_TOKEN=<your-github-token> docker run -i --rm -e GITHUB_PERSONAL_ACCESS_TOKEN ghcr.io/github/github-mcp-server
```

If `docker pull` fails although the image is public, your stored login for `ghcr.io` may have expired. Run `docker logout ghcr.io` and pull again.

Also check:

- `b4m mcp list` shows the server as enabled. Run `b4m mcp enable github` if it is disabled.
- The token is in the server's `env` block, not only in your shell.
- For a server in `.mcp.json`, you trusted the folder and approved the server.

For more detail, start the CLI with verbose logging: `b4m --verbose` (or `B4M_VERBOSE=1 b4m`).

### GitHub refuses a request or cannot find a repository

Check the token's expiration, repository access and permissions on GitHub under **Settings > Developer settings > Personal access tokens > Fine-grained tokens**, then update the `env` block and start the CLI again.

## Next steps

- [MCP integration](./mcp-integration.md) - how the CLI loads and manages MCP servers.
- [Configuration](./configuration.md) - the CLI config files.
- [Troubleshooting](./troubleshooting.md) - other CLI issues.
