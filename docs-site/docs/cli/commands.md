---
title: Commands Reference
description: Every slash command in an interactive b4m session, plus how to push a local skill with b4m skills push.
sidebar_position: 3
last_reviewed: 2026-12-16
---

# Commands Reference

Slash commands start with `/`, are typed at the prompt of an interactive `b4m` session, and control the CLI instead of sending a message to the agent.

This page covers the CLI's built-in command registry plus the `/tavern` and `/hearth` feature commands. `/help` in a session prints a shorter summary of the main commands, plus your custom commands.

## How commands are parsed

- Built-in command names are lowercase. Input that starts with `/` followed by an uppercase letter (for example `/Users/me/file.ts`) is sent as a message, not run as a command.
- Arguments are split on single spaces. Do not chain commands on one line.
- A custom command with the same name as a built-in or feature command never runs; the built-in runs instead.
- `/login`, `/logout`, `/set-api`, `/reset-api`, `/add-dir`, `/remove-dir`, `/trust` and `/untrust` first turn off [local session messaging](./peer-messaging.md) if it is on. Run `/peers on` to enroll again.
- Typing `exit` or `quit` on its own line, without a slash, also quits the session.
- An unknown name prints `Unknown command: /<name>` and `Type /help for available commands`.

## Quick reference

**Authentication**

| Command | Description |
|---------|-------------|
| `/login` | Authenticate with your B4M account |
| `/logout` | Clear authentication and sign out |
| `/whoami` | Show current authenticated user |

**Session management**

| Command | Description |
|---------|-------------|
| `/save [name]` | Save current session |
| `/resume` (alias `/sessions`) | List and resume saved sessions |
| `/clear` (alias `/new`) | Start a new session |
| `/rewind` | Rewind conversation to a previous point |
| `/compact [instructions]` | Compact conversation into new session |
| `/context` | Show context window usage |
| `/usage` | Show credit usage and balance |
| `/model [id-or-name]` | Switch the active model (opens a picker, or matches an id or name argument) |
| `/peers <action>` | Discover and message local CLI sessions (opt-in); see [Local session messaging](./peer-messaging.md) |

**API configuration**

| Command | Description |
|---------|-------------|
| `/set-api <url>` | Connect to a self-hosted Bike4Mind instance |
| `/reset-api` | Clear the custom API URL |
| `/api-info` | Show current API configuration |

**Files and checkpoints**

| Command | Description |
|---------|-------------|
| `/add-dir <path>` | Add a directory for file access |
| `/remove-dir <path>` | Remove a directory from file access |
| `/dirs` | List all accessible directories |
| `/undo` | Undo the last file change |
| `/checkpoints` | List available file restore points |
| `/restore <number>` | Restore files to a specific checkpoint |
| `/diff [number]` | Show diff between current state and a checkpoint |

**Tool permissions**

| Command | Description |
|---------|-------------|
| `/trust <tool-name\|folder>` | Trust a tool, or `folder` to trust this project's repo config, agents, skills and MCP servers |
| `/untrust <tool-name\|folder>` | Remove a tool from the trusted list, or `folder` to revoke project trust |
| `/trusted` | Show folder-trust status and list all trusted tools |

**Sandbox**

| Command | Description |
|---------|-------------|
| `/sandbox` | Show sandbox status and configuration |
| `/sandbox:enable` | Enable OS-level sandbox for bash commands |
| `/sandbox:disable` | Disable sandbox mode |
| `/sandbox:mode <auto-allow\|permissions>` | Set sandbox mode |
| `/sandbox:network <on\|off>` | Toggle sandbox network egress (off is the fail-closed default) |
| `/sandbox:trust-domain <domain> [...]` | Add domain(s) to the network proxy allowlist |
| `/sandbox:domains` | Show network proxy allowed domains |
| `/sandbox:violations [count]` | Show recent sandbox violations |
| `/sandbox:violations:clear` | Clear all recorded sandbox violations |

**MCP and agents**

