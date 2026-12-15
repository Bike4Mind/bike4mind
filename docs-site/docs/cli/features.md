---
title: Features Guide
description: Deep dive into B4M CLI capabilities
sidebar_position: 6
---

# Features Guide

Comprehensive guide to all B4M CLI features and capabilities.

## ReAct Agent System

B4M CLI uses a **Reasoning and Acting (ReAct)** agent that thinks through problems step-by-step before executing actions.

### How It Works

```
User: "Find all TODO comments in TypeScript files"
  ↓
Agent Reasoning:
  1. Need to search for "TODO" in files
  2. Should filter for .ts and .tsx files
  3. Use bash command with grep
  ↓
Agent Action:
  [tool: bash_execute]
  grep -r "TODO" --include="*.ts" --include="*.tsx" .
  ↓
Agent Response:
  Found 12 TODO comments:
  - src/app.ts:42 - TODO: Add error handling
  - src/utils.ts:15 - TODO: Optimize performance
  ... (more results)
```

### Thought Stream

See the agent's reasoning in real-time:

```
> What's the capital of France and what's the weather there?

💭 Thinking...
Step 1: First, I'll answer the capital question
Step 2: Then I'll fetch weather for Paris
Step 3: Combine both pieces of information

[executing...]

The capital of France is Paris.

[tool: weather_info location="Paris"]

Current weather in Paris:
- Temperature: 18°C (64°F)
- Conditions: Partly cloudy
```

### Multi-Step Planning

The agent can break down complex tasks:

```
> Create a new React component for a user profile card

💭 Planning task breakdown:
1. Create component file
2. Add TypeScript interface for props
3. Implement component JSX
4. Add basic styling
5. Export from index

[Executes each step sequentially...]
```

---

## Built-in Tools

B4M CLI includes two types of tools: **server-side tools** (executed via B4M API with company keys) and **local tools** (executed in your CLI).

### Server-Side Tools

These tools run on B4M servers using company API keys. No local configuration required.

#### `web_search`

Search the web for information.

```bash
> Search for latest React 19 features
[tool: web_search query="React 19 new features 2025"]

Top results:
1. **React 19 Release Notes**
   - New: Actions API
   - New: useOptimistic hook
   - Improved: Server Components
   ...
```

**Note:** Uses B4M's company API keys (no configuration needed)

---

#### `weather_info`

Get current weather for any location.

```bash
> Weather in Tokyo
[tool: weather_info location="Tokyo"]

Tokyo, Japan:
- Temperature: 12°C (54°F)
- Conditions: Clear
- Humidity: 45%
- Wind: 5 mph NE
- Pressure: 1013 hPa

> Will it rain in London today?
[tool: weather_info location="London"]
[Analyzes weather data]

No significant rain expected in London today. Partly cloudy with temps around 15°C.
```

**Note:** Uses B4M's company API keys (no configuration needed)

---

### Local Tools

These tools execute locally in your CLI process.

#### File Operation Tools

##### `file_read`

Read contents of a file.

```bash
> Read the package.json file
[tool: file_read path="package.json"]

{
  "name": "my-project",
  "version": "1.0.0",
  ...
}
```

##### `create_file`

Create a new file with content.

```bash
> Create a new README.md file
[tool: create_file path="README.md" content="# My Project\n\nDescription here"]

✓ Created: README.md
```

##### `edit_local_file`

Edit an existing file.

```bash
> Update the version in package.json to 2.0.0
[tool: edit_local_file path="package.json" ...]

✓ Updated: package.json
```

##### `glob_files`

Find files matching a pattern.

```bash
> Find all TypeScript files
[tool: glob_files pattern="**/*.ts"]

Found 42 files:
- src/index.ts
- src/app.ts
- src/utils.ts
...
```

##### `grep_search`

Search file contents for text.

```bash
> Search for TODO comments in TypeScript files
[tool: grep_search pattern="TODO" files="**/*.ts"]

Found 12 matches:
- src/app.ts:42 - TODO: Add error handling
- src/utils.ts:15 - TODO: Optimize performance
...
```

##### `delete_file`

