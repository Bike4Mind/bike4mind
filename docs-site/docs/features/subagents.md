---
title: Subagents
description: Specialized AI agents for focused tasks like code exploration, planning, and review
sidebar_position: 8
last_reviewed: 2026-12-16
tags: [agents, subagents, automation, tasks]
---

# Subagents

Subagents are specialized AI agents that the B4M CLI runs for focused tasks. Each one has its own message history, model and tool set, so your main conversation gets a summary instead of the full exploration.

## Overview

The main agent delegates to a subagent with the `agent_delegate` tool. The CLI ships these built-in agents:

| Agent | Model | Purpose |
|-------|-------|---------|
| `explore` | `claude-haiku-4-5-20251001` | Fast codebase exploration and search |
| `plan` | `claude-opus-4-6` | Task breakdown and implementation planning |
| `review` | `claude-sonnet-5-5` | Code quality analysis and review |
| `test` | `claude-sonnet-5-5` | Run and analyze test suites, identify failures, suggest fixes |
| `general-purpose` | Your session's model | General-purpose agent for executing tasks with full tool access |
| `coordinator` | `claude-opus-4-6` | Decomposes complex tasks into subtasks with dependencies for parallel agent execution |

You can also define your own agents. See [Custom agents](#custom-agents).

## Why use subagents

- **Context management:** a subagent runs with its own message history, and the main agent receives a summary of the result.
- **Model choice:** each agent definition can name its own model.
- **Usage tracking:** subagent calls, tokens and credits are tracked separately in the session. See [Monitoring](#monitoring).

## Using subagents

### The `agent_delegate` tool

The main agent decides when to delegate. It calls `agent_delegate` with these parameters:

| Parameter | Required | Description |
|-----------|----------|-------------|
| `task` | Yes | What you want the agent to do |
| `agent` | Yes | Name of the agent to use |
| `thoroughness` | No | `quick`, `medium` or `very_thorough` |
| `variables` | No | Values for `$NAME` placeholders in the agent's system prompt |
| `run_in_background` | No | Run without blocking and return a job ID |
| `group_description` | No | Short description for a group of background agents |

```json
{
  "task": "Find all files that handle authentication",
  "agent": "explore",
  "thoroughness": "medium"
}
```

### Thoroughness levels

The thoroughness level selects how many iterations the agent may use. If you do not pass one, the agent's `default-thoroughness` applies (`medium` for every built-in agent).

| Agent | `quick` | `medium` | `very_thorough` |
|-------|---------|----------|-----------------|
| `explore` | 4 | 10 | 20 |
| `plan` | 6 | 14 | 24 |
| `review` | 6 | 16 | 30 |
| `test` | 4 | 10 | 16 |
| `general-purpose` | 6 | 16 | 30 |
| `coordinator` | 4 | 8 | 14 |

### Background agents

With `run_in_background`, `agent_delegate` returns a job ID immediately. The main agent then uses these tools:

- `check_agent_status` - get the result of a job
- `list_background_agents` - list background jobs
- `cancel_background_agent` - cancel a job

A foreground delegation returns the summary together with a resume id. The main agent can pass that id to `resume_agent` to continue the same subagent session.

## Built-in agents

### Explore

Searches and analyzes code. It cannot create, edit or delete files, and its prompt limits `bash_execute` to read-only commands.

**Tools:** `file_read`, `grep_search`, `glob_files`, `bash_execute`, `current_datetime`, `math_evaluate`

**Use cases:**
- Finding files by name or pattern
- Searching for code patterns
- Understanding code structure
- Locating specific functions or components

### Plan

Breaks down complex tasks into actionable steps. It uses the same tools as Explore and cannot create, edit or delete files.

### Review

Analyzes code quality. It cannot create, edit or delete files.

**Tools:** `file_read`, `grep_search`, `glob_files`, `bash_execute`, `current_datetime`

### Test

Runs tests and analyzes the results. It has file read access plus `bash_execute` for running tests, and cannot create, edit or delete files.

**Tools:** `bash_execute`, `file_read`, `grep_search`, `glob_files`, `current_datetime`

### General-purpose

Has no tool restrictions in its definition, so it can use any tool that subagents are allowed to use.

### Coordinator

Used for task decomposition. It reads the codebase, then uses `decompose_task` to split the work into subtasks that other agents execute.

## Custom agents

An agent is a Markdown file. The file name (without `.md`) is the agent name. The front matter configures the agent and the body is its system prompt.

### Where agents are loaded from

The CLI loads agents from these locations. When two agents share a name, the one from the higher-priority location wins.

| Priority | Location |
|----------|----------|
| 1 (highest) | `.claude/agents/` in the project |
| 2 | `.bike4mind/agents/` in the project |
| 3 | `~/.claude/agents/` |
| 4 | `~/.bike4mind/agents/` |
| 5 (lowest) | Built-in agents |

Project agents load only after you trust the project folder with `/trust folder`. After trusting a folder, restart `b4m` to load its agents.

### Example

```markdown
---
description: Finds where a feature is implemented
model: haiku
allowed-tools:
  - file_read
  - grep_search
  - glob_files
denied-tools:
  - bash_execute
max-iterations:
  quick: 3
  medium: 8
  very_thorough: 16
default-thoroughness: medium
---

You are a code search specialist. Task: $TASK

You have $MAX_ITERATIONS iterations (thoroughness: $THOROUGHNESS).
```

### Front matter

| Field | Description |
|-------|-------------|
| `description` | Required. Short description shown to the main agent |
| `model` | A model alias (such as `opus`, `sonnet`, `haiku`) or a full model ID. Without it, the agent inherits the model of the agent that started it through a skill, otherwise your session's model |
| `allowed-tools` | Tools the agent may use. If omitted, all tools are allowed except denied ones. Supports `*` wildcards, such as `mcp__github__*` |
| `denied-tools` | Tools the agent may not use. Denied tools take precedence over allowed tools |
| `skills` | Skills the agent may use |
| `max-iterations` | Iteration limits for `quick`, `medium` and `very_thorough` (defaults 4, 10 and 20) |
| `default-thoroughness` | `quick`, `medium` or `very_thorough` (default `medium`) |
| `variables` | Default values for `$NAME` placeholders in the system prompt |
| `hooks` | Lifecycle hooks: `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop` |
| `retry` | `maxRetries` (default 2) and `initialDelay` in milliseconds (default 1000) |
| `shared-context` | `read`, `write` or both, to access context shared between agents |

Use the B4M tool names (`file_read`, `grep_search`, `glob_files`, `bash_execute`, `create_file`, `edit_file`, `delete_file`) in `allowed-tools` and `denied-tools`.

The system prompt can use `$TASK` (the task text), `$MAX_ITERATIONS`, `$THOROUGHNESS`, and any variable from `variables` or the `variables` parameter of `agent_delegate`.

If a model alias is not recognized, or the model is retired, the CLI warns you and the agent uses the parent agent's model, or your session's default model.

### Slash commands

- `/agents` - list the available agents, grouped by built-in, global and project
- `/agents:new <name>` - create an agent file in `~/.claude/agents/`
- `/agents:reload` - reload agent definitions from disk

## Limits

- A subagent cannot call `agent_delegate`, `create_dynamic_agent`, `coordinate_task` or `resume_agent`.
- A spawn is blocked once its nesting depth reaches 3. The main agent is depth 0 and its subagents are depth 1.
- Subagent tool calls go through the same permission checks and sandbox as the main agent's.

## Best practices

### When to use subagents

Use subagents for:
- Extensive codebase searches
- Code structure analysis
- Task planning and breakdown
- Code quality reviews
- Focused, isolated work

Do not use subagents for:
- Simple file reads (use the direct tools)
- Tasks that need the context of the main conversation
- Changing files with `explore`, `plan`, `review` or `test`, which cannot edit files

### Thoroughness guidelines

- **quick**: fast lookup, fewest iterations
- **medium**: balanced exploration (default)
- **very_thorough**: comprehensive analysis, maximum iterations

## Monitoring

### Usage

The session records subagent usage separately from the main agent: the number of calls, tokens, and credits, with a breakdown per agent. Run `/usage` to see the **Spawned Agents (this session)** section.

### Debugging

Set `B4M_VERBOSE=1` to print debug logs to the console:

```bash
export B4M_VERBOSE=1
b4m
```

Debug logs are also written to a file under `~/.bike4mind/debug/`. Look for entries like:

```text
Spawning "explore" agent with <N> tools, thoroughness: medium, max iterations: 10
Agent "explore" completed in <N>ms, <N> iterations, <N> tokens
```

## Troubleshooting

### Agent not available

If `agent_delegate` fails with `agent_delegate: unknown agent "name". Available agents: ...`, check:
- The agent name matches the file name without `.md`
- The file is in one of the locations listed in [Where agents are loaded from](#where-agents-are-loaded-from)
- For a project agent, you ran `/trust folder` and restarted `b4m`
- You ran `/agents:reload` after adding the file

A file with invalid front matter is skipped with a "Failed to load agent" warning.

### Tool access issues

If a subagent can't use a tool:
- Check `allowed-tools` and `denied-tools` in the agent file
- Use B4M tool names such as `file_read`, not other tools' names

### Performance issues

If a subagent is too slow:
- Use `quick` thoroughness for simple tasks
- Check the `max-iterations` values in the agent file

## Related Features

- [Agents](./agents.md) - Custom AI assistants in the web app, which are a separate feature from CLI subagents