| Command | Description |
|---------|-------------|
| `/mcp` (alias `/mcp:list`) | Show MCP server status and connected tools |
| `/agents` (alias `/agents:list`) | List all available agents |
| `/agents:new <name>` | Create a new agent definition |
| `/agents:reload` | Reload agent definitions from disk |

**Custom commands**

| Command | Description |
|---------|-------------|
| `/commands` | List all custom commands |
| `/commands:new <name>` | Create a new custom command |
| `/commands:reload` | Reload custom commands from disk |

**Durable workflow** (cross-session continuity)

| Command | Description |
|---------|-------------|
| `/workflow [decisions\|blockers\|handoff\|review-gates]` | Show the workflow overview or one section (`gates` is accepted for `review-gates`) |
| `/decisions` | Show the decision log for the current session (same as `/workflow decisions`) |
| `/blockers` | Show tracked blockers for the current session (same as `/workflow blockers`) |
| `/review-gates` | Show review gates for the current session (same as `/workflow review-gates`) |
| `/handoff [generate\|--local]` | Show or generate the session handoff (`regen` is accepted for `generate`); `--local` writes an LLM-free snapshot that works when rate-limited or offline |

**General**

| Command | Description |
|---------|-------------|
| `/help` | Show the help message |
| `/config` | Open the interactive configuration editor |
| `/project-config` | Show merged project configuration |
| `/terminal-setup` | Configure Shift+Enter for multi-line input |
| `/exit` (alias `/quit`) | Exit the CLI |

**Feature commands** (only when the feature is turned on and you are signed in)

| Command | Description |
|---------|-------------|
| `/tavern` | Show recent Tavern agent activity stream |
| `/hearth` | Show recent live Hearth events received this session |

## Authentication commands

### /login

Starts sign-in. Run it inside a `b4m` session; there is no `b4m login` subcommand.

If you start `b4m` signed out and no local model is available, the CLI starts sign-in for you (first asking you to choose a backend if you have not chosen one) and prints `Welcome to B4M CLI! Sign in to use Bike4Mind cloud models.` If a local model is available, it starts a local session and prints `Signed out: chatting with local models only. Run /login to use Bike4Mind cloud models.`

Sign-in uses the OAuth device flow:

1. The CLI shows a `Device Authorization` box with a sign-in link and a code. When the link is on the server you configured (https, or http on localhost), it opens your browser for you and says `Opening browser automatically... If it doesn't open, visit this link:`.
2. Press `c` to copy the link (`Press c to copy the link`), or open the address shown after `Or open ... and enter this code:` and type the code. When an address the server sent is not one the CLI trusts, it does not open the browser and shows a message starting `Not opening browser`; when the verification address itself is untrusted, there is no copy key.
3. In the browser, check that the page shows the same code and click **Approve Device**.
4. The CLI prints `Successfully authenticated!` and `Logged in as <account> on <host>`.

While it waits, the box shows `Waiting for user authorization...` and `Expires in <n> minutes`; the hosted server issues codes valid for 600 seconds. Press Esc to cancel. You cannot run `/login` while a reply is running: the CLI prints `Finish or stop the current reply (Esc) before running /login.`

Tokens are saved in `~/.bike4mind/config.json`, which the CLI keeps at mode 0600. Switching with `--dev` or `--prod` keeps a saved sign-in for each backend, so you return to one without signing in again. Setting a URL with `--api-url`, `/set-api`, `--reset-api` or `/reset-api` clears the current sign-in.

### /logout

Clears the sign-in tokens saved in `~/.bike4mind/config.json` and prints `Successfully logged out`. It does not contact the server. In a signed-in session it adds `Restart b4m to chat with local models while signed out.`

### /whoami

Shows the signed-in user. It prints your user ID, a status of `Authenticated` or `Token expired`, and the token expiry time. When you are not signed in it prints `Not authenticated. Run /login to authenticate.` In a local, signed-out session it prints `This session is local and signed out. Run /login to sign in and use Bike4Mind cloud models.`

## Session management commands

### /save

```text
/save [name]
```

