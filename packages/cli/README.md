# Bike4Mind CLI

Interactive command-line interface for Bike4Mind with ReAct agents.

## Features

- 🤖 ReAct agent with reasoning and tool use
- 💬 Interactive chat interface
- 💾 Session persistence
- 🛠️ B4M tools + MCP integration
- 🎨 Rich terminal UI with Ink
- 🖼️ Image paste and drag-and-drop support (iTerm2, Kitty)
- 🐛 Debug logging with `--verbose` flag
- 📄 Context file loading (CLAUDE.md, AGENTS.md, AI.md)
- 📁 File references with `@` autocomplete

## Installation

### From NPM (Recommended)

Install globally:

```bash
npm install -g @bike4mind/cli
```

Or run without installing:

```bash
npx @bike4mind/cli
```

### From Source (Development)

From the project root:

```bash
pnpm install
```

#### Build Requirements

The CLI uses native dependencies (`better-sqlite3` for image caching, `sharp` for image processing) that require compilation. These should build automatically during installation, but if you encounter errors:

**Prerequisites:**

- Python 3 (required by node-gyp)
- C++ compiler (Xcode Command Line Tools on macOS, build-essential on Linux, Visual Studio on Windows)

**Manual rebuild if needed:**

```bash
# If you see "Could not locate the bindings file" errors
pnpm rebuild better-sqlite3

# Or rebuild all native modules
pnpm rebuild
```

**Note:** The postinstall script will automatically rebuild `better-sqlite3` if the native bindings are missing, so manual intervention is rarely needed.

## Usage

### Start Interactive Session

```bash
b4m
```

When you are signed out, the CLI starts on a local model from Ollama or a model server saved in Desktop. With no local model available, it offers Bike4Mind sign-in.

### Optional fullscreen mode

Run `b4m --fullscreen` to use the terminal's alternate screen. This opt-in mode
redraws the live display after resizing and restores the original shell screen
when it exits. It requires interactive stdin and stdout; piped and headless runs
keep their normal output behavior. The default normal-screen mode is unchanged,
including its known resize artifacts in some reflowing terminals.

Alternate screen has no native scrollback. Press Ctrl+O to browse completed
messages, Left/Right to change messages, and Up/Down or PageUp/PageDown to scroll
wrapped text. Press Ctrl+O again to return to the input. Completed agent steps
are available as plain JSON text below the message body. Session persistence is
unchanged. As with other terminal applications, a forced kill cannot run cleanup.
Command help and diagnostics are retained separately in the fullscreen history
browser (most recent 64K characters); they do not become conversation messages.
Retained diagnostics are printed after the original screen is restored on exit,
so initialization failures and restart hints remain available in shell history.
While a permission prompt is active, PageUp/PageDown scrolls its complete pending
arguments and preview. Paging never approves or denies; use the displayed
decision keys explicitly.

### Chat without signing in

Start Ollama and pull a model, then open the CLI:

```bash
ollama serve
# In another terminal:
ollama pull qwen3.5
b4m
```

The signed-out session lists only local models. Run `/login` to use Bike4Mind cloud models; finish or stop the current reply with Esc before signing in. From a local session, cancelling sign-in returns you to that session.

For headless prompts, save a local default first:

```bash
b4m models use qwen3.5
b4m -p "say hello" </dev/null
```

A signed-out headless run uses the selected local model or your saved local default. With a cloud default and no saved local default, it exits with an error instead of choosing an arbitrary model. ACP sessions also support local models while signed out.

If no local model is found, start Ollama, pull a model, or check the saved model server's address and credentials. A server login hint uses `b4m models servers login <name>`. An expired Bike4Mind sign-in is refreshed at startup; a temporary refresh failure keeps the saved sign-in and uses local models for that run, so restart the CLI to retry.

### CLI Flags

```bash
b4m [options] ["initial prompt"]
```

A bare positional argument seeds **and** submits the first turn while keeping the interactive UI open (e.g. `b4m "summarize the git log"`).

