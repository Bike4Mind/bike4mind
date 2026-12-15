---
title: MCP Integration
description: Extend B4M CLI with Model Context Protocol servers
sidebar_position: 5
---

# MCP Integration

Extend B4M CLI's capabilities by integrating Model Context Protocol (MCP) servers.

## What is MCP?

**Model Context Protocol (MCP)** is an open standard that lets AI applications access external data sources and tools. Think of it as a plugin system for AI agents.

**Use cases:**
- Access GitHub repositories, issues, and PRs
- Query databases and APIs
- Integrate with third-party services
- Add custom tools and capabilities

**Official MCP Specification:** https://modelcontextprotocol.io/

---

## Quick Setup Guides

### GitHub Integration

**Most developers want this!** Complete guide to integrating GitHub with B4M CLI:

**[GitHub MCP Setup Guide](./github-mcp-setup.md)**

Learn how to:
- Generate GitHub tokens
- Configure GitHub MCP
- Manage issues, PRs, and repositories
- Use GitHub Projects v2
- Troubleshoot common issues

**Quick setup:**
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

---

## Built-in MCP Servers

The monorepo ships four bundled MCP servers: `github`, `linkedin`, `atlassian` and `notion`. A server entry with no `command` starts the bundled server that matches its `name`. The tool modules below are what each server provides.

### GitHub
Manage repositories, issues, pull requests, and more.

**Configuration:**
```json
{
  "mcpServers": [
    {
      "name": "github",
      "enabled": true,
      "env": {
        "GITHUB_ACCESS_TOKEN": "ghp_your_token_here"
      }
    }
  ]
}
```

Set `GITHUB_ACCESS_TOKEN` to a GitHub token. See the [GitHub MCP setup guide](./github-mcp-setup.md) for creating one.

**Tool areas:** repositories, branches, commits, file contents, issues, issue types, labels, milestones, projects, pull requests, reviews, search, user, and workflows.

---

### LinkedIn
Manage LinkedIn posts and analytics.

**Configuration:**
```json
{
  "mcpServers": [
    {
      "name": "linkedin",
      "enabled": true,
      "env": {
        "LINKEDIN_ACCESS_TOKEN": "your_token",
        "COMPANY_NAME": "Your Company"
      }
    }
  ]
}
```

**Available tools:** `get_posts` and `get_company`.

---

### Atlassian
Integrate with Jira and Confluence.

**Configuration:**
```json
{
  "mcpServers": [
    {
      "name": "atlassian",
      "enabled": true,
      "env": {
        "ATLASSIAN_ACCESS_TOKEN": "your_token",
        "ATLASSIAN_CLOUD_ID": "your_cloud_id",
        "ATLASSIAN_SITE_URL": "https://yoursite.atlassian.net"
      }
    }
  ]
}
```

**Tool areas:** Jira issues, projects, users, workflows, agile boards, issue links and attachments; Confluence pages, comments, attachments and restrictions.

---

## Configuration Hierarchy

B4M CLI loads MCP server configurations from multiple sources with the following priority (lowest to highest):

