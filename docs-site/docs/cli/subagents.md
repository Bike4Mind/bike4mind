---
title: Agents
description: Built-in and custom markdown-defined agents the B4M CLI delegates exploration, planning, implementation, review and testing to
sidebar_position: 7
last_reviewed: 2026-12-16
---

# Agents

The B4M CLI can hand a task to a focused agent, defined by a markdown file whose YAML front matter sets its model, tools and iteration limits.

## Overview

The main agent delegates with the `agent_delegate` tool. An agent:

- Is defined in a markdown file
- Runs on the model its definition names
- Gets only the tools its definition allows
- Returns a summary to the main agent
- Runs in the foreground (the main agent waits) or in the background

```text
Main agent
   |
   | agent_delegate (task, agent, thoroughness)
   v
explore / plan / review / test / general-purpose / your own agent
   |
   | summary
   v
Main agent continues with the result
```

## Built-in agents

The built-in agents ship with the CLI. The file-writing tools `create_file`, `edit_file` and `delete_file` are denied to every built-in agent except `general-purpose`. Every built-in agent can run `bash_execute`.

### explore

Codebase search and analysis.

| Property | Value |
|----------|-------|
| **Model** | `claude-haiku-4-5-20251001` |
| **Tools** | `file_read`, `grep_search`, `glob_files`, `bash_execute`, `current_datetime`, `math_evaluate` |
| **Iterations** | quick: 4, medium: 10, very_thorough: 20 |
| **Default thoroughness** | medium |

Use it for requests like "Find all authentication-related files" or "Where is the user model defined?".

### plan

Task breakdown and implementation planning.

| Property | Value |
|----------|-------|
| **Model** | `claude-opus-4-6` |
| **Tools** | `file_read`, `grep_search`, `glob_files`, `bash_execute`, `current_datetime`, `math_evaluate` |
| **Iterations** | quick: 6, medium: 14, very_thorough: 24 |
| **Default thoroughness** | medium |

Use it for requests like "Break down the steps for adding dark mode".

### general-purpose

Implementation work: writing code, editing files and running commands.

