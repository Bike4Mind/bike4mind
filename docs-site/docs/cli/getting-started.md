---
title: Getting Started with B4M CLI
description: Install the B4M CLI, sign in with the device flow, and learn the first commands and files it uses
sidebar_position: 2
last_reviewed: 2026-12-16
---

# Getting Started with B4M CLI

Install the B4M CLI, sign in, and run your first session.

## Installation

Install B4M CLI globally to use the `b4m` command anywhere:

```bash
npm install -g @bike4mind/cli
```

The package installs the same program under a second name, `bike4mind`.

Or run it without installing:

```bash
npx --package=@bike4mind/cli -- b4m
```

**Verify installation:**

```bash
b4m --version
```

## System Requirements

- **Node.js**: version 24 or higher ([Download](https://nodejs.org/)).
- **Network**: signing in and Bike4Mind cloud models need a connection to your Bike4Mind server.

**Check your Node.js version:**

```bash
node --version
# Should show v24.0.0 or higher
```

## First Run

### 1. Start the CLI

```bash
b4m
```

What happens next depends on whether you are signed in:

- **Signed in.** The startup banner shows which server the CLI uses, as `API Environment: <name> (<url>)`.
- **Signed out, local model available.** The CLI starts a local session on a model from Ollama or a model server saved in Desktop, and prints `Signed out: chatting with local models only. Run /login to use Bike4Mind cloud models.` See [Self-hosted Ollama](./local-models.md).
- **Signed out, no local model.** The CLI starts sign-in for you and prints `Welcome to B4M CLI! Sign in to use Bike4Mind cloud models.` If your saved sign-in has expired, it prints `Your session has expired. Let's re-authenticate.` instead, and if it could not check your saved sign-in, it prints `Could not check your Bike4Mind sign-in (<reason>). Sign in to continue, or restart b4m to try again.`
- **No server chosen yet.** On the first run of a package with a built-in default server, or when no server is configured, the CLI asks `Where should b4m connect?` before sign-in. See [Choose a backend](./configuration.md#choose-a-backend).

### 2. Authenticate

You sign in with the `/login` command inside a `b4m` session. There is no `b4m login` subcommand.

```text
/login
```

Sign-in uses the OAuth device flow. The CLI shows a `Device Authorization` box like this:

```text
Device Authorization

Opening browser automatically... If it doesn't open, visit this link:

  https://app.example.com/activate?code=K2JQ-CRZ9

Or open https://app.example.com/activate and enter this code:

  K2JQ-CRZ9

Press c to copy the link

Waiting for user authorization...

Expires in 10 minutes

Press Esc to cancel.
```

1. When the link is on the server you configured (https, or http on `localhost` or `127.0.0.1`), the CLI opens your browser on it. Otherwise it shows a warning and does not open the browser.
2. If the browser does not open, press `c` to copy the link and paste it into a browser on any device, or open the address after `Or open` and type the code. When the server sends no full sign-in link, or the link fails the check in step 1, `c` copies the code instead. The `c` key is not offered when the verification address itself fails that check, or when the terminal does not support raw keyboard input.
3. In the browser, check that the page shows the same code and click **Approve Device**. Opening the link never approves on its own.
4. The CLI prints `Successfully authenticated!` and `Logged in as <account> on <host>`.

The copy uses the system clipboard tool when one is available (`pbcopy` on macOS, `clip` on Windows, and `wl-copy`, `xclip`, `xsel` or, under WSL, `clip.exe` on Linux) and your terminal's clipboard support (OSC 52). Over SSH it sends OSC 52 first. If the CLI reports `Copy failed`, select the link with your mouse instead.

When you run `/login` from a signed-out local session, press Esc to cancel and return to that session. You cannot run `/login` while a reply is running; the CLI prints `Finish or stop the current reply (Esc) before running /login.` The CLI saves your tokens in `~/.bike4mind/config.json` and writes that file with mode `0600`. See [Authentication](./configuration.md#authentication).

### 3. Start Chatting

Type a message at the prompt to send it to the model.

## Essential Commands

While chatting, you can use commands that start with `/`. [Commands Reference](./commands.md) lists them all.

### Authentication Commands

```text
/whoami          # Show the current authenticated user
/logout          # Clear authentication and sign out
/login           # Authenticate with your B4M account
```

### Session Management

```text
/sessions        # List and resume saved sessions (same as /resume)
/save my-work    # Save the current session as "my-work"
```

`/save` refuses a session with no messages.

### Configuration

```text
/config          # Open the interactive configuration editor
/api-info        # Show the current API configuration
/set-api <url>   # Connect to a self-hosted Bike4Mind instance
/reset-api       # Clear the custom API URL
```

`/set-api` and `/reset-api` also clear your sign-in. Restart the CLI and run `/login` afterwards.

### Tool Permissions

```text
/trusted         # Show folder-trust status and list trusted tools
/trust file_read # Trust the file_read tool
/untrust file_read # Remove file_read from the trusted list
/trust folder    # Trust this project's repo config, agents, skills and MCP servers
```

`/trust <tool>` asks where to save the trust. Some tools, such as `bash_execute`, cannot be trusted permanently; the CLI prints that the tool is in the `prompt_always` category.

### Help and Exit

```text
/help            # Show the help message
/exit            # Exit the CLI (same as /quit)
```

## CLI Flags

### Show Debug Logs

Run with `--verbose` or `-v` to print debug log lines in the console:

```bash
b4m --verbose
```

Interactive sessions and headless (`-p`) runs write debug logs to `~/.bike4mind/debug/<session-id>.txt` whether or not you pass `--verbose`.

### Check Version

```bash
b4m --version
# or
b4m -V
```

### Show Help

```bash
b4m --help
# or
b4m -h
```

## Project Context Files

B4M CLI loads project instructions from a context file at the project root: the nearest folder above your current directory that contains `.git`, or the current directory when there is none. It loads the project file only when the folder is trusted (for example with `/trust folder`).

### Supported Files (Priority Order)

The CLI uses the first of these files it finds:

1. `CLAUDE.local.md`
2. `CLAUDE.md`
3. `AGENTS.md`
4. `AI.local.md`
5. `AI.md`
6. `INSTRUCTIONS.md`

A context file must be 100KB or smaller, and the CLI reports a symlinked context file as an error instead of reading it. When the first file it finds is too large, a symlink or unreadable, the CLI reports the error and loads no project context file at all: it does not fall back to the next file in the list. The same applies to the global files. It also loads `AI.local.md` or `AI.md` from `~/.bike4mind/` as global context.

**Example: create a `CLAUDE.md`**

```bash
cat > CLAUDE.md << 'EOF'
# Project Instructions

- Always use TypeScript strict mode
- Run tests before committing
EOF
```

On startup, the CLI lists `Project context: CLAUDE.md` among its startup messages.

**Learn more:** [Configuration - Context Files](./configuration.md#context-files)

## File Locations

B4M CLI stores data in `~/.bike4mind/`:

```text
~/.bike4mind/
  config.json            # User configuration and tokens
  history.jsonl          # Input history
  sessions/              # Saved sessions
    <session-id>.json
  debug/                 # Debug logs (deleted after 30 days)
    <session-id>.txt
```

**Permissions:**

- `config.json`: mode `0600`.
- `debug/`: mode `0700`; each debug log: mode `0600`.

When an interactive session starts, the CLI deletes debug logs last modified more than 30 days ago.

## Quick Tips

### Keyboard Shortcuts

- `Esc` - stop the current reply (when you have pasted content, the first `Esc` clears the paste).
- `Ctrl+C` - clear the input; press it again within 2 seconds to exit.
- `Up` / `Down` - navigate input history, including earlier sessions.

### Tool Permissions

When a tool needs permission, the CLI shows a `Permission Required` prompt with the tool name and these options:

- **Allow once** - permit this call only.
- **Allow for this session** - permit the tool for the rest of the session. For a shell command, this option names the commands it allows, or is left out when there is nothing to remember.
- **Always allow (trust this tool)** - trust the tool from now on. Shown only for tools that can be trusted.
- **Deny** - block this call.

When the sandbox blocks a command, the prompt is titled `Sandbox Blocked` instead and offers **Retry once without sandbox**, **Allow this command unsandboxed for the session** and **Deny**.

### Saving Sessions

```text
/save my-project-work
```

Sessions are saved to `~/.bike4mind/sessions/`. Resume one with `/resume`.

### Debug Issues

If something isn't working:

1. **Check logs:**

   ```bash
   ls ~/.bike4mind/debug/
   tail -f ~/.bike4mind/debug/<session-id>.txt
   ```

2. **Run with verbose:**

   ```bash
   b4m --verbose
   ```

3. **Check authentication:** start `b4m` and run `/whoami`.

## Next Steps

- [Commands Reference](./commands.md) - every slash command.
- [Configuration](./configuration.md) - settings, backends and context files.
- [Features Guide](./features.md) - what the CLI can do.
- [Examples](./examples.md) - worked use cases.
- [Troubleshooting](./troubleshooting.md) - fixes for common problems.