Saves the current session. The name is optional: without one it keeps the session's current name, and a name can contain spaces. It refuses to save a session with no messages (`Cannot save session with no messages`). On success it prints `Session saved as "<name>"`. For a session with at least 4 messages it also generates a handoff for the next session and prints its file path; if the model is unavailable it writes a local handoff instead.

### /resume

Opens a selector of your saved sessions (up to 20 most recent) to resume one. `/sessions` is an alias. With no saved sessions it prints `No saved sessions found.`

### /clear

Starts a new session with empty history and prints `New session started.` along with the new session name, model and token count. `/new` is an alias.

### /rewind

Opens a selector of your earlier messages. Choosing one rewinds the conversation to that point and puts the selected message back in the input so you can edit and resend it. It prints a warning instead when the conversation is empty, or when there is only one exchange (use `/clear` then). While a turn from another local session is running, it refuses with `Wait for the active peer turn to finish before rewinding the conversation.`

### /compact

```text
/compact [instructions]
```

Compacts the conversation into a new session. Optional instructions guide what the summary keeps. It needs at least 6 messages (`Not enough messages to compact (need at least 6)`). While a turn from another local session is running, it refuses with `Wait for the active peer turn to finish before compacting the conversation.` The previous session is kept, and the CLI prints both session names.

### /context

Shows context window usage: a usage bar with a percentage and token count, a system prompt breakdown, MCP tool counts, and the conversation size. At 80% or more it warns and suggests `/compact`.

### /usage

Shows credit usage and balance. It prints `Credits Balance`, `Daily Burn Rate`, `Days Remaining`, and `Usage by Model` for the last 30 days, plus a `Spawned Agents (this session)` breakdown when subagents ran. With a balance of 0 it warns that you have no credits left and skips the usage breakdown. Results are cached for 5 minutes.

You must be signed in. Without a valid sign-in it prints `Not authenticated. Run /login to authenticate.` In a local, signed-out session it prints `/usage shows Bike4Mind credits, so it needs you to be signed in. Run /login to sign in and use Bike4Mind cloud models.`

### /model

```text
/model [id-or-name]
```

With no argument it opens the model picker. With an argument it switches to the model whose id or name matches, lists the matches if more than one fits, and prints `Already using <name> (<id>).` if it is the current model. You cannot switch while a reply is running (`Agent is busy - wait for the current response to finish before switching models.`). See [Local Model Commands](./model-commands.md) for models on other servers.

## API configuration commands

### /set-api

```text
/set-api <url>
```

Points the CLI at a self-hosted Bike4Mind instance. The URL must be an http or https origin. The CLI saves it, clears your authentication and prints `API URL updated: <url>`, `Authentication cleared`, `Run /login to authenticate with <url>` and `Please restart the CLI for changes to take effect.` Without a URL it prints usage.

### /reset-api

Clears the custom API URL and your authentication. It prints `Custom API URL cleared` and `Authentication cleared`, then tells you to restart the CLI and run `/login`. If no default backend is configured, the next start prompts you to choose one.

### /api-info

Prints `API Configuration:` followed by the environment type and URL.

## Files and checkpoints

### /add-dir, /remove-dir and /dirs

`/add-dir <path>` gives the file tools access to a directory outside the working directory and saves it in your config, so it stays for later sessions. A leading `~` is expanded, and the path can contain spaces. The path must exist and be a directory. `/remove-dir <path>` removes it. `/dirs` lists the working directory and any additional directories. You can also pass `--add-dir <path>` at startup.

### /undo, /checkpoints, /restore and /diff

The CLI creates checkpoints automatically before file changes.

- `/undo` restores the files changed by the most recent checkpoint and lists them.
- `/checkpoints` lists checkpoints, most recent first, with age and file count.
- `/restore <number>` restores files to checkpoint `<number>` from that list.
- `/diff [number]` shows the diff between the current state and a checkpoint. The number defaults to 1, the most recent.

## Tool permission commands

### /trust

```text
/trust <tool-name>
/trust folder
```