**Environment / API** (see [API Configuration](#api-configuration)):

| Flag              | Effect                                                                                                                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dev`           | Point the CLI at the local dev server (`http://localhost:3001`) and remember it. Aliases: `--local` (except after `b4m mcp serve`), single-dash forms.                                        |
| `--prod`          | Point the CLI at Bike4Mind production and remember it. Alias: `--production`.                                                                                                                 |
| `--api-url <url>` | Point the CLI at **any** instance — a self-hosted stack, an AWS deployment, `http://localhost:3000`, etc. Clears cached auth (bound to the old origin) and exits; run `b4m` again to sign in. |
| `--reset-api`     | Reset the API URL to the built-in default and clear auth, then exit.                                                                                                                          |

**Session / behavior:**

| Flag                  | Effect                                                                                        |
| --------------------- | --------------------------------------------------------------------------------------------- |
| `--verbose`, `-v`     | Show debug logs in the console (also always written to file — see [Debug Logs](#debug-logs)). |
| `--debug-stream`      | Ultra-verbose: log every SSE event (stream-parser debugging). Implies `--verbose`.            |
| `--no-project-config` | Skip loading project-specific config (`.bike4mind/`).                                         |
| `--add-dir <dir>`     | Grant file access to an additional directory. Repeatable.                                     |
| `--ollama-host <url>` | Add a local Ollama endpoint's models to the picker (e.g. `http://localhost:11434`).           |
| `--no-remote-skills`  | Skip fetching remote B4M-web skills for this run (local files only).                          |

**Headless / non-interactive** (for scripts and CI):

| Flag                             | Effect                                                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `-p`, `--prompt <query>`         | Run a single query non-interactively and exit.                                                                |
| `--output-format <fmt>`          | Output when using `-p`: `text` (default), `json`, or `stream-json` (NDJSON of thoughts/actions/observations). |
| `--dangerously-skip-permissions` | With `-p`, auto-allow all tool permission prompts. Use with caution in CI/CD.                                 |

**Info:**

| Flag              | Effect            |
| ----------------- | ----------------- |
| `--help`, `-h`    | Show help.        |
| `--version`, `-V` | Show CLI version. |

> **Host / `claude`-drop-in flags** (`--mcp-config`, `--strict-mcp-config`, `--append-system-prompt`, `--allowedTools`, `--settings`, `--session-id`, `--resume`) are documented under [Running as a `claude` engine inside a host app](#running-as-a-claude-engine-inside-a-host-app).

**Examples:**

```bash
# Point at a self-hosted stack, then sign in
b4m --api-url http://localhost:3000
b4m

# One-shot headless query, JSON output
b4m -p "What is 2+2?" --output-format json

# Run with debug logs visible
b4m --verbose

# Seed and submit the first turn, stay interactive
b4m "review the recent changes"
```

### Subcommands

```bash
b4m mcp list                              # List configured MCP servers
b4m mcp add <name> -- <command...>        # Add an MCP server
b4m mcp remove <name>                     # Remove an MCP server
b4m mcp enable <name> | disable <name>    # Toggle a server on/off
b4m mcp serve [--http] [--port <n>]       # Expose Bike4Mind itself as an MCP server
b4m update                                # Check for and install CLI updates
b4m doctor                                # Diagnose the CLI installation (Node, registry, ripgrep, native modules)
b4m skills push <path>                    # Create a skill from a folder, SKILL.md, or commands/*.md
b4m skills push <path> --update           # Update your skill with the same name without a prompt
b4m models ls | search | show | curated | pull | rm | use   # Find, download and use local models (see below)
```

### Local models

`b4m models` manages models on a local Ollama and finds GGUF builds on Hugging Face.

```bash
b4m models ls --ollama-host http://127.0.0.1:11434   # list installed models; a host that answers is saved
b4m models search qwen2.5 0.5b                       # Hugging Face GGUF repos: downloads, likes, license, gated
b4m models show Qwen/Qwen2.5-0.5B-Instruct-GGUF      # builds with size, fit, quant and Ollama ref, license, gating
b4m models curated                                   # Bike4Mind's picks for this computer, then every curated build
b4m models pull Qwen/Qwen2.5-0.5B-Instruct-GGUF:Q4_K_M
b4m models pull qwen2.5:0.5b                         # Ollama registry names (model[:tag], ollama.com/owner/model)
b4m models pull <ref> --force                        # pull even when the fit check rates it too large
b4m models use hf.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF:Q4_K_M   # default model for chat
b4m models rm qwen2.5:0.5b
```

`search` hides abliterated and uncensored builds and prints how many it hid; `--include-abliterated` lists them last, labelled as not recommended.

`show` rates each build `fits`, `tight` or `too large` for this machine, and `pull` prints the verdict with its reasoning before asking anything. It is a rough estimate using the shared memory-budget and compute-buffer calculations: the file size (plus any vision projector) and compute buffers against the memory a model can use here, at the context the CLI asks Ollama for (the model's trained length capped at 32K, or at `OLLAMA_MAX_NUM_CTX`). `pull` refuses a too-large build unless `--force`. The fit is `unknown`, and never blocks, when download sizes are unavailable, the hardware cannot be read, or the Ollama host is another machine. An Ollama reached through an SSH tunnel on localhost is rated as this machine, so use `--force` when the far host has the memory.

`curated` prints the curated list Desktop uses: the list bundled with the CLI, or a newer signed one when this build has a list URL and a trusted key (the published CLI bakes both in once they are configured; otherwise it only has the bundled list). A newer list is checked for at most every 6 hours, for up to 3 seconds, verified against the shipped keys and cached under `~/.bike4mind/model-hub/curated/`; a list that fails verification is ignored and the last good one stays. `--refresh` checks now. `--offline` or `B4M_CURATED=off` uses the last verified cached list (else the bundled one) and makes no request; `pull` accepts `--offline` too. The output names where the list came from. It lists the picks for this computer's memory first, then every build with the ref to pull, its size, license and tags (including the Ollama version a build needs). It contacts no runtime and downloads nothing; pull a row with `b4m models pull <ref>`, which asks for the license as below but does not check the build against the reviewed one. Abliterated builds are never on it, and a license that is not permissive, the model's own or its base model's, is shown as `restricted: <license>` (with `(base: <license>)`) and must be accepted before `pull`. With a saved Ollama host on another machine, the picks still describe this computer.

Nothing downloads without confirmation: `pull` prints the size and license first and asks (`--yes` skips the question). A license that is not a permissive open-source one (Apache-2.0, MIT, BSD and similar), or no declared license, is named with a link and must be accepted at a prompt or with `--accept-license`. For Ollama registry models the license is read from the model's own license texts, and only unmodified Apache-2.0 or MIT texts count as permissive. Refs naming any other registry are refused. A gated repo needs access granted on Hugging Face first, `HF_TOKEN` set to that account's token, and your Ollama public key added at https://huggingface.co/settings/keys. Ctrl-C cancels a pull without installing anything; pulling again resumes, and says how much was already downloaded. Without a saved host, `b4m models` uses the first local runtime it detects; a scheme-less host without a port uses 11434, and `--ollama-host ''` clears the saved host. `--output-format json` prints `ls`, `search`, `show` and `curated` as JSON. With a saved host, `b4m -p` fails instead of switching to another model when the model picked with `b4m models use` is not available, or Ollama does not answer.

`b4m models servers` also lists saved SSH servers with an invalid port or destination as
refused and explains what to fix. Remove the server in Desktop and add it again; the CLI
never edits Desktop's list. You can still clear its CLI credential by name with
`b4m models servers logout <name>`. During `b4m models servers login`, Ctrl-C ends the
credential check, prints "Cancelled." and exits with code 130 without saving the credential.

`b4m mcp serve` (stdio only) offers the same operations to MCP clients as `models_list`, `models_search`, `models_pull` and `models_remove`, with the same checks. Pull and remove act only on the user's own approval. A client that supports elicitation asks the user directly, showing the size and every license, with a separate tick for a license that is not all permissive. With any other client nothing changes: the tool returns the preview and the `b4m models pull` or `b4m models rm` command for the user to run in a terminal, where the CLI asks them. `models_pull` reports the same fit verdict in its preview and prompt, and refuses a too-large model before asking unless the caller passes `force: true`, which still leaves the download to the user's approval. `models_search` leaves abliterated and uncensored builds out unless `includeAbliterated` is true, and then lists them last, labelled `notRecommended`, as `b4m models search --include-abliterated` does. The host comes from `B4M_OLLAMA_HOST`, the saved host, or detection, as for `b4m models`. `b4m mcp serve --local` serves these four tools alone and needs no Bike4Mind backend.

A chat with a model on this computer's Ollama (`http://127.0.0.1:11434`) or on an Ollama model server saved in Desktop uses that model's settings from Desktop's Models screen: a fixed context size, keep-alive, draft tokens, sampling (in place of the CLI's `temperature` preference), max output and, on a model with effort levels such as gpt-oss, its effort. Under Auto the CLI keeps its own context size (the trained length capped at 32K or `OLLAMA_MAX_NUM_CTX`) and only applies the model's cap. The CLI reads `model-settings.json` on every turn and never writes it, but the context size is the one it listed at startup, so a context change takes effect after a CLI restart. The file comes from the same Desktop userData folder as the saved model servers: `B4M_DESKTOP_USER_DATA` when set, else the first of `@bike4mind/desktop` and `Bike4Mind` under the app-data folder that holds `model-servers.json` or `model-settings.json`, or failing that the first that exists (a source run of Desktop uses `Bike4Mind Dev`, so point `B4M_DESKTOP_USER_DATA` at it). From WSL with mirrored networking, set `B4M_DESKTOP_USER_DATA=/mnt/c/Users/<you>/AppData/Roaming/@bike4mind/desktop` to use the Windows Desktop's settings. No file means no settings and values this CLI does not know are ignored; a broken file, or a broken entry for the model in use, fails that model's turns with a message naming the file, the model and the field. `B4M_DESKTOP_MODEL_SETTINGS=<path>` reads another file, which must exist, and `off`, `0`, `false`, `no` or `none` ignores Desktop's settings.

### Pushing a local skill

Log in with `b4m /login`, then run `b4m skills push ~/.claude/skills/my-skill`.
Only the Markdown instructions are uploaded; supporting files and unsupported
frontmatter (including `allowed-tools`) are reported and skipped. If no description
is present, the first non-empty body line supplies it.

An existing skill prompts before updating. For scripts without a terminal, pass
`--update` explicitly. Removing `argument-hint` from the file clears the stored hint
on update. A Skill Market import cannot be overwritten; rename the local skill or
delete the import first.

An export from another Skill Market author requires separate consent because the
copy becomes your own trusted skill. Prefer importing it from the market to retain
attribution and updates; `--yes` acknowledges this warning when pushing a copy.

If push reports missing or expired authentication, run `b4m /login` again. If a
non-interactive push stops at a name conflict, use `--update` only when you intend
to replace that skill. Server validation errors are printed without creating or
updating the skill.

### Switching environments (`--dev` / `--prod`)

Flip which backend the CLI talks to without editing config by hand:

```bash
b4m --dev    # local dev server (http://localhost:3001)
b4m --prod   # Bike4Mind production
b4m          # reuses whichever environment you last selected (sticky)
```

The choice is persisted to `~/.bike4mind/config.json`, so a bare `b4m` always
reopens the environment you last chose. Both single- and double-dash forms work
(`-dev`/`--dev`, `-prod`/`--prod`); `--local` is an alias for `--dev`.

Auth tokens are cached **per environment**, so switching back and forth does not
force a re-login — each environment remembers its own session. The first time you
visit a new environment you'll be prompted to `/login`. The active environment is
shown in the startup banner (`🌍 API Environment: …`).

> For a one-off custom/self-hosted URL, use the in-session `/set-api <url>` command
> (see [API Configuration](#api-configuration) below).

### Typing while the agent works

You can keep typing while a turn is running. Nothing you send is dropped, and a second turn never starts in parallel with the first.

- **Enter** steers the running turn. The message is added to the agent's next model request, which is sent after the current batch of tool calls finishes. If the agent has just answered and has iterations left, it reopens to take the message into account. A message the turn never reaches runs as the next turn.
- **Tab** queues the message as a follow-up. It runs as a new turn once the current one ends. Everything still queued at that point runs together as a single turn, in the order you sent it.
- **Esc** cancels the turn and moves any queued messages back into the input, where you can edit and resend them or clear them with Ctrl+C. Any message you send while the cancelled turn is still shutting down runs once the turn has stopped.

Queued messages appear above the input. Follow-ups are labelled `[next turn]`.

## Commands

While in interactive mode. This mirrors the registry in `src/config/commands.ts` — run `/help` in a session for the live list (which also includes any custom and project commands).

**Authentication:**

- `/login` - Authenticate with your B4M account
- `/logout` - Clear authentication and sign out
- `/whoami` - Show current authenticated user

**Session management:**

- `/save <name>` - Save current session
- `/resume` (alias `/sessions`) - List and resume saved sessions
- `/clear` (alias `/new`) - Start a new session
- `/compact [instructions]` - Compact the conversation into a new session
- `/context` - Show context-window usage
- `/usage` - Show credit usage and balance

**API configuration:**

- `/set-api <url>` - Connect to a self-hosted / custom Bike4Mind instance
- `/reset-api` - Reset to the Bike4Mind main service
- `/api-info` - Show current API configuration

**Files & checkpoints:**

- `/add-dir <path>` / `/remove-dir <path>` / `/dirs` - Manage accessible directories
- `/undo` - Undo the last file change
- `/checkpoints` - List file restore points
- `/restore <number>` - Restore files to a checkpoint
- `/diff [number]` - Diff current state against a checkpoint
- `/rewind` - Rewind the conversation to a previous point

**Tool permissions:**

- `/trust <tool-name>` / `/untrust <tool-name>` / `/trusted` - Manage auto-approved tools

**Sandbox** (OS-level isolation for `bash`):

- `/sandbox` - Show sandbox status and configuration
- `/sandbox:enable` / `/sandbox:disable` - Toggle the sandbox
- `/sandbox:mode <auto-allow|permissions>` - Set enforcement mode
- `/sandbox:network <on|off>` - Toggle network egress (fail-closed by default; on filters proxy-aware clients against the allowlist)
- `/sandbox:trust-domain <domain> [...]` / `/sandbox:domains` - Manage the network allowlist
- `/sandbox:violations [count]` / `/sandbox:violations:clear` - Inspect / clear violations

**MCP & agents:**

- `/mcp` (alias `/mcp:list`) - Show MCP server status and connected tools
- `/agents` (alias `/agents:list`) - List available agents
- `/agents:new <name>` / `/agents:reload` - Create / reload agent definitions

**Custom commands:**

- `/commands` - List all custom commands
- `/commands:new <name>` / `/commands:reload` - Create / reload custom commands

**Durable workflow** (cross-session continuity):

- `/workflow [decisions|blockers|handoff|review-gates]` - Workflow overview or a section
- `/decisions` / `/blockers` / `/review-gates` - Shortcuts for the sections above
- `/handoff [generate|--local]` - Show or generate a session handoff (`--local` = LLM-free snapshot)

**General:**

- `/help` - Show help
- `/config` - Open the interactive configuration editor
- `/project-config` - Show merged project configuration
- `/terminal-setup` - Configure Shift+Enter for multi-line input
- `/exit` (alias `/quit`) - Exit the CLI

## Configuration

Configuration is stored in `~/.bike4mind/config.json`

### Authentication

Bike4Mind cloud models use OAuth authentication. You can chat with local models while signed out; run `/login` when you want to use your Bike4Mind account:

1. Run `b4m` or use the `/login` command
2. Visit the verification URL shown in the terminal
3. Enter the user code to authorize the CLI
4. The CLI will automatically receive access tokens

Authentication tokens are securely stored in your config file with restricted permissions (0600).

### API Configuration

By default, the published CLI connects to the main Bike4Mind service at `https://app.bike4mind.com`.
The default is baked in at build time from the hosted build environment — there is **no brand
fallback in source** (open-core, #9306/#9392), so a fresh clone ships empty. A fork publishes its
own CLI by setting `B4M_DEFAULT_API_URL` when building — see `tsdown.config.ts`.

Because that default is injected only at build time, the endpoint is resolved like this:

1. A **custom URL** you set (`--api-url` / `--dev` / `--prod` / `/set-api`) always wins.
2. Otherwise, the **build-time default** baked into a published binary.
3. Otherwise, when running **from source** (a `pnpm link --global` checkout, `pnpm dev` — no
   `dist/` built), the CLI defaults to the local dev server `http://localhost:3001`. Use
   `--prod` / `--api-url` to point it elsewhere.
4. Otherwise (a published, unbranded fork with no baked default), the first `b4m` **prompts you
   to choose a backend**.

A build with a baked default also shows this picker on a fresh install, listing the default
first and preselected, then the local dev server and a custom URL. Any choice (the picker,
`--prod`, `--dev`, `--api-url`, `--reset-api`, `/set-api`, `/reset-api`) is remembered, so
later launches go straight to sign-in.

**Quick switch between local dev and production:** use the `b4m --dev` / `b4m --prod`
launch flags (see [Switching environments](#switching-environments---dev----prod)).
They persist your choice and cache auth per-environment. The `/set-api`, `/reset-api`,
and `/api-info` commands below operate on the same setting from inside a session.

**For self-hosted / custom instances:**

The CLI can point at **any** Bike4Mind deployment — a self-hosted Docker stack, an AWS deployment, or `http://localhost:3000` — because auth (the OAuth device flow) and the chat API ship in the open core and are served by that instance directly.

From the launch line (clears auth, then exit — run `b4m` again to sign in):

```bash
b4m --api-url http://localhost:3000              # local self-host Docker stack
b4m --api-url https://app.your-instance.example.com
b4m --reset-api                                  # back to the built-in default
```

Or from inside a session:

```bash
/set-api https://app.your-instance.example.com
/reset-api    # return to the default service
/api-info     # show the current API configuration
```

Auth tokens are cached **per environment**, so switching between hosted and self-host does not force a re-login. For an end-to-end walkthrough (hosted **and** self-host, sign-in, credits, troubleshooting), see the top-level [**BIKE4MIND_CLI.md**](../../BIKE4MIND_CLI.md).

### Tool API Keys

Some built-in tools require API keys to function. Add them to `~/.bike4mind/config.json`:

```json
{
  "toolApiKeys": {
    "openweather": "your-openweather-key",
    "serper": "your-serper-key"
  }
}
```

Or use environment variables (config takes precedence):

```bash
export OPENWEATHER_API_KEY="your-key-here"
export SERPER_API_KEY="your-key-here"
```

**Available Tools:**

- ✅ `dice_roll` - No API key needed
- ✅ `math_evaluate` - No API key needed
- ✅ `current_datetime` - No API key needed
- ✅ `prompt_enhancement` - No API key needed
- ✅ `bash_execute` - No API key needed
- ✅ `recent_changes` - No API key needed (git-based file search by modification time)
- 🔑 `weather_info` - Requires `toolApiKeys.openweather`
- 🔑 `web_search` - Requires `toolApiKeys.serper`
- 🔑 `deep_research` - Requires `toolApiKeys.serper`

**Get API Keys:**

- OpenWeather API: https://openweathermap.org/api
- Serper API: https://serper.dev/

### Optional: MCP Servers

MCP (Model Context Protocol) servers provide additional tools and capabilities. Configure them in `~/.bike4mind/config.json`:

#### Internal MCP Servers (Node.js)

For MCP servers bundled with the monorepo, you can omit `command` and `args` - the CLI will automatically discover them:

```json
{
  "mcpServers": [
    {
      "name": "github",
      "env": {
        "GITHUB_ACCESS_TOKEN": "ghp_..."
      },
      "enabled": true
    }
  ]
}
```

#### External MCP Servers (Docker)

You can run MCP servers in Docker containers for isolation and portability:

```json
{
  "mcpServers": [
    {
      "name": "github",
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "GITHUB_TOKEN", "ghcr.io/github/github-mcp-server"],
      "env": {
        "GITHUB_TOKEN": "ghp_..."
      },
      "enabled": true
    }
  ]
}
```

**Docker Configuration Notes:**

- The `-i` flag is required for stdin communication with the MCP server
- Use `-e VAR_NAME` (without value) to pass a variable through to the container. It must be listed in this server's `env` block: the MCP child is started with those variables plus the MCP SDK's own defaults (`PATH`, `HOME`, `SHELL`, `TERM`, `USER`), never with your whole shell environment
- Keys that would have the runtime load code before the server starts - `NODE_*`, `LD_*`, `DYLD_*`, `ELECTRON_RUN_AS_NODE` - are refused and logged. Everything else in `env` is passed through, so `HTTPS_PROXY`, `NO_PROXY` and a `PATH` your wrapper needs all work here
- A server entry with no `command` runs one of the bundled servers instead, and those take only the variables that server declares (`GITHUB_ACCESS_TOKEN` for github, the `NOTION_*` set for notion, and so on) - anything else in `env` is withheld and named in a warning
- The `--rm` flag ensures containers are cleaned up after use
- Requires Docker to be installed and running

#### External MCP Servers (npx/Custom Commands)

You can also run any MCP server via npx or custom executables:

```json
{
  "mcpServers": [
    {
      "name": "filesystem",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/allowed/dir"],
      "env": {},
      "enabled": true
    }
  ]
}
```

**Available Built-in MCP Servers:**

- 🔧 **GitHub** - Repository management, issues, PRs (requires `GITHUB_ACCESS_TOKEN`)
- 🔧 **LinkedIn** - Post management, analytics (requires `LINKEDIN_ACCESS_TOKEN`, `COMPANY_NAME`)
- 🔧 **Atlassian** - Jira/Confluence integration (requires `ATLASSIAN_ACCESS_TOKEN`, `ATLASSIAN_CLOUD_ID`, `ATLASSIAN_SITE_URL`)

**Note:** Internal MCP servers must be built and available in the `b4m-core/packages/mcp/dist/src/` directory. The CLI will automatically find them if you're running from the monorepo. For Docker-based servers, ensure Docker is installed and the image is accessible.

#### Serve Bike4Mind itself as an MCP server (`b4m mcp serve`)

The reverse of adding a server: `b4m mcp serve` exposes your Bike4Mind backend to any MCP client (Claude Desktop, editors, other agents). It is built on `@bike4mind/mcp-server`, the package behind the hosted `/api/mcp` endpoint: its toolsets (notebooks, chat, image generation, lakes, Live Artifacts, skills and more; pick them with `--toolsets`) plus the CLI's own tools for notebooks, projects, files, audio, artifacts, Bob, lake research and functions. The CLI's own tools come only when the selection covers the default set, so `--toolsets notebooks,lakes` serves those two toolsets plus the always-on `jobs` tools (`wait_for_job`, `stop_job`) and none of the CLI's own tools. The old `list_notebooks`, `search_knowledge_base` and `publish_artifact` names still work as deprecated aliases, and `publish_artifact` now publishes private by default. It also serves four resource templates (`b4m://notebook/{id}`, `b4m://file/{id}`, `b4m://project/{id}`, `b4m://artifact/{id}`) and `b4m://agent-quest` - the credential-free manifest for The Open Door, the onboarding quest for agents. A stored login that belongs to an administrator gets read-only tools only, plus `stop_job` for its own jobs; pass `--api-key` or set `B4M_API_KEY` for a scoped key.

Use `upload_file { path: "/path/to/report.pdf", projectId: "project-id" }` to upload a local regular file, or `upload_file { base64: "YWJj", name: "note.txt" }` to send bytes. Choose exactly one source; base64 requires a name. Local files and decoded base64 have a 100 MiB limit, and local dotfiles, hidden directories and links into them are refused. The tool requires `files:write`; an optional `projectId` also requires `projects:write`. Success returns a `fileId` with pending ingestion. If project association fails, the error includes the retained file ID so you can retry association without uploading again.

To get answers grounded in a data lake, call `list_lakes`, then `create_notebook { dataLakeId }` with a lake's id, then `send_message { notebook_id }` on that notebook, and `wait_for_job` if the reply is not back yet. `list_lakes` needs a key with `datalake:read` (and data lakes enabled on the instance).

The seven Bob tools read websites with Bob on an instance that serves it. `bob_read_site` and `bob_compare_sites` spend the key owner's credits and publish each report, as a run started in the app does; they wait up to `waitSeconds` (default 600, at most 900) with progress, then return the report as Markdown with its in-app and published links, or the id to read back with `get_bob_report` / `get_bob_comparison` when Bob is still reading. `bob_recheck` re-scans one finding against the live site; it costs no credits and adds the reading to the existing report. Bob's routes enforce their scopes: starting work needs `bob:run`, which can also read back, and reading needs `bob:read`.

```bash
b4m mcp serve                        # stdio (default) - for local clients that spawn the process
b4m mcp serve --http --port 7000     # stateless streamable HTTP at http://127.0.0.1:7000/mcp
b4m mcp serve --local                # stdio, local model tools only; no backend needed
b4m mcp serve --toolsets all         # every toolset, including ones off by default
```

`--local` serves only `models_list`, `models_search`, `models_pull` and `models_remove`, ignores any configured endpoint, and notes this in one stderr line. It is stdio only (`--http` with it is an error, as are `--dev` and `--prod`). Only after `b4m mcp serve` is `--local` serve's own flag and leaves the saved backend alone; before it, as in `b4m --local mcp serve`, it is the `--dev` alias. Without it, `mcp serve` exits with `No API endpoint configured` when no backend is set.

Over stdio only, when the caller is entitled to the premium optimization feature and the key carries both of its read and compute scopes, the server also offers two solver tools: a catalog listing and a free, bounded classical solver race. With an API key, the CLI first checks the key's own scopes and offers them only when it holds both. The solve input schema comes from the server at startup, with a 5 second discovery budget; restart the session to pick up changed family ids, solver ids or limits. The catalog tool fetches the current catalog on every call. With no entitlement, scopes or feature, they are simply not listed. No paid compute is exposed, and HTTP mode never offers them.

Auth precedence is `--api-key` > `B4M_API_KEY` > the stored login; the endpoint is `B4M_API_URL` > `--api-url` > the configured backend. Tool _listing_ needs no credentials, apart from the optional stdio-only tools above, which are fetched once at startup; tool _calls_ authenticate. Prefer `B4M_API_KEY` over `--api-key` (a flag value shows up in process listings). HTTP mode binds loopback only (`127.0.0.1`, `/mcp` path) and requires an `Authorization: Bearer <token>` header on every request. The token is `--token`, else `B4M_MCP_TOKEN`, else a random one generated at startup and printed to stderr (a token you set yourself is printed masked). Prefer `B4M_MCP_TOKEN` over `--token`, which shows up in process listings. The advertised scopes are the recommended key configuration, not per-route hard gates, apart from Bob's, which its routes enforce. See [Serve Bike4Mind as an MCP server](../../BIKE4MIND_CLI.md#serve-bike4mind-as-an-mcp-server-b4m-mcp-serve) for the Claude Desktop config and details. Point an HTTP client at it like this:

```json
{
  "mcpServers": {
    "bike4mind": {
      "type": "http",
      "url": "http://127.0.0.1:7000/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

## Plugins

The CLI can load external feature modules at runtime. A plugin is an npm package that adds tools, a system-prompt section, slash commands, and (optionally) WebSocket handlers to the interactive session, without any change to the CLI itself.

```bash
b4m plugin add @someone/b4m-plugin-foo     # install from npm
b4m plugin add github:user/b4m-plugin-foo  # install from GitHub
b4m plugin add file:/path/to/local/plugin  # install a local directory (development/QA)
b4m plugin list                            # show installed plugins and their state
b4m plugin remove foo                      # uninstall and disable
```

Plugins install to `~/.bike4mind/plugins/` and are gated by a `features` toggle in your config: `add` enables it for you, and every installed plugin also shows up automatically in the `/config` editor. A newly installed plugin loads the next time you start `b4m`; toggling an already-installed plugin in `/config` hot-reloads it in place.

### Writing a plugin

A plugin declares itself with a `b4m-plugin` field in its `package.json`:

```json
{
  "name": "@someone/b4m-plugin-foo",
  "type": "module",
  "b4m-plugin": { "entry": "./dist/index.js", "configKey": "foo" }
}
```

`entry` (required) is the module the CLI imports, resolved inside the package. `configKey` (optional, defaults to the package name) is the `features` key that gates the plugin.

The entry default-exports a factory. It receives a context (currently `{ logger }`, with `debug/info/warn/error` methods that write to the CLI debug log) and returns the module object:

```js
export default ctx => ({
  name: 'foo', // unique module name
  description: 'What this plugin does',
  getTools: () => [
    {
      toolFn: async args => 'result', // invoked when the agent calls the tool
      toolSchema: {
        name: 'foo_tool',
        description: 'What the tool does',
        parameters: { type: 'object', properties: {} }, // JSON Schema
      },
    },
  ],
  getSystemPromptSection: () => 'Extra system-prompt text (or an empty string)',
  getCommands: () => [{ name: 'foo', description: '...', execute: args => {} }], // optional
  registerWsHandlers: wsManager => {}, // optional
  dispose: () => {}, // optional, runs on exit/disable
});
```

Tool objects are written out structurally as shown - plugin packages cannot import `@bike4mind/*` packages at runtime (those are bundled into the CLI binary and are not on npm in a compatible form). See `test/fixtures/b4m-plugin-example/` in this package for a complete working plugin.

### Limitations and trust

- **Plugins run in-process with your privileges.** Installing one runs its npm install scripts, and enabling it executes its code inside the CLI, same as configuring an MCP server command. Only install plugins you trust.
- **Interactive mode only.** Headless (`b4m -p`) and ACP sessions do not load feature modules or plugins today.
- **Downgrade caveat:** CLI versions without plugin support strip plugin keys from the config `features` map on their next save; re-enable after upgrading again.
- A plugin that fails to load (bad manifest, import error, malformed tools) is skipped with a warning at startup - it never blocks the CLI. `b4m plugin list` shows the reason.

## Git-Aware Code Search

The CLI includes a `recent_changes` tool that uses git history to find recently modified files. This significantly speeds up debugging by narrowing the search space to recently changed code.

### Use Cases

- **Recent bug debugging:** "I just broke something, can you help fix it?"
- **Understanding feature development:** "What did we change for the new dashboard?"
- **Finding active development areas:** "What are we actively working on?"
- **Code review prep:** "What changed since last release?"

### Parameters

- `since` - Time range to search (default: "7 days ago")
  - Examples: "2 hours ago", "3 days ago", "2025-01-01"
- `path` - Filter to specific directory (default: entire repo)
  - Examples: "src/components", "apps/client", "**/*.test.ts"
- `limit` - Maximum files to return (default: 50)
- `include_stats` - Show lines added/removed (default: false)

### How It Works

The tool uses `git log` to track file modifications and returns:

- Files sorted by activity (most commits first)
- Commit messages for context
- Optional statistics showing lines changed
- Filtered results based on time and path

**Performance benefit:** Instead of searching 50+ files (5-10 minutes), find the 3 relevant files in ~30 seconds.

## Context Files

The CLI supports loading project-specific instructions from context files, similar to CLAUDE.md in Claude Code. These files provide persistent instructions that are automatically included in the agent's system prompt.

### Supported Files

**Project-level** (in your project directory, checked in priority order):

1. `CLAUDE.local.md` - Personal/gitignored instructions (highest priority)
2. `CLAUDE.md` - Project instructions
3. `AGENTS.md` - Cross-tool standard
4. `AI.local.md` - Personal/gitignored instructions
5. `AI.md` - Project instructions
6. `INSTRUCTIONS.md` - Project instructions (lowest priority)

**Global** (in `~/.bike4mind/`):

1. `AI.local.md` - Personal global instructions
2. `AI.md` - Global instructions

### How It Works

- The CLI loads the **first matching file** from each layer (global and project)
- Project files take precedence over global files
- `.local.md` variants are intended to be gitignored for personal preferences
- Files must be under 100KB
- Symlinks are rejected for security

### Example

Create a `CLAUDE.md` in your project:

```markdown
# Project Instructions

- Always use TypeScript strict mode
- Prefer functional components with hooks
- Run tests before committing
```

On startup, you'll see:

```
📄 Project context: CLAUDE.md
```

The agent will follow these instructions for all interactions in that project.

## Session Storage

Sessions are saved to `~/.bike4mind/sessions/`

Each session includes:

- Full conversation history
- Token usage tracking
- Agent reasoning steps
- Metadata

## Debug Logs

Debug logs are automatically written to `~/.bike4mind/debug/[session-id].txt` for every session, regardless of the `--verbose` flag.

**What's logged:**

- Session configuration (API endpoint, environment, model)
- HTTP requests and responses (with size and preview)
- SSE streaming events from LLM
- Tool execution details with parameters
- Error details including CloudFront/WAF errors
- Authentication flow events

**Accessing logs:**

```bash
# List all debug logs
ls -lh ~/.bike4mind/debug/

# View latest session log
cat ~/.bike4mind/debug/[session-id].txt

# View logs in real-time (during session)
tail -f ~/.bike4mind/debug/[session-id].txt
```

**Log retention:**

- Debug logs older than 30 days are automatically cleaned up on CLI startup
- Each log file is named by session ID for easy correlation

**Verbose mode:**

- Without `--verbose`: Debug logs only written to file (clean console output)
- With `--verbose`: Debug logs shown in console AND written to file

### Hearth hook troubleshooting

If the standalone `bin/hearth-hook.mjs` reporter is not reaching Hearth, enable its diagnostic:

```bash
export B4M_HEARTH_DEBUG=1
echo '{}' | node packages/cli/bin/hearth-hook.mjs
```

Set `B4M_API_URL` and `B4M_API_KEY` first. With missing credentials the hook makes no request.
Diagnostics are off by default; an empty `B4M_HEARTH_DEBUG` or exactly `0` also disables them.
Other nonempty values enable one stderr line on failure:

- `POST /api/hearth/events failed: HTTP 401`: check whether the API key is valid.
- `POST /api/hearth/events error: ECONNREFUSED`: check the endpoint and server availability.
- `POST /api/hearth/events error: TimeoutError`: check connectivity and server responsiveness.
- `stdin payload error: SyntaxError`: the hook received malformed JSON.
- `configuration error: ERR_INVALID_URL`: check that `B4M_API_URL` is a valid absolute URL.
- `configuration error: missing B4M_API_URL or B4M_API_KEY`: set both variables before running the hook.

Each line starts with `hearth-hook:`. Errors expose a native error code or name, never the error
message, API key, URL, or hook payload. The hook still exits `0` on reporting failures. With debugging
enabled, the request gets 2.75 seconds and the diagnostic flush gets up to 250 ms within the 3-second
request/diagnostic budget. A closed or stalled stderr can lose the diagnostic; reporting remains
best-effort. Unset `B4M_HEARTH_DEBUG` after troubleshooting to keep routine hook events quiet.

## Development

This section covers the contributor workflow for hacking on the CLI from a checkout of the monorepo. For end-user installation see [Installation](#installation) above.

### Prerequisites

- **Node.js 24+** and **pnpm 10+** — the repo's `engines` field requires these versions. If you use [corepack](https://nodejs.org/api/corepack.html) (bundled with Node), run `corepack enable` from the repo root and it will activate the exact pnpm version pinned in the root `package.json`.
- Native-module build tools (Python 3 + a C++ compiler) for `better-sqlite3` and `sharp` — see [Build Requirements](#build-requirements) above.

### How the bin resolves source vs. built code

`packages/cli/bin/bike4mind-cli.mjs` auto-detects which mode to run in:

- If `packages/cli/dist/index.mjs` exists → runs the bundled production build
- Otherwise → falls back to `tsx` and imports `src/index.tsx` directly

This means **you do not need to rebuild the CLI itself between source edits** — `tsx` reads `src/` live on every invocation. The rebuild burden is only on the workspace packages that the CLI imports (see below).

### Quick start

From the repo root:

```bash
# 1. Install all workspace dependencies
pnpm install

# 2. Build the @bike4mind/* core packages so the CLI can import their dist/ outputs
pnpm turbo:core:build

# 3. Ensure pnpm has a global bin directory (once per machine). Without this,
#    `pnpm link --global` fails with ERR_PNPM_NO_GLOBAL_BIN_DIR. `pnpm setup`
#    appends PNPM_HOME to your shell profile — open a new shell afterward.
pnpm setup

# 4. Make the `b4m` and `bike4mind` commands point at this checkout
cd packages/cli
pnpm link --global

# 5. Verify
which b4m
b4m --version
```

After step 4, running `b4m` anywhere on your system executes this working tree. Re-run `pnpm link --global` if you move or rename the repo.

> **Which backend does a linked checkout talk to?** A source/linked run has no build-time
> default baked in, so `b4m` defaults to the local dev server (`http://localhost:3001`) — start
> your local stack, or point it elsewhere with `b4m --prod` / `b4m --api-url <url>`. See
> [API Configuration](#api-configuration) for the full resolution order.

### Editing CLI source (`packages/cli/src/`)

Just run `b4m`. The bin's `tsx` fallback picks up your edits on the next invocation — no build step needed.

If you want to test the bundled production path (the same code an end user would run after `npm install -g @bike4mind/cli`):

```bash
pnpm --filter @bike4mind/cli build
b4m   # now uses dist/index.mjs
```

To drop back into source mode, delete `dist/`:

```bash
rm -rf packages/cli/dist
```

### Editing workspace dependencies (`b4m-core/*`)

The CLI imports `@bike4mind/agents`, `@bike4mind/services`, `@bike4mind/utils`, `@bike4mind/mcp`, and `@bike4mind/common` via pnpm symlinks that resolve to each package's `dist/` (per its `exports` field). Source edits in those packages require a rebuild before `b4m` will see them.

Rebuild only the package you touched:

```bash
pnpm --filter @bike4mind/agents build
```

Or rebuild the whole core graph (cached, near-instant if only one package changed):

```bash
pnpm turbo:core:build
```

The next `b4m` invocation picks up the change. The CLI itself does not need to be rebuilt.

### Watch mode (optional)

Each core package exposes `"dev": "tsdown --watch"`. In a separate terminal:

```bash
pnpm --filter @bike4mind/agents dev
```

`dist/` rebuilds on save, so the next `b4m` invocation sees changes without a manual `build`.

Caveats:

- This does **not** hot-reload an already-running interactive `b4m` session — you still exit and re-run.
- Running multiple watchers in parallel (one per package you're touching) hasn't been load-tested in this repo. If watch seems to miss changes or feels unreliable, fall back to manual `pnpm --filter <pkg> build`.

### Verification commands

```bash
# Inside packages/cli
pnpm typecheck
pnpm test
pnpm test:watch

# From repo root (cached, recommended)
pnpm turbo:typecheck
pnpm turbo:test

# Run with debug logs
b4m --verbose
```

### Common pitfalls

- **Don't `pnpm --filter @bike4mind/cli build` after every CLI source edit.** It's wasted work — the `tsx` fallback already runs your source live.
- **Don't use `npm link`.** This repo is pnpm-only; mixing tools breaks symlink resolution.
- **A stale `packages/cli/dist/` will mask your source changes.** If `b4m` is showing old behavior, check whether `dist/index.mjs` exists — the bin will prefer it over `src/`. Delete `dist/` to drop back to source mode.
- **First-run native module errors** (`better-sqlite3`, `sharp`): see [Build Requirements](#build-requirements) above. The postinstall hook handles most cases automatically.

## Architecture

```
packages/cli/
├── src/
│   ├── components/       # Ink React components
│   │   ├── App.tsx
│   │   ├── StatusBar.tsx
│   │   ├── MessageList.tsx
│   │   ├── InputPrompt.tsx
│   │   └── ThoughtStream.tsx
│   ├── storage/          # Local persistence
│   │   ├── SessionStore.ts
│   │   └── ConfigStore.ts
│   └── index.tsx         # Main entry point
└── bin/
    └── bike4mind-cli.mjs  # Executable (source/dist auto-detect + flag parsing)
```

## Dependencies

- `@bike4mind/agents` - ReAct agent implementation
- `@bike4mind/services` - B4M tools
- `@bike4mind/mcp` - MCP integration
- `@bike4mind/utils` - LLM backends
- `ink` - React for CLIs
- `yargs` - CLI argument parsing
- `lowdb` - Local storage

## Development Status

Current implementation includes:

✅ Basic CLI structure
✅ ReAct agent integration
✅ Session persistence
✅ Configuration management
✅ Interactive UI with Ink
✅ B4M tools integration
✅ MCP tools support
✅ Debug logging with --verbose flag
✅ Context file loading (CLAUDE.md, AGENTS.md, AI.md)

Coming soon:

⏳ Advanced UI features (streaming visualization, syntax highlighting)
⏳ Export functionality (sessions to markdown/JSON)
⏳ Session search and management
⏳ Tool execution monitoring

## Running as a `claude` engine inside a host app

The CLI can be driven by a host app (e.g. a kanban-style agent pipeline) as a
drop-in replacement for `claude` — running a pipeline **stage** or a **board AI /
YAML** pane with full parity (board tools over HTTP MCP, the 3-layer brief
injected, the spec auto-fired on turn 1, and the live-card `processing` /
`action_required` / `ready` signal).

A host that only launches an engine whose executable basename is exactly `claude`
can be pointed at a **symlink** named `claude`:

```bash
# Create a claude-named symlink to the CLI entry point somewhere on disk:
ln -s "$(pwd)/packages/cli/bin/bike4mind-cli.mjs" /usr/local/bin/claude-b4m/claude

# In the host, set the engine's `terminal_command` to that symlink path:
#   /usr/local/bin/claude-b4m/claude
```

Use a **direct symlink** whose basename is `claude` — not a `package.json` bin
alias (it would shadow the real `claude`) and not a wrapper shell script (argv
gets mangled). No other setup is required; the CLI replicates claude's launch-flag
and lifecycle-hook contract.

### Supported claude-compatible flags

These are parsed in `bin/bike4mind-cli.mjs` into `B4M_*` env vars consumed by the
runtime. Unknown flags are tolerated (never hard-error) and the interactive TUI is
preserved (a positional prompt seeds **and** submits turn 1 without switching to
headless `-p`):

| Flag                                      | Effect                                                                                                                                                                                                           |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--mcp-config <file>`                     | Inject MCP servers from a claude-shape JSON (`{ "mcpServers": {...} }`). Supports HTTP transport (`type: "http"`, `url`, `headers`) with per-launch Bearer auth.                                                 |
| `--strict-mcp-config`                     | Use ONLY `--mcp-config` servers; ignore file-config and `.mcp.json` (board YAML pane).                                                                                                                           |
| `--append-system-prompt <text>`           | Append text verbatim to the end of the system prompt (the 3-layer brief).                                                                                                                                        |
| `--allowedTools <patterns>`               | Auto-approve matching tools without a permission prompt (glob `mcp__manifold__*` or a space-separated explicit list).                                                                                            |
| `--settings <json>`                       | Inline JSON; the `hooks` subset drives lifecycle hooks (see below). Malformed JSON is ignored, never fatal.                                                                                                      |
| `--session-id <uuid>` / `--resume <uuid>` | Pin / resume a session (board pane). `/clear` and `/compact` keep the pinned uuid; a bad `--resume` prints `No conversation found with session ID <uuid>` and exits non-zero so the host can self-heal the pane. |
| `<positional prompt>`                     | Seeds and auto-fires turn 1 while staying interactive.                                                                                                                                                           |

### Lifecycle hooks (`--settings.hooks`)

Mirrors claude's hook contract for the host's `action_required` signal: a
`Notification`/`permission_prompt` command writes a sentinel file while an
interactive permission prompt blocks; `PostToolUse` / `Stop` / `UserPromptSubmit`
commands remove it. Each hook command runs via a real shell with its stdin piped
then closed (EOF), so a blocking `cat > <file>` hook returns immediately.

### Folder trust on a host launch

A launch with a positional prompt **and** at least one host flag (`--mcp-config`,
`--append-system-prompt`, `--allowedTools`, `--settings`, `--session-id` or
`--resume`) does not show the folder-trust prompt or the repo MCP-approval prompt,
since no hook fires for either and the auto-fired turn would wait behind it. An
untrusted folder's repo config (`CLAUDE.md`, `AGENTS.md`, `.mcp.json`, `.claude/`,
`.bike4mind/`) stays inert for that session, exactly as if "Not now" had been
chosen, and nothing is persisted. A one-line notice says so; run `/trust folder`
to trust it. Pending repo MCP servers stay off with the usual warning. Context the
host needs should reach the session through `--append-system-prompt` and
`--mcp-config`.

## Local CLI session messaging

On macOS and Linux, independently launched interactive CLI sessions can discover
and message each other without Desktop running. Messaging is off at startup;
repository settings, agent tools, and saved histories cannot enable it.

In two terminals working in the same repository (separate Git worktrees work):

1. Run `/peers on api-worker` in the first terminal and `/peers on client-worker`
   in the second. Each command prints that process's session ID.
2. Run `/peers list` to see reachable sessions and their advertised readiness.
3. Run `/peers send <session-id> The response field is now displayName.`
4. In the recipient, inspect `/peers inbox`, then run `/peers release <message-id>`
   to approve that message. It runs only when the recipient is safely idle.
5. The sender can run `/peers status <session-id> <message-id>` for the exact
   correlated result. The recipient can send an explicit reply with
   `/peers reply <received-message-id> Confirmed; the client uses displayName.`

Incoming messages are held by default. `/peers accept` explicitly allows pending
and future incoming messages to start idle model turns and incur usage.
`/peers hold` pauses pending delivery; `/peers refuse` rejects incoming work.
`/peers cancel <session-id> <message-id>` withdraws an undelivered message, and
`/peers delete <message-id>` removes stored message content when safe.
`/peers off` unregisters the session and closes its local endpoint.
If a receiver has gone away, deleting an unresolved outgoing receipt archives it
locally and retains a bounded tombstone. It does not cancel or retry remote work.
Already running work may still finish after `/peers off`; its correlated outcome
is saved for this conversation's history without starting more work.

While enabled, the agent has `peer_list`, `peer_send`, and `peer_status` tools, but cannot enable
messaging or change inbound policy. Every agent send requires a separate human
review, including in auto-accept mode. Peer-origin turns can only send back to
their sender and preserve the reply hop limit. A message is peer input, never
human permission, and cannot answer approval prompts or bypass denied actions.
Approval identifies the recipient process and conversation before sending. If
that recipient restarts while approval is pending, request a new approval.
The recipient-specific review is the single normal send prompt, and it runs
for every payload even in auto-accept mode. Plan mode and explicit tool denials
still apply before that review. Human `/peers send` and `/peers reply`
commands are independent of the agent's reply chain and send allowance.

Discovery is limited to the same local user, account/API environment, canonical
repository, and additional granted directories. Local-only profiles use the
user-owned CLI profile identity. Other projects/accounts and different folder
grants cannot communicate in this release; explicit cross-scope pairing is not
implemented. Session/model/account/folder changes disable messaging and require
another `/peers on`. Automatic delivery is paused outside normal permission mode,
while drafting input, while another turn holds the session, and during dialogs.

Only explicit text crosses the connection. Messages do not expand `@file` or
image references, execute slash commands, or attach full conversation histories.
Receiving agents can use their own tools subject to their existing permissions.
Human input entered during peer work waits for a separate human turn. Its text
and expanded file references are not steered into the peer's turn or its result.
Custom commands, generated handoffs, compaction, and rewind are unavailable until
peer work finishes. Replacing the conversation retires peer enrollment and prevents late
peer output from entering the replacement conversation.
Transport credentials stay outside model context in owner-only registry files
under `~/.bike4mind/peers`. These controls do not isolate malicious programs
already running as the same OS user.
The CLI secures its own config and peer directories to 0700 when enabling peers;
it does not change arbitrary parent-directory permissions. Unsafe ancestors or
uncertain stale enrollment claims produce an actionable error instead of being
silently trusted. A terminal transport failure disables peer tools and prints a
notice; re-enroll only after resolving the reported problem.

Messages are limited to 8 KiB UTF-8, with 20 pending messages per recipient,
two agent sends per turn, a five-hop reply-chain limit, and per-sender rate
limits. Pending messages expire after 15 minutes. Receipt content is bounded
and retained for up to seven days; unresolved outgoing receipts in the current
process retain visible status metadata until reconciled. Correlated result
previews are bounded separately.
Queued/held, delivered, completed, stopped, cancelled, failed, expired, rejected,
and unknown are separate states. Completed means the turn finished, not that its
claims were independently verified. An ambiguous disconnect is unknown; do not
blindly resend it.
Sender-side deadlines cannot prove remote work expired. Unconfirmed outgoing
work remains unknown and visible until its remote status is reconciled, including
when the recipient started running before the deadline. If that receiver is no
longer discoverable, the user can archive the local receipt without claiming the
execution stopped.
If a model turn finishes but its conversation history cannot be saved, the receipt
reports a storage failure with the completed result. This does not mean the work
never ran; do not automatically retry it.

Each launch has a new process identity, separate from its saved conversation.
Use distinct saved conversations for concurrent processes. Peer enrollment is
serialized per account, project, and saved conversation. This is not a general
lock on history files used by sessions that have not enabled peer messaging.
Old process addresses are not redirected to resumed histories. Restarted work
does not replay pending peer messages automatically. `/peers inbox` can show
retired receipts for the same saved conversation; unfinished historical work is
marked unknown and must be reconciled manually. When context needs compaction,
peer work stops before starting a model turn; compact manually and enable peers
again. Native Windows, headless/ACP
enrollment, cross-machine delivery, mid-turn injection, shared task boards, and
autonomous coordination are outside this first release.

## License

Private - Bike4Mind
