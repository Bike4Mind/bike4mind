---
title: Agent Orchestration
description: Turn on coordinator mode so the B4M CLI splits a complex task into a dependency graph of subtasks and runs independent ones in parallel
sidebar_position: 8
last_reviewed: 2026-12-16
---

# Agent Orchestration

In coordinator mode, the B4M CLI can split a complex task into a pipeline of subtasks, each handled by a built-in agent, and run the subtasks that do not depend on each other in parallel.

## Turn on coordinator mode

Coordinator mode is off by default. Set `enableCoordinatorMode` under `preferences` in `~/.bike4mind/config.json`, or in a project's `.bike4mind/config.json` or `.bike4mind/local.json` (project files apply only in a trusted folder). The `/config` editor also has a toggle for it:

```json
{
  "preferences": {
    "enableCoordinatorMode": true
  }
}
```

When it is on, the main agent gets the `coordinate_task` tool when a session starts, in interactive, headless (`-p`) and ACP sessions, alongside `agent_delegate`. When it is off, the tool is not offered and the main agent uses [agents](./subagents.md) through `agent_delegate` only.

## How it works

```text
1. You describe a complex task
   "Refactor the auth system and add tests"

2. The coordinator agent decomposes it by calling decompose_task
   -> explore-auth   (explore)
   -> explore-tests  (explore)
   -> plan-refactor  (plan)             depends on explore-auth, explore-tests
   -> implement      (general-purpose)  depends on plan-refactor
   -> review         (review)           depends on implement

3. The scheduler runs the graph level by level
   Level 0: explore-auth + explore-tests (in parallel)
   Level 1: plan-refactor
   Level 2: implement
   Level 3: review

4. The results come back to the main agent as one summary
```

## When the main agent uses it

The main agent decides when to call `coordinate_task`. The tool's description tells it to use the tool for complex, multi-step tasks, such as "refactor X", "add feature Y with tests and docs" or "investigate and fix Z", and not for simple single-step tasks, quick lookups, or work it can do directly. You can ask for it in your message:

```text
Coordinate this task: explore the authentication system,
plan a refactor to use JWT tokens, implement the changes,
and review the result
```

`coordinate_task` takes the task and an optional `thoroughness` (`quick`, `medium` or `very_thorough`, default `medium`). The same thoroughness applies to the coordinator and to every subtask agent.

## Task decomposition

The coordinator is the built-in `coordinator` agent. It can read and search the code (`file_read`, `grep_search`, `glob_files`, `bash_execute`, `current_datetime`), then calls the `decompose_task` tool with a list of subtasks. Each subtask has:

- `id`: a unique name, such as `explore-auth`
- `description`: what the subtask should do
- `agentType`: one of `explore`, `plan`, `general-purpose`, `review` or `test`
- `dependsOn`: the ids of subtasks that must finish first (default: none)

`decompose_task` checks the list against a Zod schema and rejects an empty list, a missing field, an unknown `agentType` and duplicate ids; the coordinator sees the error and can call it again. Only the first accepted decomposition is used.

The dependencies are checked when the pipeline is built. A dependency on an unknown id, a task that depends on itself, or a cycle fails the whole `coordinate_task` call with an error, and no subtask runs.

If the coordinator finishes without calling `decompose_task`, the tool returns the coordinator's own output instead. If the `coordinator` agent cannot be found, the tool fails with "coordinator agent not found".

### Agent types for subtasks

The tools below come from the built-in agent definitions. You can override any of them with your own agent file of the same name (see [Agents](./subagents.md#agent-definition-format)).

| Type | Model | Tools | Use for |
|------|-------|-------|---------|
| `explore` | `claude-haiku-4-5-20251001` | `file_read`, `grep_search`, `glob_files`, `bash_execute`, `current_datetime`, `math_evaluate`; file-writing tools denied | Finding files and patterns |
| `plan` | `claude-opus-4-6` | Same as `explore`; file-writing tools denied | Designing a solution |
| `general-purpose` | None set, so it inherits your session's model (see [Agents](./subagents.md#frontmatter-reference)) | Every tool except the ones always denied to agents | Writing code, editing files, running commands |
| `review` | `claude-sonnet-5-5` | `file_read`, `grep_search`, `glob_files`, `bash_execute`, `current_datetime`; file-writing tools denied | Reviewing code for bugs and quality |
| `test` | `claude-sonnet-5-5` | `bash_execute`, `file_read`, `grep_search`, `glob_files`, `current_datetime`; file-writing tools denied | Running tests |

### Dependency ordering

The scheduler sorts the subtasks into levels:

- Subtasks with no dependencies are in level 0. A subtask goes in the level after the last of its dependencies.
- All subtasks in a level run in parallel, and the next level starts when the whole level has finished.
- Each subtask receives the results of its direct dependencies in its task description, cut to 1,500 characters per dependency.

If the decomposition has only one subtask, the CLI runs it directly with no pipeline and no shared context.

## Shared context

Agents in a pipeline can pass findings to each other through a shared context store: a key-value store split into namespaces. An agent can write file paths or patterns it found, and a later agent can read them instead of searching again.

```text
explore-auth agent:
  -> finds the auth files
  -> shared_context_write: namespace "auth", key "files", value "src/auth/login.ts, src/auth/session.ts"

implement agent:
  -> shared_context_read: namespace "auth"
  -> gets the file paths without searching again
```

### Limits

| Limit | Value |
|-------|-------|
| Entries per namespace | 50; writing a new key to a full namespace fails |
| Namespaces | 20 |
| Value length | 2,000 characters; longer values are cut |
| Time to live | 30 minutes from the last write |

### Access

An agent declares its access in its front matter:

```yaml
shared-context:
  - read    # gets shared_context_read
  - write   # gets shared_context_write
```

The built-in `explore`, `plan` and `general-purpose` agents have read and write access. The built-in `review` and `test` agents have read access only. The shared context tools are added only when an agent runs inside a pipeline of two or more subtasks; a direct `agent_delegate` call does not get them.

## Failures

When a subtask fails:

- The failed subtask is marked `failed` with its error message.
- Every subtask that depends on it, directly or through other subtasks, is marked `cascade_failed` with `Blocked by failed dependency "<id>"`, and does not run.
- Subtasks that do not depend on it keep running.

```text
Example: explore-auth fails

Level 0: explore-auth (failed) | explore-tests (completed)
Level 1: plan-refactor (cascade_failed, blocked by explore-auth)
         test-results (completed, depends only on explore-tests)
Level 2: implement (cascade_failed, blocked by plan-refactor)
```

The summary then reports `PARTIAL FAILURE` instead of `SUCCESS`.

## Output

The main agent receives one summary with a section for completed subtasks (each result cut to 800 characters), failed subtasks with their errors, and cascade-failed subtasks.

## Limitations

- Agents cannot call `agent_delegate`, `create_dynamic_agent`, `coordinate_task` or `resume_agent`, so a subtask cannot start its own pipeline or delegate to other agents.
- Each `coordinate_task` call gets a new, empty shared context.
- The coordinator is one more agent run before any subtask starts.
- Each subtask runs as a separate agent with its own model calls.
- Subtask agents ask for permission like any other agent; see [Agents](./subagents.md#permissions).

## Next steps

- [Agents](./subagents.md) - the built-in agents and how to define your own.
- [Commands](./commands.md) - slash commands.
- [Tools](./tools.md) - the tools agents use.