1. **`.mcp.json`** (project root) - Shared across all development tools
2. **`~/.bike4mind/config.json`** (user's home) - User-specific global settings
3. **`.bike4mind/config.json`** (project root) - Team-shared B4M-specific settings
4. **`.bike4mind/local.json`** (project root) - Developer-specific overrides

**Example hierarchy:**

```plaintext
.mcp.json                    # ← Lowest priority (portable format)
  github, context7

~/.bike4mind/config.json     # ← User global config
  github (disabled),         # Overrides .mcp.json
  postgres

.bike4mind/config.json       # ← Project team config
  github (enabled),          # Overrides user config
  custom-api

.bike4mind/local.json        # ← Highest priority (developer-specific)
  context7 (disabled)        # Overrides all previous configs
```

**Result:** `github` (enabled), `postgres`, `custom-api`, `context7` (disabled)

:::tip
Use `.mcp.json` for configurations that should work across different tools (Claude Code, B4M CLI, etc.). Use B4M-specific configs for tool-specific settings or overrides.
:::

---

## Configuration Methods

### Method 1: Internal Servers (Auto-Discovery)

For MCP servers bundled with the monorepo, omit `command` and `args`—the CLI auto-discovers them:

```json
{
  "mcpServers": [
    {
      "name": "github",
      "enabled": true,
      "env": {
        "GITHUB_ACCESS_TOKEN": "ghp_..."
      }
    }
  ]
}
```

**How it works:**
- The CLI starts the bundled server script for `name` (`github`, `linkedin`, `atlassian` or `notion`) with Node.js, from the built `@bike4mind/mcp` package
- It talks to the server over stdio
- The bundled server receives only the variables it declares, listed in [Environment variables](#environment-variables)
- If the script is missing, the CLI reports `MCP Server script not found for <name>`

**Requirements:**
- The MCP package must be built. In the monorepo, run `pnpm core:build`

---

### Method 2: Docker Containers

Run MCP servers in Docker for isolation and portability:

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

**Docker flags:**
- `-i`: Interactive (required for stdio communication)
- `--rm`: Auto-remove container after exit
- `-e VAR`: Pass the variable through to the container. It must also be listed in this server's `env` block, because the server process does not inherit your shell environment

**Requirements:**
- Docker installed and running
- Image must be pulled or built: `docker pull ghcr.io/github/github-mcp-server`

---

### Method 3: NPX or Custom Commands

Run any MCP server via npx or custom executables:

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

**Use cases:**
- Public MCP packages from npm
- Custom MCP servers you've built
- Third-party integrations

---

## Environment variables

The MCP server process is not started with your whole shell environment. It gets the `env` block of its server entry plus the MCP SDK's own defaults (`PATH`, `HOME`, `SHELL`, `TERM`, `USER` on POSIX).

- **Entries with a `command`** (Docker, npx, any executable): everything in `env` is passed through, so `HTTPS_PROXY`, `NO_PROXY` and a `PATH` your wrapper needs all work. Keys that would make the runtime load code before the server starts are refused and logged by name: `NODE_*`, `LD_*`, `DYLD_*` and `ELECTRON_RUN_AS_NODE`.
- **Entries without a `command`** (bundled servers): only the variables that server declares are passed. Anything else in `env` is withheld and named in a warning.

| Bundled server | Variables it takes |
|----------------|--------------------|
| `github` | `GITHUB_ACCESS_TOKEN` (required), plus an optional selected-repositories variable |
| `linkedin` | `LINKEDIN_ACCESS_TOKEN` and `COMPANY_NAME` (both required) |
| `atlassian` | `ATLASSIAN_ACCESS_TOKEN`, `ATLASSIAN_CLOUD_ID`, `ATLASSIAN_SITE_URL` |
| `notion` | `NOTION_ACCESS_TOKEN`, `NOTION_WORKSPACE_ID`, `NOTION_WRITE_ENABLED`, `NOTION_ROOT_PAGE_ID`, `NOTION_ACCESS_MODE`, `NOTION_ALLOWED_PAGES`, `NOTION_EXCLUDED_PAGE_IDS`, `NOTION_DEBUG` |

A bundled `github` or `linkedin` server will not start without its required variables. The CLI checks first and reports the missing names.

---

## Managing MCP Servers

B4M CLI provides commands to manage MCP servers both inside and outside the interactive session.

### Inside CLI: View Status

Run `/mcp` (alias `/mcp:list`) inside the interactive session to open a full-screen viewer of your configured MCP servers and the tools each connected server provides. See [Commands](./commands.md#mcp).

### Outside CLI: Manage Servers

Use `b4m mcp` commands to add, remove, enable, or disable MCP servers:

#### List Servers

```bash
b4m mcp list
```

Shows all configured MCP servers and their status.

#### Add Server

```bash
b4m mcp add <name> -- <command> [args...]
```

**Important:** The `--` separator is required to separate the server name from the command.

**Examples:**

```bash
# Add Context7 MCP server
b4m mcp add context7 -- npx -y @upstash/context7-mcp

# Add GitHub MCP server via Docker
b4m mcp add github -- docker run -i ghcr.io/modelcontextprotocol/servers/github

# Add filesystem MCP server with allowed directory
b4m mcp add filesystem -- npx -y @modelcontextprotocol/server-filesystem /allowed/path
```

The server is added to `~/.bike4mind/config.json` and will be available the next time you start the CLI.

#### Remove Server

```bash
b4m mcp remove <name>
```

**Example:**

```bash
b4m mcp remove context7
```

#### Enable/Disable Server

```bash
# Enable a server
b4m mcp enable <name>

# Disable a server
b4m mcp disable <name>
```

**Example:**

```bash
# Temporarily disable GitHub server
b4m mcp disable github

# Re-enable it later
b4m mcp enable github
```

**Note:** Changes to MCP servers require restarting the CLI to take effect.

---

## Configuration Reference

### Configuration Formats

B4M CLI supports **two interchangeable formats** for MCP server configuration:

#### Format 1: Object Format (Portable)

This format is used by `.mcp.json` files and is compatible with Claude Code and other development tools. Server names are keys in an object:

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
      "args": ["-y", "@upstash/context7-mcp"],
      "env": {},
      "enabled": true
    }
  }
}
```

**Benefits:**
- ✅ Portable across development tools (Claude Code, B4M CLI, etc.)
- ✅ Easy to read and edit
- ✅ Natural de-duplication by server name

#### Format 2: Array Format (B4M Native)

This format uses an array with explicit `name` fields:

```json
{
  "mcpServers": [
    {
      "name": "github",
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<your-token>" },
      "enabled": true
    },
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

**Both formats are fully supported** in all B4M configuration files:
- `.mcp.json` (project-level)
- `.bike4mind/config.json` (project team-shared)
- `.bike4mind/local.json` (developer-specific)
- `~/.bike4mind/config.json` (global user config)

:::tip
Use **object format** for better compatibility with other tools. Use **array format** if you prefer explicit ordering.
:::

### Field Definitions

**Object format:**
```typescript
{
  "serverName": {
    "command": string?,     // Executable (omit for internal servers)
    "args": string[]?,      // Command arguments
    "env": {                // Environment variables
      [key: string]: string
    },
    "enabled": boolean?     // Default: true
  }
}
```

**Array format:**
```typescript
{
  "name": string,         // Unique identifier for the server
  "command": string?,     // Executable (omit for internal servers)
  "args": string[]?,      // Command arguments
  "env": {                // Environment variables
    [key: string]: string
  },
  "enabled": boolean?     // Default: true
}
```

### Example: `.mcp.json` (Project-Level Config)

Create a `.mcp.json` file in your project root for team-shared MCP configuration:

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
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<your-token>" }
    },
    "context7": {
      "command": "npx",
      "args": ["-y", "@upstash/context7-mcp"]
    }
  }
}
```

:::info
`.mcp.json` files use the **object format** for portability across tools. The `enabled` field defaults to `true` if omitted.
:::

### Example: Full Configuration (Array Format)

```json
{
  "mcpServers": [
    {
      "name": "github",
      "enabled": true,
      "env": {
        "GITHUB_ACCESS_TOKEN": "ghp_abc123"
      }
    },
    {
      "name": "custom-api",
      "command": "node",
      "args": ["/path/to/mcp-server.js"],
      "env": {
        "API_KEY": "xyz789"
      },
      "enabled": true
    },
    {
      "name": "disabled-server",
      "enabled": false,
      "env": {}
    }
  ]
}
```

---

## Using MCP Tools

Once configured, MCP tools are available automatically in conversations.

### Discovery

The agent can see all available MCP tools:

```bash
> What MCP tools are available?

