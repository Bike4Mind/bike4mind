---
title: Configuration
description: Where the B4M CLI keeps its configuration, how it signs in and picks a server, and how tool trust, context files, history and debug logs work.
sidebar_position: 4
---

# Configuration

This page explains where B4M CLI keeps its settings and how to change them.

## Configuration File

Your global configuration is stored in `~/.bike4mind/config.json`. A project can add its own layer; see [Configuration Precedence](#configuration-precedence).

**Location:**
- macOS/Linux: `~/.bike4mind/config.json`
- Windows: `%USERPROFILE%\.bike4mind\config.json`

**Permissions:**
- On macOS and Linux, the CLI writes the file with mode `0600`. When it loads a file with any other mode, it prints `Config file has insecure permissions` and sets it back to `0600`.
- The file holds your sign-in tokens and any secrets you put in it, such as MCP server `env` values.

### View Current Configuration

```bash
# In CLI: open the interactive configuration editor
/config

# Or inspect file directly
cat ~/.bike4mind/config.json
```

### Example Configuration

A trimmed example: the real file also has required `preferences` and `tools` objects, so do not use this as a complete file. The CLI writes and validates the file; prefer `/config` and the slash commands over editing it by hand.

```json
{
  "version": "<config-version>",
  "userId": "<user-id>",
  "defaultModel": "<model-id>",
  "auth": {
    "accessToken": "<access-token>",
    "refreshToken": "<refresh-token>",
    "expiresAt": "2026-01-01T00:00:00.000Z",
    "userId": "<user-id>"
  },
  "apiConfig": {
    "customUrl": "https://app.example.com",
    "endpointChosen": true
  },
  "trustedTools": ["file_read"],
  "mcpServers": [
    {
      "name": "example",
      "command": "<server-command>",
      "args": [],
      "enabled": true,
      "env": {
        "EXAMPLE_TOKEN": "<your-token>"
      }
    }
  ]
}
```

---

## Authentication

### Sign in

You sign in with the `/login` command inside a `b4m` session. There is no `b4m login` subcommand.

If you start `b4m` signed out and no local model is available, the CLI starts sign-in for you and prints `Welcome to B4M CLI! Sign in to use Bike4Mind cloud models.` When the server rejected your saved sign-in, it prints `Your session has expired. Let's re-authenticate.` instead, and when the sign-in could not be checked (for example, no network), it prints `Could not check your Bike4Mind sign-in (<reason>). Sign in to continue, or restart b4m to try again.` On a fresh install of a package with a built-in default server, or when no server is configured, it first asks you to pick a server (see [How the CLI picks a server](#how-the-cli-picks-a-server)). If a local model is available, it starts a local session instead, in all three cases, and prints `Signed out: chatting with local models only. Run /login to use Bike4Mind cloud models.` (see [Chat without signing in](./local-models.md#chat-without-signing-in)).

Sign-in uses the OAuth device flow:

1. The CLI shows a `Device Authorization` box with a sign-in link and a code. When the link is on the server you configured and uses https (or http on `localhost` or `127.0.0.1`), the CLI opens your browser and shows `Opening browser automatically... If it doesn't open, visit this link:`. Otherwise it does not open the browser and shows a message that starts with `Not opening browser`.
2. Press `c` to copy the link (or the code, when there is no link the CLI trusts), or open the address shown after `Or open` and type the code. When the verification address itself is not on the configured server, or is plain http away from `localhost`, there is no copy key: open the address only if you trust it.
3. In the browser, check that the page shows the same code and click **Approve Device**.
4. The CLI prints `Successfully authenticated!` and `Logged in as <account> on <host>`.

While it waits, the box shows `Waiting for user authorization...` and how many minutes the code stays valid. Press Esc to cancel. You cannot run `/login` while a reply is running; the CLI prints `Finish or stop the current reply (Esc) before running /login.`

### Tokens

The CLI saves the tokens under `auth` in `~/.bike4mind/config.json` (`accessToken`, `refreshToken`, `expiresAt`, `userId`).

- `/whoami` shows the signed-in user ID, whether the token is still valid, and when it expires.
- `/logout` clears the sign-in and prints `Successfully logged out`.
- At startup, an expired access token is refreshed, waiting up to 10 seconds. If the server rejects the refresh, you are signed out: run `/login` again. If the refresh cannot finish (for example, no network), the CLI keeps the tokens and tries again next run; meanwhile the session runs signed out, on local models when one is available, otherwise by asking you to sign in.

---

## Choose a backend

The CLI talks to one Bike4Mind server at a time: the hosted service, a local dev server, or your own instance.

### How the CLI picks a server

The CLI resolves the server in this order:

1. A custom URL you set with `--api-url`, `--dev` or `/set-api`.
2. The default service built into the package when it was published.
3. When you run the CLI from source (no built `dist/`, or `NODE_ENV=development`), the local dev server `http://localhost:3000`.
4. Otherwise, no server. The CLI asks you to pick one before you sign in.

On a fresh install of a package that has a built-in default, when you are not signed in and have not picked a server yet, the CLI also asks with the question `Where should b4m connect?` and three choices: `Hosted (<host>)`, `Local dev server (http://localhost:3000)` and `Custom / self-hosted URL`. Any choice you make, with the picker or a flag or command below, is remembered in `~/.bike4mind/config.json`.

When you are signed in, the startup banner shows the server as `API Environment: <name> (<url>)`. The name is `Production` for the built-in default, `Local Dev` for a `localhost` or `127.0.0.1` URL (and for the from-source default), and `Self-Hosted` for any other custom URL. Run `/api-info` inside a session to see the type and URL; it shows `Unconfigured` when no server is set.

### Switch servers

| Action | Command |
|--------|---------|
| Built-in default service | `b4m --prod` (also `--production`) |
| Local dev server (`http://localhost:3000`) | `b4m --dev` (also `--local`) |
| Any other server | `b4m --api-url <url>`, or `/set-api <url>` in a session |
| Back to the default | `b4m --reset-api`, or `/reset-api` in a session |
| Show the current server | `/api-info` |

A bare `b4m` reopens the server you last chose.

- `--dev` and `--prod` keep a saved sign-in for each server, so switching back does not ask you to sign in again. When the saved sign-in for that server is missing or past its expiry time, the CLI prints `Not logged in here yet`. An expired sign-in that the server still accepts is refreshed at the next startup without asking (see [Tokens](#tokens)); run `/login` when the CLI asks you to sign in.
- `--api-url` and `--reset-api` clear the current sign-in, print what they did, and exit. Run `b4m` again and sign in.
- `/set-api` and `/reset-api` also clear the current sign-in. Restart the CLI, then run `/login`.

The URL must start with `http://` or `https://`; the CLI trims spaces and trailing slashes.

### Use your self-hosted instance

A self-hosted instance serves the device sign-in routes, and its app tells the CLI where its chat completion service listens (`CHAT_COMPLETION_PUBLIC_URL` in `.env.selfhost.example`). With the default self-host stack, the app listens on port 3000:

```bash
b4m --api-url http://localhost:3000
b4m
```

Then run `/login`. The default stack catches outgoing mail, including sign-in codes, in Mailpit at `http://localhost:8025`. If you changed the app's host port (`APP_HOST_PORT`), use that port in the URL. See [Self-hosting](../self-host/index.md) to set up the stack.

### Use any other deployment

`--api-url` accepts any reachable Bike4Mind URL:

```bash
b4m --api-url https://app.example.com
b4m --reset-api      # back to the built-in default
```

## Tool API Keys

You do not configure API keys for most built-in tools. `weather_info`, `web_search` and `web_fetch` run on the Bike4Mind server with its keys, and the CLI offers them only while you are signed in. The server-side `decide` tool is offered only while you are signed in and the server lists at least one decision model you can call; see [decide](./tools.md#decide).

### Server-Side Tools (No Keys Required)

| Tool | Description |
|------|-------------|
| `weather_info` | Get current weather |
| `web_search` | Search the web |
| `web_fetch` | Fetch a web page |

### Local Tools (No Keys Required)

These local tools run on your machine without external API keys:

| Tool | Description |
|------|-------------|
| `file_read` | Read file contents |
| `create_file` | Create new files |
| `edit_local_file` | Edit existing files |
| `glob_files` | Find files by pattern |
| `grep_search` | Search file contents |
| `delete_file` | Delete files |
| `dice_roll` | Roll dice |
| `math_evaluate` | Evaluate math expressions |
| `current_datetime` | Get current date/time |
| `bash_execute` | Execute shell commands |

---

## Tool Permissions

Each tool has an approval level that decides when the CLI asks before running it.

| Approval | Tools (examples) | Behavior |
|----------|------------------|----------|
| Never asks | `dice_roll`, `math_evaluate`, `current_datetime` | Runs without a prompt. |
| Asks until trusted | `file_read`, `glob_files`, `grep_search`, `weather_info`, `web_search`, `web_fetch` | Asks unless the tool is in `trustedTools`. |
| Always asks | `bash_execute`, `create_file`, `edit_local_file`, `delete_file`, and every MCP tool | You can allow it for the current session, but you cannot trust it permanently. |

A tool listed in `tools.disabled` in your global configuration, or in `tools.denied` in a trusted project's `.bike4mind/config.json`, never runs: the CLI refuses every call to it in every mode, without a prompt.

When the sandbox runs in `auto-allow` mode and is active, a `bash_execute` command that runs inside the sandbox does not ask, unless the CLI rates the command high-risk. A denied tool is refused even there. In plan mode, tools that are not read-only are refused, except a write to the plan file.

### Trusted Tools

Tools in the `trustedTools` array run without asking, unless they are in the "Always asks" group or denied:

```json
{
  "trustedTools": [
    "file_read",
    "web_search",
    "weather_info"
  ]
}
```

### Manage Trusted Tools

```bash
# Show folder trust and the trusted tools
/trusted

# Trust a tool (add to list)
/trust file_read

# Untrust a tool (remove from list)
/untrust file_read
```

`/trust <tool>` asks `Where should this rule be saved?`: project settings (local) in `.bike4mind/local.json`, project settings (team-wide) in `.bike4mind/config.json`, or user settings in `~/.bike4mind/config.json`. The two project choices work only in a trusted folder. The team-wide choice trusts the tool for the current session and adds it to `tools.enabled`, which the CLI does not read as trust at the next start; use the local or user choice to keep the trust. For a tool in the "Always asks" group, or a denied tool, it prints that the tool cannot be trusted. `/untrust <tool>` removes the tool from the trusted tools, from the list in `~/.bike4mind/config.json` and from the list in `.bike4mind/local.json`, then names the lists it changed, or says the tool was trusted in neither. An **Allow for this session** answer lasts until the session ends; restart the CLI to end it.

### Permission Prompt

When a tool needs permission, the CLI shows a `Permission Required` box with the tool name and its arguments, and these options:

- **Allow once** - Permit this execution only
- **Allow for this session** - Stop asking for the rest of this session. For `bash_execute`, the label names the commands it covers.
- **Always allow (trust this tool)** - Add the tool to your trusted tools. Not offered for tools in the "Always asks" group.
- **Deny** - Block this execution

Press the option's number, `y` for the first option, `n` for **Deny**, or use the arrow keys and Enter.

---

## Context Files

B4M CLI loads instructions from context files and adds them to the agent's instructions.

### Supported Files

The CLI looks for these files in the project root (priority order). The project root is the nearest folder above your current directory that contains `.git`, or your current directory when there is none.

1. `CLAUDE.local.md`
2. `CLAUDE.md`
3. `AGENTS.md`
4. `AI.local.md`
5. `AI.md`
6. `INSTRUCTIONS.md` (lowest priority)

**Global context files** (in `~/.bike4mind/`):
1. `AI.local.md`
2. `AI.md`

### How It Works

- The CLI loads the **first matching file** from each layer (global and project). Only one file from each layer is loaded.
- When both layers have a file, the CLI uses both: the global file first, then the project file.
- A project context file loads only when you trust the folder. In an interactive terminal, an untrusted folder that has one of these files, or other repo config the folder trust covers (`config.json`, `local.json`, `agents` or `commands` in `.bike4mind/`, `.mcp.json`, or agents, skills or commands under `.claude/`), shows the prompt `This project ships Bike4Mind config that can run code.` at startup. The default choice, `Not now`, keeps it unloaded for the session. Without an interactive terminal, or when a host application launches the CLI with host flags and a queued prompt, there is no prompt and the project layer stays unloaded. Run `/trust folder` to trust it later and `/untrust folder` to revoke it. After `/trust folder`, project skills load right away; restart `b4m` to load the project context file, repo agents and MCP servers. `--no-project-config` skips the project layer.

The startup log names the files it loaded, in lines like these (after an icon):

```text
Global context: AI.md
Project context: CLAUDE.md
```

### Create a Context File

**For a specific project:**

```bash
cat > CLAUDE.md << 'EOF'
# TypeScript Project Instructions

## Code Style
- Use TypeScript strict mode
- Prefer functional components with hooks
- Follow existing patterns in codebase

## Testing
- Write tests for new features
- Run `pnpm test` before committing
EOF
```

**For all your projects (global):**

```bash
cat > ~/.bike4mind/AI.md << 'EOF'
# Personal AI Assistant Preferences

- Always explain your reasoning
- Provide code examples when relevant
EOF
```

### Context File Limits

- Maximum size: 100 KB per file. A larger file is not loaded, and the CLI shows a `Context file error` at startup.
- A context file that is a symbolic link is not loaded, and the CLI shows a `Context file error`.
- When the first file found in a layer cannot be loaded, the CLI does not try the next name in that layer.

---

## MCP Servers

See [MCP Integration](./mcp-integration.md) for complete documentation.

**Quick reference:** each server sets either `command` (a local process) or `url` (an HTTP server), not both.

```json
{
  "mcpServers": [
    {
      "name": "example",
      "command": "<server-command>",
      "args": [],
      "enabled": true,
      "env": {
        "EXAMPLE_TOKEN": "<your-token>"
      }
    }
  ]
}
```

`mcpServers` also accepts an object keyed by server name. MCP servers from a project's `.mcp.json` or `.bike4mind/` files load only in a trusted folder, and only after you approve each server's definition.

---

## Input History

Everything you submit at the prompt (messages, slash commands, `!` shell commands) is saved to `~/.bike4mind/history.jsonl`, so `Up` and `Down` recall it in later sessions too. History is per user and shared by every project and every open CLI session.

- The file holds one JSON object per line and is set to mode `0600`.
- `Up` recalls the newest 500 distinct entries. Re-running an older command moves it to the top instead of listing it twice.
- Sessions only append to the file. Once it passes 600 lines, the CLI rewrites it on startup with the newest 500 entries.
- Empty input is not saved, and neither is an entry larger than 16 KiB.
- Input that looks like it carries a credential is not written to the file: an API key, token, secret or password name followed by `=` or `:` (including quoted JSON and YAML keys), a flag such as `--api-key`, `--token` or `--db-password` with a value, a URL with a password in it, an `Authorization:`, `x-api-key:` or `Bearer` header, a private key block, a JWT, a value with a well-known key prefix, a secret name after `set` (as in `aws configure set` or `npm config set`), `mysql -p<password>`, `curl -u user:password`, `docker login -p`, `sshpass -p` and `gh secret set --body`. You can still recall such input with `Up` in the session where you typed it.
- If the file holds lines the CLI would not save now (for example from an older version), they are removed the next time it starts.
- Delete the file to clear your history.

To stop saving history, set `B4M_NO_HISTORY=1`. `Up` then recalls only the current session.

---

## Debug Logging

### Automatic Debug Logs

Each interactive session and each headless (`-p`) run writes a debug log to `~/.bike4mind/debug/<session-id>.txt`; an ACP session does not. The CLI sets the folder to mode `0700` and each log to `0600`.

**Location:**
```text
~/.bike4mind/debug/
  <session-id>.txt
  ...
```

**Retention:**
- When an interactive session starts, the CLI deletes files in this folder last modified more than 30 days ago.
- You can manually delete logs anytime.

### Verbose Console Output

Enable verbose output with `--verbose` or `-v`:

```bash
b4m --verbose
```

This shows debug logs in the console in addition to writing them to the file.

### View Debug Logs

```bash
# List all debug logs
ls -lh ~/.bike4mind/debug/

# Follow a log in real time (during a session)
tail -f ~/.bike4mind/debug/<session-id>.txt
```

---

## Storage Locations

### Directory Structure

```text
~/.bike4mind/
  config.json              # Global configuration (0600 permissions)
  history.jsonl            # Input history
  sessions/                # Saved conversations
    <session-id>.json
  debug/                   # Debug logs (deleted after 30 days)
    <session-id>.txt
  cli/images/              # Images you paste or drop, before upload
```

### Backup Configuration

To back up your configuration:

```bash
# Backup
cp ~/.bike4mind/config.json ~/.bike4mind/config.backup.json

# Restore
cp ~/.bike4mind/config.backup.json ~/.bike4mind/config.json
```

The backup holds your sign-in tokens too.

### Reset to Defaults

To start fresh:

```bash
# Remove all configuration and data
rm -rf ~/.bike4mind/

# Remove configuration only (keep sessions)
rm ~/.bike4mind/config.json
```

`rm -rf ~/.bike4mind/` also removes your global context files (`AI.md`, `AI.local.md`), the custom commands, agents and plugins kept under `~/.bike4mind/`, sessions, debug logs and history. Removing `config.json` removes your sign-in, server choice, trusted tools, trusted folders and MCP servers, so you sign in and trust folders again. Both remove local files only and do not contact the server.

---

## Environment Variables

| Variable | Purpose |
|----------|---------|
| `B4M_VERBOSE` | Set to `1` to show debug logs in the console, like `--verbose`. |
| `B4M_OLLAMA_HOST` | An Ollama server whose models the session adds to the model picker, and that `b4m models` and the MCP model tools use. `--ollama-host` sets it for one run; `b4m models --ollama-host` also saves it once the host answers. |
| `B4M_NO_HISTORY` | Set to `1` to stop saving input history. |
| `B4M_API_KEY` | API key for `b4m mcp serve` and `b4m skills push`, used instead of your saved sign-in. |
| `B4M_API_URL` | Server URL for `b4m mcp serve`. See [Serve Bike4Mind as an MCP server](./mcp-server.md#authentication-and-endpoint). |

The interactive session reads its server from the config file, not from `B4M_API_URL`.

---

## Configuration Precedence

Settings come from these layers, highest first:

1. Command-line flags for this run (for example `--no-remote-skills`, which overrides `preferences.enableRemoteSkills`).
2. Project configuration: `.bike4mind/local.json`, then `.bike4mind/config.json`, in the project root. These load only when you trust the folder; `--no-project-config` skips both.
3. Your global configuration in `~/.bike4mind/config.json`.
4. Built-in defaults.

`.bike4mind/config.json` can set the default model and add denied tools (`tools.denied`). Both project files can set some preferences (not `autoUpdate`, for example), but they can only tighten the sandbox, and they cannot re-enable a tool your global configuration disables. `.bike4mind/local.json` can also add trusted tools, except tools in the "Always asks" group and disabled or denied tools.

---

## Troubleshooting Configuration

### Config File Is Not Valid JSON

If the file is not valid JSON, the session stops at an `Initialization Error` that reads `Could not load <path>: it is not valid JSON.` Move the file aside:

```bash
# Backup corrupt file
mv ~/.bike4mind/config.json ~/.bike4mind/config.broken.json

# Start with built-in defaults, then sign in again
b4m
```

If the file is valid JSON but does not match the expected shape, the CLI prints `Global config validation error:` and `Using default configuration`, and runs with the built-in defaults.

### Permission Errors

Fix file permissions:

```bash
# Correct permissions for config
chmod 600 ~/.bike4mind/config.json
```

### Invalid JSON

Validate your config file:

```bash
# Check if JSON is valid
jq . ~/.bike4mind/config.json

# If jq not installed
python3 -m json.tool ~/.bike4mind/config.json
```

---

## See Also

- [Commands Reference](./commands.md) - All available commands
- [MCP Integration](./mcp-integration.md) - Setting up MCP servers
- [Troubleshooting](./troubleshooting.md) - Common issues and solutions
- [Advanced Usage](./advanced-usage.md) - Best practices and tips