Delete a file.

```bash
> Delete the old config file
[tool: delete_file path="old-config.json"]

✓ Deleted: old-config.json
```

---

#### Math & Logic Tools

##### `dice_roll`

Roll dice with standard notation.

```bash
> Roll 2d6
[tool: dice_roll sides=6 count=2]
Rolled: 4, 5 (total: 9)

> Roll 3d20
[tool: dice_roll sides=20 count=3]
Rolled: 12, 19, 7 (total: 38)
```

##### `math_evaluate`

Evaluate mathematical expressions.

```bash
> Calculate (42 * 8) + sqrt(144)
[tool: math_evaluate expression="(42 * 8) + sqrt(144)"]
Result: 348

> What's 2^10?
[tool: math_evaluate expression="2^10"]
Result: 1024
```

---

#### Date & Time Tools

##### `current_datetime`

Get current date and time.

```bash
> What time is it?
[tool: current_datetime]
Current: 2025-01-14 15:30:45 UTC
(Your timezone: 2025-01-14 10:30:45 EST)

> What day of the week is it?
[tool: current_datetime]
Today is Tuesday, January 14, 2025
```

---

#### Shell Tools

##### `bash_execute`

Execute shell commands.

```bash
> List all Python files in this directory
[tool: bash_execute command="find . -name '*.py'"]

./src/main.py
./tests/test_utils.py
./scripts/deploy.py

> What's my current git branch?
[tool: bash_execute command="git branch --show-current"]
feature/user-auth
```

**Safety:**
- Requires permission on first use
- Shows full command before execution
- Can be trusted for automatic execution

---

## Session Management

### Saving sessions

`/save [name]` saves the current conversation. Without a name it keeps the session's current name. A session with no messages is not saved (`Cannot save session with no messages`). On success the CLI prints `Session saved as "<name>"`; for longer sessions it also writes a handoff for the next session and prints its file path.

