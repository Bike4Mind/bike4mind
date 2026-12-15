---
title: Configuration
description: Configure and customize the B4M CLI
sidebar_position: 4
---

# Configuration

Learn how to configure and customize B4M CLI to fit your workflow.

## Configuration File

All configuration is stored in `~/.bike4mind/config.json`.

**Location:**
- macOS/Linux: `~/.bike4mind/config.json`
- Windows: `%USERPROFILE%\.bike4mind\config.json`

**Permissions:**
- File mode: `0600` (readable/writable by owner only)
- Contains sensitive data (API keys, tokens)

### View Current Configuration

```bash
# In CLI
/config

# Or inspect file directly
cat ~/.bike4mind/config.json
```

### Example Configuration

A trimmed example. The CLI writes and validates this file; prefer `/config` and the slash commands over editing it by hand.

```json
{
  "version": "<cli-version>",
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
  "trustedTools": ["bash_execute"],
  "mcpServers": [
    {
      "name": "github",
      "enabled": true,
      "env": {
        "GITHUB_ACCESS_TOKEN": "<your-token>"
      }
    }
  ]
}
```

---

## Authentication

### Sign in

You sign in with the `/login` command inside a `b4m` session. There is no `b4m login` subcommand.

If you start `b4m` signed out and no local model is available, the CLI starts sign-in for you and prints `Welcome to B4M CLI! Sign in to use Bike4Mind cloud models.` If a local model is available, it starts a local session instead and prints `Signed out: chatting with local models only. Run /login to use Bike4Mind cloud models.`

Sign-in uses the OAuth device flow:

1. The CLI shows a `Device Authorization` box with a sign-in link and a code. When the link is on the server you configured (https, or http on localhost), the CLI opens your browser and shows `Opening browser automatically... If it doesn't open, visit this link:`.
2. Press `c` to copy the link, or open the address shown after `Or open` and type the code.
3. In the browser, check that the page shows the same code and click **Approve Device**.
4. The CLI prints `Successfully authenticated!` and `Logged in as <account> on <host>`.

While it waits, the box shows `Waiting for user authorization...` and how many minutes the code stays valid. Press Esc to cancel. You cannot run `/login` while a reply is running; the CLI prints `Finish or stop the current reply (Esc) before running /login.`

### Tokens

The CLI saves the tokens under `auth` in `~/.bike4mind/config.json` (`accessToken`, `refreshToken`, `expiresAt`, `userId`) and keeps the file at mode `0600`.

- `/whoami` shows the signed-in user.
- `/logout` clears the sign-in and prints `Successfully logged out`.
- At startup, an expired access token is refreshed. If the server rejects the refresh, run `/login` again. If the refresh cannot finish (for example, no network), the CLI keeps the tokens and tries again next run.

---

## Choose a backend

The CLI talks to one Bike4Mind server at a time: the hosted service, a local dev server, or your own instance.

### How the CLI picks a server

The CLI resolves the server in this order:

1. A custom URL you set with `--api-url`, `--dev` or `/set-api`.
2. The default service built into the package when it was published.
3. When you run the CLI from source (no built `dist/`), the local dev server `http://localhost:3000`.
4. Otherwise, no server. The CLI asks you to pick one before you sign in.

On a fresh install of a package that has a built-in default, the CLI also asks once, with the question `Where should b4m connect?` and three choices: `Hosted (<host>)`, `Local dev server (http://localhost:3000)` and `Custom / self-hosted URL...`. Any choice you make, with the picker or a flag or command below, is remembered in `~/.bike4mind/config.json`.

The startup banner shows the server as `API Environment: <name> (<url>)`. The name is `Production` for the built-in default, `Local Dev` for a localhost URL, `Self-Hosted` for any other custom URL, and `Unconfigured` when there is none. Run `/api-info` inside a session to see it again.

### Switch servers

