---
title: Examples & Tutorials
description: Example prompts for common B4M CLI tasks, the tools the agent can use for them, and tips for writing prompts.
sidebar_position: 7
last_reviewed: 2026-12-16
---

# Examples & Tutorials

Example prompts you can type into an interactive `b4m` session, grouped by task.

The agent decides which tools to call and what to answer, so your session will not match these prompts word for word. The examples name the tools the agent has for each kind of task.

## Tools these examples use

| Tool | What it does |
| --- | --- |
| `bash_execute` | Runs a shell command. |
| `file_read`, `grep_search`, `glob_files` | Read a file, search file contents, and list files by pattern. |
| `create_file`, `edit_local_file`, `delete_file` | Create, edit and delete files. |
| `web_search`, `web_fetch` | Search the web and fetch a page. These run on the Bike4Mind server and are only offered when you are signed in. A call that reaches a paid provider is charged to your credits, or to your organization's credit pool when your account draws on one; when the credits cannot cover it, the call does not run and the agent tells you to add credits. |

In plan mode (Shift+Tab cycles normal, auto-accept and plan), the CLI refuses every tool that is not read-only, including `bash_execute`, `create_file`, `edit_local_file`, `delete_file` and tools you trusted earlier. The one exception is a write to the agent's plan file.

## Development workflows

### Code review

```text
> Review the changes in my current git diff
```

The agent can run `git diff` with `bash_execute` and comment on the result.

### Bug investigation

```text
> Help me debug why my tests are failing
```

The agent can run your test command with `bash_execute`, then read the failing code with `file_read`.

### Project setup

```text
> Set up a new TypeScript + React project with testing
```

The agent can run package-manager commands with `bash_execute` and write config files with `create_file`.

## Research and learning

### Technology research

```text
> Search for WebAssembly performance compared to JavaScript
```

The agent can use `web_search`, then `web_fetch` to read a result. Sign in first: when you are signed out, these tools are not offered. Searches and fetches can use credits.

### Learning new concepts

```text
> Explain React Server Components with a practical example
```

## Data analysis

### Log analysis

```text
> Analyze the error lines in ./logs/app.log
```

The agent can search the file with `grep_search` or `bash_execute`.

### Data transformation

```text
> Convert data.csv to JSON and calculate the average score per department
```

The agent can read the file with `file_read` and write the output with `create_file`.

## DevOps tasks

### Pre-deployment checks

```text
> Run the tests, the build, the type check and the linter, and tell me what fails
```

The agent can run each check with `bash_execute`.

## Content creation

### Documentation writing

```text
> Generate API documentation for src/routes/users.ts
```

### README generation

```text
> Generate a README for this TypeScript CLI project
```

The agent can read `package.json` and list `src/` before it writes the README.

## Automation

### Batch file operations

```text
> Rename all .jsx files under src to .tsx and add TypeScript types
```

### Git workflows

```text
> Create a feature branch, commit my changes, and push
```

## Tips for effective use

### 1. Be specific

Vague:

```text
> Help with code
```

Specific:

```text
> Review my TypeScript interface for user authentication and suggest improvements
```

### 2. Provide context

No context:

```text
> Fix the error
```

With context:

```text
> I'm getting "Cannot read property 'map' of undefined" in UserList.tsx line 42.
```

### 3. Break down complex tasks

Too broad:

```text
> Build a complete e-commerce website
```

Incremental:

```text
> Step 1: Create a product listing component with TypeScript
```

Then ask for the next step once the first is done.

### 4. Name a tool

You can ask for a specific tool by name:

```text
> Use grep_search to find all TODO comments in the codebase
```

### 5. Save important sessions

Save a session with `/save [name]` (without a name it keeps the session's current name; a session with no messages is not saved), and list and resume saved sessions with `/resume` (alias `/sessions`):

```text
/save migration-planning
/resume
```

## Next steps

- [Features Guide](./features.md) - Detailed feature documentation
- [Commands Reference](./commands.md) - All available commands
- [Advanced Usage](./advanced-usage.md) - Best practices and tips
- [Troubleshooting](./troubleshooting.md) - Common issues