`/resume` (alias `/sessions`) opens a selector of your 20 most recent saved sessions. `/clear` (alias `/new`) starts a new session. See [Commands](./commands.md#session-management-commands).

### Session storage

Sessions are saved to `~/.bike4mind/sessions/` as one JSON file per session, named by session id (`<id>.json`). Saved sessions with no messages are deleted when the list is read. Each file holds the full conversation history, token usage, agent reasoning steps and session metadata.

---

## Context Files

The CLI loads project-specific instructions from context files and includes them in the agent's system prompt.

### Supported files

Project files, in your project directory, checked in this order (the first one found is used):

1. `CLAUDE.local.md` - personal instructions, intended to be gitignored (highest priority)
2. `CLAUDE.md` - project instructions
3. `AGENTS.md` - cross-tool standard
4. `AI.local.md` - personal instructions, intended to be gitignored
5. `AI.md` - project instructions
6. `INSTRUCTIONS.md` - project instructions (lowest priority)

Global files, in `~/.bike4mind/`, checked in this order:

1. `AI.local.md` - personal global instructions
2. `AI.md` - global instructions

### How it works

- The CLI loads the first matching file from each layer, global and project, and joins them with the global content first and a `---` separator between them.
- A file must be 100KB or smaller. A symlink is rejected. In either case, or if the file cannot be read, the CLI shows a `Context file error` at startup and does not try the next file in that layer.
- The project layer is skipped when the project folder is not trusted. See [`/trust folder`](./commands.md#trust).
- A section headed `# Compact Instructions` or `## Compact Instructions` in a context file is used as guidance when the conversation is compacted.

### Example

Create a `CLAUDE.md` in your project:

```markdown
# Project Instructions

- Always use TypeScript strict mode
- Prefer functional components with hooks
- Run tests before committing
```

On startup the CLI prints the file it loaded:

```text
Project context: CLAUDE.md
```

For a global file it prints `Global context: AI.md` (or `AI.local.md`). The agent follows these instructions for the whole session.

---

## Tool Permissions

### Permission System

Before a tool that needs permission runs, the CLI shows a `Permission Required` prompt with the tool name, its arguments and these choices:

- **Allow once** - permit this execution only
- **Allow for this session** - stop asking for the rest of the session
- **Always allow (trust this tool)** - trust the tool; some prompts do not offer this choice
- **Deny** - block this execution

Press `y` to allow once or `n` to deny. When a command is blocked by the [sandbox](./sandbox/index.md), the prompt is titled `Sandbox Blocked` and offers a retry without the sandbox.

### Trusted tools

Manage automatic execution with slash commands:

- `/trusted` shows the folder-trust status for the project and lists every trusted tool.
- `/trust <tool-name>` trusts a tool and asks where to save that choice: this project only, the whole team, or globally. A tool that always prompts, or that your project config denies, cannot be trusted.
- `/untrust <tool-name>` removes a tool from the trusted list and prints `Tool '<tool-name>' removed from trusted list`.

See [Commands](./commands.md#tool-permission-commands) for the full behavior.

### Security Considerations

**Low risk (safe to trust):**
- `dice_roll` - Random numbers only
- `math_evaluate` - Sandboxed calculations
- `current_datetime` - Read-only time info
- `file_read` - Read-only file access
- `glob_files` - Read-only file searching
- `grep_search` - Read-only content searching

**Medium risk (review first):**
- `web_search` - Makes external HTTP requests
- `weather_info` - Calls external API
- `create_file` - Creates new files
- `edit_local_file` - Modifies existing files

**High risk (review each time):**
- `bash_execute` - Can run any shell command
- `delete_file` - Permanently deletes files
- MCP tools with write access
- Tools from unknown sources

---

## Debug Logging

### Automatic logs

Every session writes a log to `~/.bike4mind/debug/<session-id>.txt`, whether or not you pass `--verbose`. The directory is created with mode 0700 and each file with mode 0600. Each line is `[timestamp] [LEVEL] message`, with the levels DEBUG, INFO, WARN and ERROR, and an error entry also records the error's details.

```bash
# List all debug logs
ls -lh ~/.bike4mind/debug/

# Follow a session's log while it runs
tail -f ~/.bike4mind/debug/<session-id>.txt
```

### Verbose mode

Without `--verbose`, DEBUG messages go only to the log file and the console stays clean. With `--verbose` (alias `-v`), they are also shown in the console. `--debug-stream` adds every streaming event and implies `--verbose`.

### Log retention

On startup the CLI deletes files in `~/.bike4mind/debug/` that were last modified more than 30 days ago.

---

## Typing while the agent works

You can keep typing while a turn is running. Nothing you send is dropped, and a second turn never starts in parallel with the first.

- **Enter** steers the running turn. The message is added to the agent's next model request, which is sent after the current batch of tool calls finishes. If the agent has just answered and has iterations left, it reopens to take the message into account. A message the turn never reaches runs as the next turn.
- **Tab** queues the message as a follow-up. It runs as a new turn once the current one ends. Everything still queued at that point runs together as a single turn, in the order you sent it.
- **Esc** cancels the turn and moves any queued messages back into the input, where you can edit and resend them or clear them with Ctrl+C.

Queued messages appear above the input. Follow-ups are labelled `[next turn]`.

## Optional fullscreen mode

Run `b4m --fullscreen` to use the terminal's alternate screen. It needs an interactive terminal on both stdin and stdout; otherwise the CLI keeps its normal output. The default normal-screen mode is unchanged.

The alternate screen has no native scrollback, so press Ctrl+O to browse completed messages:

- Left and Right change the message.
- Up, Down, PageUp and PageDown scroll the message text.
- Ctrl+O again returns to the input.

A message's agent steps are shown as plain JSON text below its body. Command help and diagnostics are kept separately (the most recent 64K characters) and do not become conversation messages. Retained diagnostics are printed after the original screen is restored on exit. While a permission prompt is open, PageUp and PageDown scroll its pending arguments and preview without approving or denying.

---

## Next steps

- [Getting started](./getting-started.md)
- [Configuration](./configuration.md)
- [Commands](./commands.md)
- [Self-hosted Ollama](./local-models.md)
- [MCP integration](./mcp-integration.md)
- [Examples](./examples.md)