| Action | Command |
|--------|---------|
| Built-in default service | `b4m --prod` |
| Local dev server (`http://localhost:3000`) | `b4m --dev` (also `--local`) |
| Any other server | `b4m --api-url <url>`, or `/set-api <url>` in a session |
| Back to the default | `b4m --reset-api`, or `/reset-api` in a session |
| Show the current server | `/api-info` |

A bare `b4m` reopens the server you last chose.

- `--dev` and `--prod` keep a saved sign-in for each server, so switching back does not ask you to sign in again. On a server you have not used yet, the CLI prints `Not logged in here yet` and you run `/login`.
- `--api-url` and `--reset-api` clear the current sign-in, print what they did, and exit. Run `b4m` again and sign in.
- `/set-api` and `/reset-api` also clear the current sign-in. Restart the CLI, then run `/login`.

The URL must start with `http://` or `https://`; the CLI trims spaces and trailing slashes.

### Use your self-hosted instance

The open core serves sign-in and chat itself, so `b4m` works against a self-hosted instance. With the default self-host stack, the app listens on port 3000:

```bash
b4m --api-url http://localhost:3000
b4m
```

Then run `/login`. The default stack catches outgoing mail, including sign-in codes, in Mailpit at `http://localhost:8025`. If you changed the app's host port, use that port in the URL. See [Self-hosting](../self-host/index.md) to set up the stack.

### Use any other deployment

`--api-url` accepts any reachable Bike4Mind URL:

```bash
b4m --api-url https://app.example.com
b4m --reset-api      # back to the built-in default
```

## Tool API Keys

You do not configure API keys for the built-in tools. `weather_info`, `web_search` and `web_fetch` run on the Bike4Mind server, and the CLI offers them only while you are signed in.

### Server-Side Tools (No Keys Required)

| Tool | Description |
|------|-------------|
| `weather_info` | Get current weather |
| `web_search` | Search the web |
| `web_fetch` | Fetch a web page |

### Local Tools (No Keys Required)

All local tools execute without external API keys:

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

**None of these require API keys or configuration.**

---

## Tool Permissions

Control which tools can execute automatically vs. requiring permission.

### Trusted Tools

Tools in the `trustedTools` array execute without asking permission:

```json
{
  "trustedTools": [
    "bash_execute",
    "web_search",
    "weather_info"
  ]
}
```

### Manage Trusted Tools

```bash
# View trusted tools
/trusted

# Trust a tool (add to list)
/trust bash_execute

# Untrust a tool (remove from list)
/untrust bash_execute
```

### Permission Prompt

When a non-trusted tool tries to execute:

```
┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓
┃ ⚠️ Permission Required                      ┃
┃                                            ┃
┃ Tool: bash_execute                         ┃
┃                                            ┃
┃ Arguments:                                 ┃
┃   { "command": "ls -la /home" }            ┃
┃                                            ┃
┃ ❯ ✓ Allow once                             ┃
┃   ✓ Always allow (trust this tool)         ┃
┃   ✗ Deny                                   ┃
┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛
```

