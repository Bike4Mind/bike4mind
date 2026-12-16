---
title: Tools Reference
description: The built-in tools the B4M CLI agent can call, their parameters, and how their permission prompts work
sidebar_position: 5
last_reviewed: 2026-12-16
---

# Tools Reference

The B4M CLI agent calls tools to read and change files, search code, run shell commands and reach the web. Each tool has a permission category that decides when you are asked first.

## Tool categories

### Auto-approve

These tools run without a permission prompt, unless the configuration denies them (see [Denying tools](#denying-tools)). They include:

| Tool                 | Description                       |
| -------------------- | --------------------------------- |
| `math_evaluate`      | Evaluate mathematical expressions |
| `current_datetime`   | Get the current date and time     |
| `dice_roll`          | Roll dice                         |
| `prompt_enhancement` | Enhance prompts                   |

### Prompt by default (can be trusted)

These tools prompt for permission until you trust them. They include:

| Tool             | Description                                       |
| ---------------- | ------------------------------------------------- |
| `file_read`      | Read file contents                                |
| `grep_search`    | Search file contents with a regex                 |
| `glob_files`     | Find files by glob pattern                        |
| `recent_changes` | Recently changed files, from git                  |
| `web_search`     | Search the web                                    |
| `web_fetch`      | Fetch a web page                                  |
| `weather_info`   | Get weather data                                  |
| `decide`         | Classify, route, or score text with probabilities |

### Prompt always (cannot be trusted)

These tools cannot be trusted permanently. They include:

| Tool                    | Description                                   |
| ----------------------- | --------------------------------------------- |
| `create_file`           | Create or overwrite files                     |
| `edit_local_file`       | Edit existing files                           |
| `delete_file`           | Delete files or directories                   |
| `bash_execute`          | Run shell commands                            |
| `write_shell_stdin`     | Send input to a background shell              |
| `kill_background_shell` | Stop a background shell                       |
| `skill`                 | Run a skill                                   |

They run without a prompt after you allowed them for the session, or when a `bash_execute` command runs inside the sandbox in its auto-allow mode. In [auto-accept mode](#auto-accept-mode), `create_file`, `edit_local_file` and `delete_file` also run without a prompt; the others still ask. A command the CLI rates high-risk, and an edit placed by fuzzy matching, prompt even then. In plan mode every tool that is not read-only is refused, whatever its category, except a write to the plan file.

## File operations

### file_read

Read the contents of a file.

**Parameters**:

- `path` (string): Path to the file
- `encoding` (string, optional): Default `utf-8`; use `base64` for binary files
- `offset` (number, optional): Line to start from, counted from 0
- `limit` (number, optional): Number of lines to read
- `minified` (boolean, optional): Return a view with comments and blank lines stripped, default false

**Limits**:

- The path must be inside the current working directory or a directory you granted access to. Symlinks are resolved first, so a link that points outside is refused.
- A file that looks binary returns an error when read with the default `utf-8` encoding; read it with `encoding: base64`.
- A directory path returns an error.
- Maximum file size: 10MB

**Example prompt**:

```text
Read the contents of src/index.ts
```

### create_file

Create a new file or overwrite an existing one.

**Parameters**:

- `path` (string): Path for the file, relative to the current working directory
- `content` (string): File contents
- `createDirectories` (boolean, optional): Create missing parent directories, default true

**Permission preview**: shows a diff of the change.

`create_file`, `edit_local_file` and `delete_file` write only inside the current working directory and directories you granted access to, and refuse any path inside a `.git` directory.

**Example prompt**:

```text
Create a new file utils/helpers.ts with a sum function
```

### edit_local_file

Edit an existing file by replacing one string. If `old_string` appears exactly once, that occurrence is replaced; if it appears more than once, the edit fails. If there is no exact match, the tool tries tolerant matching, and an edit placed that way always asks you to confirm.

**Parameters**:

- `path` (string): File to edit, relative to the current working directory
- `old_string` (string): The text to replace
- `new_string` (string): The replacement text; empty deletes `old_string`

**Example prompt**:

```text
In src/config.ts, change the port from 3000 to 8080
```

### delete_file

Delete a file or directory.

**Parameters**:

- `path` (string): File or directory to delete
- `recursive` (boolean, optional): Required to delete a directory and its contents, default false

A directory that contains a `.git` directory anywhere below it is not deleted.

**Example prompt**:

```text
Delete the old config.bak file
```

## Code search

### grep_search

Search file contents with a regular expression.

**Parameters**:

- `pattern` (string): Regex pattern
- `dir_path` (string, optional): Directory to search; default the current working directory
- `include` (string, optional): Glob that filters which files are searched, such as `*.{ts,tsx}`

**Example prompts**:

```text
Find all uses of useState in the src directory

Search for TODO comments in TypeScript files
```

### glob_files

Find files matching a glob pattern.

**Parameters**:

- `pattern` (string): Glob pattern, such as `**/*.ts`
- `dir_path` (string, optional): Directory to search; default the current working directory
- `case_sensitive` (boolean, optional): Default true
- `respect_git_ignore` (boolean, optional): Skip common ignored paths such as `node_modules`, `.git` and `dist`, default true

**Example prompts**:

```text
Find all TypeScript files in the project

List all package.json files
```

### recent_changes

Find recently modified files from git history. It narrows the search to code that changed lately, which helps when you are debugging something you just changed or want to see what is being worked on. It queries git metadata only, not file contents, and needs no API key. Run it inside a git repository; otherwise it reports `Make sure you are running this command in a git repository.`

**Parameters**:

- `since` (string, optional): Time range, default `7 days ago`. Examples: `2 hours ago`, `3 weeks ago`, `2025-01-01`, `yesterday`
- `path` (string, optional): Limit results to a directory or pattern, default the whole repo. Examples: `src/components`, `apps/client`, `**/*.test.ts`
- `limit` (number, optional): Maximum files to return, default 50
- `include_stats` (boolean, optional): Include lines added and removed for each file, default false

**How it works**: the tool runs `git status` and `git log`. It returns:

- Working tree changes first: staged, unstaged and untracked files
- Committed files in the time range, numbered and sorted by number of commits (most active first), each as `<path> (<n> commits)`, with `(+added/-removed)` when `include_stats` is on
- A `Showing <n> of <total> changed files.` line when `limit` cut the list

**Example prompts**:

```text
I just broke something, can you help fix it?

What changed since last release?
```

## Shell commands

### bash_execute

Run a shell command.

**Parameters**:

- `command` (string): Command to run; pipes, redirects and chained commands are allowed
- `cwd` (string, optional): Working directory
- `timeout` (number, optional): Timeout in milliseconds, default 60000, maximum 300000
- `run_in_background` (boolean, optional): Start the command as a background shell and return a session id at once
- `yield_time_ms` (number, optional): Run in the foreground, but if the command is still running after this many milliseconds, keep it running as a background shell

**Permission preview**: shows the command, plus its working directory, timeout and `[sandboxed]` when they apply.

A command that matches one of the tool's built-in dangerous patterns does not run; the tool returns `Command blocked for safety:` with the reason.

**Example prompts**:

```text
Run npm test

List all running processes
```

**Direct usage**: start your input with `!` to run it as a shell command:

```text
!npm test
!git status
```

## Web tools

These tools run on the Bike4Mind server. The CLI offers them only while you are signed in.

### web_search

Search the web.

**Parameters**:

- `query` (string): Search query
- `num_results` (number, optional): Number of results, default 3, maximum 10

The schema also lists `include_images`, `include_places` and `anchor_location`, but the CLI sends only `query` and `num_results` to the server, so a CLI search returns web results only.

The server needs a Serper API key or a SearXNG URL set by its administrator.

**Example prompt**:

```text
Search for React 19 new features
```

### weather_info

Get current weather from the OpenWeather API.

**Parameters**:

- `lat` (number): Latitude
- `lon` (number): Longitude
- `units` (string, optional): `imperial` or `metric`

**Example prompt**:

```text
What is the weather in Tokyo?
```

## Decisions

### decide

Use `decide` to answer predicate, choice, or ordered-score questions about text. For example:

```text
Use the decide tool to classify this feedback as a bug report, feature request, or praise, with probabilities for each label: "Please add a dark theme."
```

You receive answers in question order; a refused question returns a refusal. The tool runs on your Bike4Mind server and uses the same credit billing as decision API calls. It prompts for permission by default and is available in plan mode, but is excluded from CLI eval runs.

The CLI offers `decide` only when your deployment reports a callable decision model for your account. Activate an OpenAI or TypeSafe key under the profile menu's **More > API Keys**, or ask your administrator to configure one. Explicit tool allowlists and denylists still apply. See [decision tool troubleshooting](./troubleshooting.md#decide-is-missing-or-unavailable) if it does not appear.

## Utility tools

### math_evaluate

Evaluate mathematical expressions.

**Parameters**:

- `expression` (string): Math expression
- `precision` (number, optional): Significant digits, default 14

**Example prompt**:

```text
Calculate 15% of 1250
```

### current_datetime

Get the current date and time.

**Example prompt**:

```text
What time is it?
```

## Permission system

### How permissions work

When a tool requires permission, the CLI shows a `Permission Required` prompt with the tool name, its arguments and a numbered list of choices:

- **Allow once**: Run this call only. Press `y`, or the option's number.
- **Allow for this session**: Stop asking for the rest of the session. For shell commands, this option names the command scopes it remembers, such as `git status`. Approving `git status` also covers `git status -s`, but `git log` still asks separately.
- **Always allow (trust this tool)**: Trust the tool. Prompt-always tools and denied tools do not offer this choice.
- **Deny**: Block this call. Press `n`, or the option's number.

Shell session approval is available only for supported read-only commands and test/build runners. Each command in a pipeline or chain needs its own approved scope. Commands with unsupported options or shell expansions require approval each time, and input sent to a running shell has no session option. Other tools keep whole-tool session trust.

If the session option is missing, use **Allow once** to run that call. A command outside the supported scopes cannot gain session approval by repeating it.

### Trusting tools

For tools you use often:

```text
/trust file_read
/trust grep_search
```

Then choose where to save it:

- **Project settings (local)**: `.bike4mind/local.json`, not committed
- **Project settings (team-wide)**: `.bike4mind/config.json`, checked in
- **User settings**: `~/.bike4mind/config.json`

Both project choices need a trusted folder; in an untrusted folder they print `This folder is not trusted` and save nothing, so run `/trust folder` first or choose user settings. The team-wide choice trusts the tool for the current session and adds it to `tools.enabled` in `.bike4mind/config.json`; the CLI does not read `tools.enabled` as trust when it next starts, so use the local or user choice to keep a tool trusted across sessions.

A prompt-always tool cannot be trusted.

### Viewing trusted tools

```text
/trusted
```

### Denying tools

A project can deny tools in `.bike4mind/config.json`:

```json
{
  "tools": {
    "denied": ["delete_file", "bash_execute"]
  }
}
```

The project list applies only when the folder is trusted. Tools in `tools.disabled` in `~/.bike4mind/config.json` are treated the same way in every folder.

A denied or disabled tool never runs, in any mode, including auto-accept. The CLI does not prompt for it: the call is refused, and the agent is told the tool is disabled by the configuration. A trusted-tools entry for the same tool does not change this.

### Auto-accept mode

Press Shift+Tab to cycle between normal mode, auto-accept and plan mode. While auto-accept is on, the status bar shows `AUTO ACCEPT: file edits`.

Auto-accept runs these tools without a prompt:

- `create_file`, `edit_local_file` and `delete_file`. The CLI checkpoints a file before one of these writes it, so `/undo` can restore it.
- Tools in the [prompt by default](#prompt-by-default-can-be-trusted) category, such as `file_read`, `grep_search` and `web_search`.

Everything else still asks: every shell command, `git_commit`, `git_push`, `edit_file`, `write_shell_stdin`, `kill_background_shell`, `skill`, every MCP tool and every hook command. A file edit placed by fuzzy matching also asks, so you can check the span it changes. A tool you allowed for the session keeps running without a prompt, as it does in normal mode.

## Server-side tools

`web_search`, `web_fetch`, `weather_info` and `decide` run on the Bike4Mind server and need you to be signed in. `web_search`, `web_fetch` and `weather_info` use the server's keys, so you need no key of your own. `decide` uses a decision model key available to your account: one you activated, or one your administrator configured.

`web_search` and `web_fetch` are billed in credits per call: to your organization if you hold an organization seat, otherwise to you. A search answered by SerpAPI and a fetch through hosted Firecrawl are charged; a search answered by SearXNG or from the server's cache, and a fetch without hosted Firecrawl, are free. When your account cannot cover the charge, the call does not run and returns an `insufficient_credits` error. The server accepts up to 100 tool requests per hour for each user.

The CLI config also accepts optional `toolApiKeys.openweather` and `toolApiKeys.serper` fields, in `~/.bike4mind/config.json` and in a trusted project's `.bike4mind/local.json` (the project value wins). You do not need to set them to use `web_search` or `weather_info`. The tools that run locally, such as `math_evaluate`, `current_datetime`, `dice_roll`, `bash_execute` and `recent_changes`, need no API key.

## Tips

- Ask the agent to find files with a glob or search first, then read only the relevant ones.
- The agent can chain tools in one request: "Find all TODO comments, create a summary, and save it to TODO.md".
- Read the permission preview before you approve a change.
- Trust read-only tools to speed up exploration.
- Use a project's `tools.denied` list to stop tools from running in that project.

## Next steps

- [Commands](./commands.md) - slash commands, including `/trust` and `/trusted`.
- [Configuration](./configuration.md) - config files and settings.
- [MCP integration](./mcp-integration.md) - add tools from MCP servers.
- [Features](./features.md) - what else the CLI can do.
