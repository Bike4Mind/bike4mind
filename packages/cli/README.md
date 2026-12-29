# Bike4Mind CLI

`@bike4mind/cli` installs `b4m`, an interactive terminal agent for Bike4Mind. It chats with Bike4Mind cloud models or with local models on Ollama, uses tools to read and edit files and run commands, connects to MCP servers, and saves your sessions. It can talk to the hosted Bike4Mind service, a local dev server, or your own self-hosted instance.

Full documentation: **https://docs.bike4mind.com/cli**

## Requirements

- Node.js 24 or later

## Install

```bash
npm install -g @bike4mind/cli
```

This installs two equivalent commands, `b4m` and `bike4mind`. To run the CLI without installing it:

```bash
npx -p @bike4mind/cli b4m
```

Check the install:

```bash
b4m --version
b4m doctor
```

## Quick start

1. Start the CLI:

   ```bash
   b4m
   ```

   If you are signed out and a local model is available (on Ollama or a model server saved in Bike4Mind Desktop), the CLI starts a local session. If no local model is available, it starts sign-in for you.

2. Sign in with the `/login` command inside the session. The CLI shows a `Device Authorization` box with a link and a code, and opens your browser when the link is on the server you configured. Press `c` to copy the link if the browser does not open.

3. In the browser, check that the page shows the same code and click **Approve Device**. The CLI prints `Successfully authenticated!`.

4. Type a message, or `/help` for the list of commands.

To use your own instance instead of the default service, point the CLI at it first, then start it again and run `/login`:

```bash
b4m --api-url https://app.example.com
b4m
```

## Main commands

Launch flags and subcommands:

| Command | What it does |
|---------|--------------|
| `b4m` | Start an interactive session. |
| `b4m "<prompt>"` | Start a session and submit the first turn. |
| `b4m -p "<prompt>"` | Run one prompt without the UI and exit (`--output-format text`, `json` or `stream-json`). |
| `b4m --dev`, `b4m --prod` | Switch to the local dev server or the default service, and remember it. |
| `b4m --api-url <url>` | Use another Bike4Mind server, such as a self-hosted instance. |
| `b4m mcp list`, `add`, `remove`, `enable`, `disable` | Manage the MCP servers the CLI connects to. |
| `b4m mcp serve` | Serve Bike4Mind as an MCP server for other MCP clients. |
| `b4m models ...` | Find, download and use local models on Ollama. |
| `b4m plugin list`, `add`, `remove` | Manage plugins. |
| `b4m skills push <path>` | Create or update a Bike4Mind skill from a local folder or file. |
| `b4m update` | Check for and install CLI updates. |
| `b4m doctor` | Run diagnostic checks on the installation. |

Slash commands inside a session:

| Command | What it does |
|---------|--------------|
| `/login`, `/logout`, `/whoami` | Sign in, sign out, show the signed-in user. |
| `/help` | Show help. |
| `/resume` | List and resume saved sessions. |
| `/clear` | Start a new session. |
| `/usage` | Show credit usage and balance. |
| `/api-info`, `/set-api <url>`, `/reset-api` | Show or change the server. |
| `/mcp` | Show MCP server status and connected tools. |
| `/config` | Open the interactive configuration editor. |
| `/exit` | Exit the CLI. |

Run `/help` in a session for the full list, including your custom commands.

## Documentation

- [Overview](https://docs.bike4mind.com/cli)
- [Getting started](https://docs.bike4mind.com/cli/getting-started)
- [Flags and subcommands](https://docs.bike4mind.com/cli/flags)
- [Commands](https://docs.bike4mind.com/cli/commands)
- [Configuration and choosing a backend](https://docs.bike4mind.com/cli/configuration)
- [Tools](https://docs.bike4mind.com/cli/tools)
- [MCP integration](https://docs.bike4mind.com/cli/mcp-integration)
- [Serve Bike4Mind as an MCP server](https://docs.bike4mind.com/cli/mcp-server)
- [Self-hosted Ollama](https://docs.bike4mind.com/cli/local-models) and [local model commands](https://docs.bike4mind.com/cli/model-commands)
- [Plugins](https://docs.bike4mind.com/cli/plugins)
- [Local session messaging](https://docs.bike4mind.com/cli/peer-messaging)
- [Run b4m inside a host app](https://docs.bike4mind.com/cli/host-integration)
- [Troubleshooting](https://docs.bike4mind.com/cli/troubleshooting)
- [Develop the CLI from source](https://docs.bike4mind.com/cli/development)

## License

BUSL-1.1