**Options:**
- **Allow once** - Permit this execution only
- **Always allow** - Trust this tool (won't ask again)
- **Deny** - Block this execution

### Safety Recommendations

✅ **Safe to trust:**
- `dice_roll` - Random number generation
- `math_evaluate` - Safe mathematical calculations
- `current_datetime` - Read-only date/time info
- `file_read` - Read-only file access
- `glob_files` - Read-only file searching
- `grep_search` - Read-only content searching

⚠️ **Use caution:**
- `bash_execute` - Can run any shell command
- `web_search` - Makes external HTTP requests
- `weather_info` - Makes external API calls
- `create_file` - Creates new files
- `edit_local_file` - Modifies existing files

🛑 **Rarely trust (review each time):**
- `delete_file` - Permanently deletes files
- MCP tools with file write access
- Tools that modify system state
- Tools from unknown sources

---

## Context Files

B4M CLI automatically loads project-specific instructions from context files.

### Supported Files

The CLI looks for these files in your current directory (priority order):

1. `CLAUDE.local.md` - Personal instructions (gitignored)
2. `CLAUDE.md` - Project instructions (committed)
3. `AGENTS.md` - Cross-tool standard
4. `AI.local.md` - Personal instructions
5. `AI.md` - Project instructions
6. `INSTRUCTIONS.md` - Project instructions (lowest priority)

**Global context files** (in `~/.bike4mind/`):
1. `AI.local.md` - Personal global instructions
2. `AI.md` - Global instructions

### How It Works

- CLI loads the **first matching file** from each layer (global and project)
- Project files take precedence over global files
- Only one file from each layer is loaded
- `.local.md` files are for personal preferences (add to `.gitignore`)

**Example startup:**

```bash
$ b4m

📄 Global context: ~/.bike4mind/AI.md
📄 Project context: CLAUDE.md

>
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

## Documentation
- Update README for user-facing changes
- Add JSDoc comments to exported functions
EOF
```

**For all your projects (global):**

```bash
cat > ~/.bike4mind/AI.md << 'EOF'
# Personal AI Assistant Preferences

- Always explain your reasoning
- Provide code examples when relevant
- Use clear, concise language
- Ask clarifying questions when uncertain
EOF
```

### Context File Limits

- Maximum size: 100 KB per file
- Symlinks are rejected for security
- Must be valid UTF-8 text
- Markdown formatting recommended (but not required)

### Best Practices

✅ **Do:**
- Use descriptive, actionable instructions
- Keep it concise and focused
- Use `.local.md` for personal preferences
- Commit project-level instructions (e.g., `CLAUDE.md`)
- Update as project standards evolve

❌ **Don't:**
- Include sensitive information (API keys, credentials)
- Make files too large (keep under 10KB when possible)
- Use as a dump for everything (be selective)
- Duplicate instructions between global and project files

### Example Use Cases

**Project-specific coding standards:**
```markdown
# API Development Guidelines

- Use REST conventions
- Validate all inputs with Zod
- Return errors as `{ error: string }`
- Include request ID in logs
```

**Team workflow:**
```markdown
# PR Review Checklist

Before requesting review:
- [ ] Tests pass locally
- [ ] No TypeScript errors
- [ ] Updated CHANGELOG.md
- [ ] Added documentation
```

**Personal preferences:**
```markdown
# My Preferences

- I prefer async/await over promises
- Explain complex algorithms step-by-step
- Suggest improvements even when not asked
```

---

## MCP Servers

See [MCP Integration →](/cli/mcp-integration) for complete documentation.

**Quick reference:**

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

---

## Input History

Everything you submit at the prompt (messages, slash commands, `!` shell commands) is saved to `~/.bike4mind/history.jsonl`, so `Up` and `Down` recall it in later sessions too. History is per user and shared by every project and every open CLI session.

- The file holds one JSON object per line and is readable only by you (mode `0600`).
- `Up` recalls the newest 500 distinct entries. Re-running an older command moves it to the top instead of listing it twice.
- Sessions only append to the file. Once it passes 600 lines, the CLI rewrites it on startup with the newest 500 entries.
- Empty input is not saved, and neither is an entry larger than 16 KiB.
- Input that looks like it carries a credential is not written to the file: a key, token, secret or password name followed by `=` or `:` (including quoted JSON and YAML keys), a flag such as `--api-key`, `--token` or `--db-password` with a value, a URL with a password in it, an `Authorization:`, `x-api-key:` or `Bearer` header, a private key block, a JWT, a value with a well-known key prefix, a secret name set with `config set` (as in `aws configure set` or `npm config set`), `mysql -p<password>`, `curl -u user:password`, `docker login -p`, `sshpass -p` and `gh secret set --body`. You can still recall such input with `Up` in the session where you typed it.
- If the file holds lines the CLI would not save now (for example from an older version), they are removed the next time it starts.
- Delete the file to clear your history.

To stop saving history, set `B4M_NO_HISTORY=1`. `Up` then recalls only the current session.

---

## Debug Logging

### Automatic Debug Logs

Debug logs are **always** written to `~/.bike4mind/debug/[session-id].txt`.

**What's logged:**
- Session configuration
- HTTP requests/responses
- SSE streaming events
- Tool execution details
- Error diagnostics
- Authentication flow

**Location:**
```bash
~/.bike4mind/debug/
├── abc123-session-id.txt
├── def456-session-id.txt
└── ...
```

**Retention:**
- Logs older than 30 days are auto-deleted on CLI startup
- You can manually delete logs anytime

### Verbose Console Output

Enable verbose output with `--verbose` or `-v`:

```bash
b4m --verbose
```

This shows debug logs in the console in addition to writing to file.

**Use verbose when:**
- Debugging issues in real-time
- Developing integrations
- Troubleshooting tool execution
- Investigating API errors

### View Debug Logs

```bash
# List all debug logs
ls -lh ~/.bike4mind/debug/

# View latest log
cat ~/.bike4mind/debug/*.txt | tail -n 100

# Follow logs in real-time (during session)
tail -f ~/.bike4mind/debug/[session-id].txt
```

---

## Storage Locations

### Directory Structure

```
~/.bike4mind/
├── config.json              # Main configuration (0600 permissions)
├── sessions/                # Saved conversations
│   ├── my-work.json
│   ├── debugging.json
│   └── research.json
├── debug/                   # Debug logs (auto-cleanup after 30 days)
│   ├── abc123.txt
│   └── def456.txt
└── images/                  # Cached images (if image rendering enabled)
    ├── img-001.png
    └── img-002.jpg
```

### Backup Configuration

To backup your configuration:

```bash
# Backup
cp ~/.bike4mind/config.json ~/.bike4mind/config.backup.json

# Restore
cp ~/.bike4mind/config.backup.json ~/.bike4mind/config.json
```

### Reset to Defaults

To start fresh:

```bash
# Remove all configuration and data
rm -rf ~/.bike4mind/

# Remove configuration only (keep sessions)
rm ~/.bike4mind/config.json
```

**Note:** You'll need to re-authenticate after removing config.

---

## Environment Variables

| Variable | Purpose |
|----------|---------|
| `B4M_VERBOSE` | Set to `1` to show debug logs in the console, like `--verbose`. |
| `B4M_OLLAMA_HOST` | An Ollama server for `b4m models` and the MCP model tools. `--ollama-host` sets it for one run. |
| `B4M_API_URL`, `B4M_API_KEY` | Server URL and API key for `b4m mcp serve`. See [Serve Bike4Mind as an MCP server](./mcp-server.md#authentication-and-endpoint). |

The interactive session reads its server from the config file, not from `B4M_API_URL`.

---

## Configuration Precedence

Settings come from these layers, highest first:

1. Command-line flags for this run (for example `--verbose` or `--add-dir`).
2. Project configuration in `.bike4mind/config.json`, then `.bike4mind/local.json` (skip both with `--no-project-config`). Project files can set the default model and preferences, but they can only tighten security settings such as the sandbox and disabled tools.
3. Your global configuration in `~/.bike4mind/config.json`.
4. Built-in defaults.

---

## Troubleshooting Configuration

### Config File Corruption

If your config is corrupted:

```bash
# Backup corrupt file
mv ~/.bike4mind/config.json ~/.bike4mind/config.broken.json

# Let CLI recreate defaults
b4m
```

### Permission Errors

Fix file permissions:

```bash
# Correct permissions for config
chmod 600 ~/.bike4mind/config.json

# Correct permissions for directory
chmod 700 ~/.bike4mind/
```

### Invalid JSON

Validate your config file:

```bash
# Check if JSON is valid
cat ~/.bike4mind/config.json | jq .

# If jq not installed
python3 -m json.tool ~/.bike4mind/config.json
```

---

## See Also

- [Commands Reference →](/cli/commands) - All available commands
- [MCP Integration →](/cli/mcp-integration) - Setting up MCP servers
- [Troubleshooting →](/cli/troubleshooting) - Common issues and solutions
- [Advanced Usage →](/cli/advanced-usage) - Best practices and tips