`/trust <tool-name>` adds a tool to the trusted list so it stops asking permission. It then opens a selector for where to save the trust: this project only (`.bike4mind/local.json`), the whole team (`.bike4mind/config.json`, which you commit), or globally (`~/.bike4mind/config.json`). The project and team options require a trusted folder; in an untrusted folder they print `This folder is not trusted` and save nothing. The team option trusts the tool for the current session and adds it to `tools.enabled`, which the CLI does not read as trust at the next start; to keep a trust across sessions, save it to this project only or globally. A tool in the `prompt_always` category, or one your configuration denies, cannot be trusted.

`/trust folder` trusts the current project root so the CLI loads its repo config, agents, skills and MCP servers. Project skills load immediately; restart `b4m` to load repo agents and MCP servers.

### /untrust

```text
/untrust <tool-name>
/untrust folder
```

`/untrust <tool-name>` removes a tool from the session's trusted list, from `~/.bike4mind/config.json` and from the project's `.bike4mind/local.json`, then names the lists it changed, or says the tool was trusted in neither. An **Allow for this session** answer for the tool still lasts until the session ends, and the reply says so. `/untrust folder` revokes trust for the project. After `/untrust folder`, repo config stays inert; restart `b4m` to fully unload repo agents and MCP servers.

### /trusted

Shows folder-trust status for the project root, then lists every trusted tool (`(none)` when empty).

## MCP and agent commands

### /mcp

Opens a full-screen viewer of configured MCP servers and their connected tools. `/mcp:list` is an alias. To add or remove servers, see [MCP Integration](./mcp-integration.md).

### /agents

Lists agents grouped as built-in, global (`~/.claude/agents/` or `~/.bike4mind/agents/`) and project (`.claude/agents/` or `.bike4mind/agents/`), with a total. `/agents:list` is an alias. `/agents:new <name>` creates an agent file in `~/.claude/agents/` and tells you to run `/agents:reload`; `/agents:reload` re-reads agent definitions and prints the counts. See [Subagents](./subagents.md).

## Custom commands

### /commands

Lists your custom commands, grouped as global (`~/.bike4mind/commands/`) and project (`.bike4mind/commands/`), with a total. When you are signed in, the CLI also loads the skills you created in the Bike4Mind web app, unless you start it with `--no-remote-skills`. The total counts them, but the list does not show them. With no custom commands at all, it explains how to create one.

### /commands:new

```text
/commands:new <name>
```

Creates `<name>.md` in `~/.bike4mind/commands/` (global) and tells you to run `/commands:reload`. It fails if the file already exists. The generated template is:

```markdown
---
description: <name> command
argument-hint: [args]
---

# <name>

Replace this with your command template.

You can use:
- $ARGUMENTS for all arguments
- $1, $2, etc. for positional arguments
- @filename for file references
```

The CLI also loads commands from `~/.claude/commands/` and `~/.claude/skills/`, and in a project from `.claude/commands/` and `.claude/skills/`. Project folders load only after `/trust folder`. A project command replaces a global one with the same name, and a local file replaces a web app skill with the same name. A custom command cannot reuse the name of a built-in or feature command. You cannot run a custom command while a turn is running (`Wait for the current turn to finish before running a custom command.`).

### /commands:reload

Re-reads custom commands from disk and prints `Reloaded <n> custom command` (or `commands`). The count includes skills from the Bike4Mind web app.

## Other commands

### /project-config

Prints the project directory, the team config (`.bike4mind/config.json`) and local config (`.bike4mind/local.json`) fields, and the merged configuration: default model, number of trusted tools, denied tools and MCP servers. If the folder is not trusted it warns that team and local config are not applied and points to `/trust folder`. With no project config it prints `No project configuration found.`

### /config

Opens the interactive configuration editor. See [Configuration](./configuration.md).

### /terminal-setup

Configures Shift+Enter for multi-line input.

### /help

Prints a summary of the main commands (not every command on this page), the keyboard shortcuts and multi-line input options, and lists your custom commands.

### /exit

Exits the CLI. `/quit` is an alias. Pressing Ctrl+C twice also exits. When the session has at least 4 messages and no handoff yet, it first asks whether to generate one.