I have access to these MCP tools:

**GitHub:**
- github__list_repos
- github__create_issue
- github__list_issues
- github__get_pull_request
... (and more)
```

### Execution

Tools are called automatically when relevant:

```bash
> List my GitHub repositories

[mcp:github__list_repos]

Here are your repositories:
1. myuser/project-a (TypeScript)
2. myuser/project-b (Python)
3. myuser/docs (Markdown)
```

### Permission Control

MCP tools follow the same permission system as built-in tools.

**First use prompts for permission.** The prompt shows the tool name and its arguments, and offers Allow once, Allow for this session, Always allow (trust this tool) and Deny.

**Manage permissions:**

```bash
# Trust an MCP tool
/trust github__create_issue

# Untrust an MCP tool
/untrust github__create_issue

# List trusted tools (includes MCP)
/trusted
```

---

## Building Custom MCP Servers

### Server Structure

```javascript
// my-mcp-server.js
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const server = new Server({
  name: 'my-custom-server',
  version: '1.0.0',
});

// Register tools
server.setRequestHandler('tools/list', async () => ({
  tools: [
    {
      name: 'my_tool',
      description: 'Does something useful',
      inputSchema: {
        type: 'object',
        properties: {
          input: { type: 'string' }
        },
        required: ['input']
      }
    }
  ]
}));