| Property | Value |
|----------|-------|
| **Model** | None set, so `claude-haiku-4-5-20251001` (see [Frontmatter reference](#frontmatter-reference)) |
| **Tools** | Every tool except the ones [always denied to agents](#tools-agents-never-get) |
| **Iterations** | quick: 6, medium: 16, very_thorough: 30 |
| **Default thoroughness** | medium |

### review

Code quality analysis.

| Property | Value |
|----------|-------|
| **Model** | `claude-sonnet-5-5` |
| **Tools** | `file_read`, `grep_search`, `glob_files`, `bash_execute`, `current_datetime` |
| **Iterations** | quick: 6, medium: 16, very_thorough: 30 |
| **Default thoroughness** | medium |

Use it for requests like "Check this code for bugs and edge cases".

### test

Running tests and analyzing failures.

| Property | Value |
|----------|-------|
| **Model** | `claude-sonnet-5-5` |
| **Tools** | `bash_execute`, `file_read`, `grep_search`, `glob_files`, `current_datetime` |
| **Iterations** | quick: 4, medium: 10, very_thorough: 16 |
| **Default thoroughness** | medium |

Use it for requests like "Run the test suite and report failures".

### coordinator

Splits a complex task into a pipeline of subtasks. It is used only by `coordinate_task`; see [Agent Orchestration](./agent-orchestration.md).

| Property | Value |
|----------|-------|
| **Model** | `claude-opus-4-6` |
| **Tools** | `decompose_task`, `file_read`, `grep_search`, `glob_files`, `bash_execute`, `current_datetime` |
| **Iterations** | quick: 4, medium: 8, very_thorough: 14 |
| **Default thoroughness** | medium |

## Agent definition format

An agent is a markdown file with YAML front matter. The file name, without `.md`, is the agent's name. The CLI loads agents from these directories, and a file in a higher one replaces an agent of the same name in a lower one:

1. `.claude/agents/` in the project (highest)
2. `.bike4mind/agents/` in the project
3. `~/.claude/agents/`
4. `~/.bike4mind/agents/`
5. The built-in agents (lowest)

The project directories load only when you trust the project folder (`/trust folder`); restart `b4m` after trusting it to load them. A file that fails to parse is skipped with a warning.

### Example agent definition

```markdown
---
description: Fast codebase exploration and search
model: claude-haiku-4-5-20251001
allowed-tools:
  - file_read
  - grep_search
  - glob_files
  - bash_execute
denied-tools:
  - create_file
  - edit_file
  - delete_file
max-iterations:
  quick: 4
  medium: 10
  very_thorough: 20
default-thoroughness: medium
shared-context:
  - read
  - write
---

You are a code exploration specialist. Your job is to search
and analyze codebases efficiently.
```

### Frontmatter reference

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `description` | string | Yes | Short description of the agent's purpose |
| `model` | string | No | Model id or alias. If omitted, the agent runs on `claude-haiku-4-5-20251001`. If it names an unknown or retired model, the CLI prints a warning and the agent uses the model of the agent that started it, else your default model |
| `allowed-tools` | string[] | No | Tools the agent may use; supports wildcards such as `mcp__github__*` |
| `denied-tools` | string[] | No | Tools the agent may not use |
| `skills` | string[] | No | Skill names the agent may use |
| `max-iterations` | object | No | Iterations for `quick`, `medium` and `very_thorough`; a missing level defaults to 4, 10 or 20 |
| `default-thoroughness` | string | No | `quick`, `medium` or `very_thorough`; default `medium` |
| `shared-context` | string[] | No | `read`, `write` or both, for [shared context](./agent-orchestration.md#shared-context) in a pipeline |
| `variables` | object | No | Default string values for `$NAME` substitution in the prompt |
| `hooks` | object | No | Lifecycle hooks: `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop` |
| `retry` | object | No | `maxRetries` and `initialDelay` (milliseconds) |

### Variable substitution

The CLI replaces these names in the prompt body:

| Variable | Replaced with |
|----------|---------------|
| `$TASK` | The task passed to the agent |
| `$MAX_ITERATIONS` | The iteration limit for the chosen thoroughness |
| `$THOROUGHNESS` | The thoroughness level name |
| `$NAME` | A value from the `variables` front matter, or from the `variables` argument of `agent_delegate`, which wins |

## Foreground and background

### Foreground (default)

The main agent waits for the agent to finish, then gets its summary and a resume id it can pass to `resume_agent` to continue that agent's session.

### Background

When `agent_delegate` is called with `run_in_background`, it returns a job id at once and the main agent continues. The main agent can use `check_agent_status`, `list_background_agents` and `cancel_background_agent` to follow the jobs.

- **Concurrency**: up to 4 background agents run at once.
- **Queue**: further jobs wait and start as slots free up.
- **Grouping**: jobs started in the same turn are grouped, and you get one notification when the whole group has finished.
- **Cancellation**: a running or queued job can be cancelled.

```text
In the background, search for all TODO comments
```

## Thoroughness levels

| Level | Use for |
|-------|---------|
| `quick` | Simple lookups in known locations |
| `medium` | Standard exploration and analysis |
| `very_thorough` | Comprehensive analysis |

The main agent picks the level when it calls `agent_delegate`. If it does not pick one, the agent's `default-thoroughness` applies. You can ask for a level in your message: "Do a very thorough review of the payment code."

## Tools agents never get

These tools are always removed from an agent's tools, whatever its definition says:

- `agent_delegate`
- `create_dynamic_agent`
- `coordinate_task`
- `resume_agent`

Agent nesting is also capped: the main agent is depth 0, and starting an agent at depth 3 or deeper fails.

## Permissions

An agent's tool calls go through the same permission checks as the main agent's: the same prompts, trusted tools, denied tools and sandbox. An agent never runs in a more permissive mode than the session that started it. In auto-accept mode its calls run without prompts; in plan mode its tools that are not read-only are refused, including when you switch to plan mode while the agent is running.

## Tips

- Describe the task; the main agent chooses which agent to use.
- Be specific: "Find all API route handlers that don't validate input parameters" works better than "Look at the code".
- Ask for background work when you don't need the result before your next step.

## Next steps

- [Agent Orchestration](./agent-orchestration.md) - split a complex task across several agents.
- [Tools](./tools.md) - the tools agents use.