## Durable workflow commands

`/workflow` with no argument prints counts of decisions, open and total blockers, review gates, and whether a handoff exists. An unknown subcommand prints `Unknown /workflow subcommand: <name>` and the list of valid ones.

`/handoff` (or `/workflow handoff`) shows the session's handoff if it has one. Otherwise, or with `generate` or `regen`, it asks the model to write a new one; that needs at least 4 messages. `--local` writes a snapshot without calling the model. Each new handoff is saved with the session, and the CLI prints the path of the handoff file it writes.

## Feature commands

`/tavern` and `/hearth` exist only when you are signed in and the feature is turned on in `~/.bike4mind/config.json` (`features.tavern` or `features.hearth`). You can toggle **Tavern** in `/config`. While signed out, both stay off and the CLI says so at startup; typing either prints `Unknown command`.

- `/tavern` prints the last 20 Tavern agent activity entries received this session. With none it prints `Tavern Activity: No activity yet.`
- `/hearth` prints the last 20 Hearth events received live this session, with their channel and sender. With none it prints `Hearth: No live events received yet this session.` To read a channel's history, ask the agent to catch up on it.

## Sandbox commands

The sandbox provides OS-level isolation for bash commands. For what each command does and how the modes differ, see [Sandbox commands](./sandbox/commands.md).

## Pushing a local skill

`b4m skills push` runs from your shell, not inside a session. It creates or updates a Bike4Mind skill from a Claude Code skill folder, its `SKILL.md`, or any `.md` file.

```bash
b4m skills push ~/.claude/skills/my-skill
```

Sign in first with `/login` in a `b4m` session, or set `B4M_API_KEY`. The key needs the `skills:write` and `me:read` scopes.

| Option | Description |
|--------|-------------|
| `--update` | Overwrite your existing skill with the same name without asking |
| `--yes` | Push another author's Skill Market skill as your own without asking |
| `--publish` | Also list it on the Skill Market: a new listing, or a new version of its live listing |
| `--visibility <organization\|public\|unlisted>` | Who can see a new listing, with `--publish` (default `organization`) |
| `--org <id>` | Organization id for an organization listing; optional when you belong to exactly one |
| `--tags <a,b>` | Comma-separated listing tags, with `--publish` |
| `--api-key <key>` | API key to use instead of the stored login. It is visible in process listings; prefer `B4M_API_KEY`. The key takes precedence over the stored login in both forms |

What gets pushed:

- Only the Markdown instructions are uploaded. Supporting files next to `SKILL.md` are listed as `Not uploaded` and skipped.
- The frontmatter keys `name`, `description`, `argument-hint`, `allowed-tools`, `model`, `disable-model-invocation` and `autoinvoke` are read. `allowed-tools` is stored apart from the skill's Bike4Mind tools and does not limit them. Any other key, or an `allowed-tools` or `model` value the CLI cannot read, is reported as `Ignored (not supported in Bike4Mind skills)`.
- If the file has no description, the first non-empty body line (without leading `#` marks, up to 500 characters) is used.
- The skill name comes from the frontmatter `name`, else the folder or file name, lowercased.
- Removing `argument-hint` from the file clears the stored hint when you update.

If the name matches a built-in or feature CLI command, the push prints a note that the CLI will not list the skill; the web app still does.

If a skill with the same name already exists, an interactive push asks `Update it? [y/N]`. Without a terminal, the push stops with `already exists - re-run with --update to overwrite it` unless you pass `--update`. A skill you imported from the Skill Market cannot be overwritten; rename the local skill or delete the import first.

A file exported from another Skill Market author needs separate consent, because the copy becomes your own trusted skill. Import it from the market instead to keep attribution and updates. In a script, `--yes` acknowledges the warning.

If the server rejects the skill, its validation error is printed and nothing is created or updated.

## Next steps

- [Configuration](./configuration.md)
- [Features](./features.md)
- [Local session messaging](./peer-messaging.md)
- [Troubleshooting](./troubleshooting.md)