// Handle tool calls
server.setRequestHandler('tools/call', async (request) => {
  if (request.params.name === 'my_tool') {
    return {
      content: [
        {
          type: 'text',
          text: `Processed: ${request.params.arguments.input}`
        }
      ]
    };
  }
});

// Start server
const transport = new StdioServerTransport();
await server.connect(transport);
```

### Add to B4M CLI

```json
{
  "mcpServers": [
    {
      "name": "my-server",
      "command": "node",
      "args": ["/path/to/my-mcp-server.js"],
      "env": {
        "API_KEY": "..."
      },
      "enabled": true
    }
  ]
}
```

**Learn more:** [MCP Specification](https://modelcontextprotocol.io/)

---

## Community MCP Servers

Explore public MCP servers:

### Official Servers

- **@modelcontextprotocol/server-filesystem** - File operations
- **@modelcontextprotocol/server-github** - GitHub integration
- **@modelcontextprotocol/server-postgres** - PostgreSQL queries

### Third-Party Servers

Search npm for MCP servers:
```bash
npm search mcp-server
```

**Install and use:**
```json
{
  "mcpServers": [
    {
      "name": "community-server",
      "command": "npx",
      "args": ["-y", "@someone/mcp-server-name"],
      "enabled": true
    }
  ]
}
```

---

## Troubleshooting MCP

### Server Won't Start

**Check if Docker is running (for Docker servers):**
```bash
docker ps
```

**Check if the bundled server is built:**
```bash
ls b4m-core/mcp/dist/github/index.mjs
```

If missing, build it:
```bash
pnpm core:build
```

### Tool Not Found

**Verify server is enabled:**
```json
{
  "enabled": true  // Make sure this is true
}
```

**Check debug logs:**
```bash
b4m --verbose
# Or view logs
tail -f ~/.bike4mind/debug/*.txt
```

### Permission Denied

**Check environment variables are set:**
```json
{
  "env": {
    "GITHUB_ACCESS_TOKEN": "ghp_..."  // Must not be empty
  }
}
```

### Server Crashes

**Check command is correct:**
```json
{
  "command": "node",  // Must be in PATH
  "args": ["/full/path/to/server.js"]  // Use absolute path
}
```

**View stderr output:**
```bash
b4m --verbose
# Server errors appear in console
```

---

## Advanced MCP Configuration

### Multiple Instances

Run the same server multiple times with different configs:

```json
{
  "mcpServers": [
    {
      "name": "github-personal",
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "GITHUB_TOKEN", "mcp-github"],
      "env": {
        "GITHUB_TOKEN": "ghp_personal_token"
      },
      "enabled": true
    },
    {
      "name": "github-work",
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "GITHUB_TOKEN", "mcp-github"],
      "env": {
        "GITHUB_TOKEN": "ghp_work_token"
      },
      "enabled": true
    }
  ]
}
```

### Enable a server for one project

Keep a server disabled in `~/.bike4mind/config.json`, then enable it in the project's `.bike4mind/local.json` (or `.bike4mind/config.json` to share it with your team). Later layers override earlier ones; see [Configuration Hierarchy](#configuration-hierarchy). Project config applies only in a trusted folder; see [`/trust folder`](./commands.md#trust).

---

## Next steps

- [GitHub MCP setup](./github-mcp-setup.md) - Dedicated GitHub integration guide
- [Configuration](./configuration.md) - General CLI configuration
- [Commands](./commands.md) - Tool permission commands
- [Troubleshooting](./troubleshooting.md) - Common MCP issues
- [MCP specification](https://modelcontextprotocol.io/) - Official MCP docs
