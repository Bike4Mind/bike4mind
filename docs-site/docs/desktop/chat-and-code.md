---
title: Chat and Code
description: Use Chat and Code conversations in Bike4Mind Desktop, with worktrees, slash commands, panes, and imports
sidebar_position: 4
last_reviewed: 2026-12-16
tags: [desktop, chat, code, git]
---

# Chat and Code

The conversations in the sidebar are either Chat or Code conversations. Use **Chat** (Cmd/Ctrl+1) for general work. Use **Code** (Cmd/Ctrl+2) to ground an agent in a project folder.

## Code sessions

A Code session shows a row of chips above the composer:

- **Project folder:** the folder the session works in. A new session shows **Choose a folder** until you pick one.
- **Git branch:** the branch the session starts from.
- **worktree:** whether the session gets its own Git worktree (see below).
- **Add a context folder:** more folders to share with the session.

The project folder, branch, and worktree are fixed once the conversation has a message or a tool run. You can add context folders at any time.

### Worktrees

Tick **worktree** to run the session on its own branch, in its own Git worktree, so it never changes your own checkout. To make this the default for new Code sessions, turn on **Worktree by default** in **Settings > Agents and code**.

- The session gets a branch named `b4m/<title>-<suffix>`, cut from the branch you picked.
- The worktree lives in `.b4m/worktrees`, in the folder that contains your repository's Git folder, with `/` in the branch name written as `+`. A `.gitignore` inside `.b4m` keeps it out of `git status`.
- While Git prepares it, the session shows **Preparing worktree...**.
- Worktrees need a Git repository. On a folder that is not one, the option is unavailable.

When you delete a session that has its own worktree, the confirmation offers **Also remove its worktree and branch**. Before you confirm, it lists what it discards and what it keeps: uncommitted files are discarded, and a branch with commits that are not pushed or merged is kept.

### Pull requests

When an agent finishes a change, select **Create PR** in the changes bar. **Settings > Agents and code > Pull request automations** sets which boxes on the pull request bar start ticked.

## Slash commands

Type `/` in the composer to see the commands.

| Command | What it does |
| --- | --- |
| `/clear` | Start fresh. The model stops seeing what came before; nothing is deleted. |
| `/compact [what to focus on]` | Summarise this conversation and carry only the summary forward. |
| `/pr <GitHub PR URL>` | Show a pull request above the composer and keep its status current. Code sessions only. |
| `/add-dir [path]` | Share another folder with this conversation. Bare, it opens the folder picker. |
| `/loop` | Run a prompt or skill repeatedly. See [Loops](./loops.md). |

## Working in a conversation

- **Queue a follow-up:** send while a reply is still streaming, and your message goes in at the next step, or when the reply ends.
- **Edit and resend** a prompt, or **Regenerate reply**, once the reply finishes.
- **Drafts are kept:** an unsent prompt survives quitting the app.
- **Find in conversation:** press Cmd/Ctrl+F.
- **Attach files,** including PDFs.
- **Dictate a message:** click the mic right of **+**, speak, then click **Insert text**. Your words go into the message box where the cursor is, and nothing is sent until you send it. Press Esc to cancel.

### Context and credits

The ring beside the composer shows how full the conversation's context is. Its tooltip shows your personal credit balance against your monthly plan allowance (an account without a monthly allowance sees the balance with no percentage) and, for models whose prompts Desktop caches, how long the cache stays warm. For an Ollama model, it says whether the model is loaded. For a model on this computer's Ollama that has no context size of its own, **Change context size** in the tooltip opens [Memory for local models](./local-models.md#memory-for-local-models). A second ring for credits appears when your balance runs low.

### Images

Right-click an image in a conversation, or focus it and press Shift+F10, to open its menu:

- **Copy image**, **Save image...**, and **Attach as context** for your next message.
- **Copy** with **Image**, **File path**, or **Markdown**.
- **Show in Finder** on macOS, **Show in File Explorer** on Windows, or **Show in folder** on Linux.

A remote image in a reply offers only **Copy > Markdown**. If you see "That image is no longer available.", paste or attach the original again.

### Suggested next prompt

**Settings > General > Suggest a next prompt** offers a prompt to send next. **Suggestion model** picks the model: **Automatic**, or a specific model from the list. A saved model that is no longer offered is marked **(unavailable)**; use **Refresh models** after changing your models.

## Panes

Open panes from the **Panes** menu in the conversation header, so you and the agent can work side by side:

- **Terminal:** a shell in the session's folder. Toggle it with Ctrl+\` on every platform.
- **Browser:** a browser the agent can use to preview and test what it builds.
- **iOS Simulator:** macOS only.
- **3D model:** listed in Code sessions that have a project folder.
- **Studio**.

An artifact in a reply opens beside the chat from its card's **Open beside the chat** button, or from the conversation's **...** menu. The artifact pane and the file pane take turns: opening one closes the other.

## Local history

Turn on **Settings > Data and privacy > Search message text** to index the messages of every chat on this computer, so sidebar search also finds words inside replies. It is off by default. Turning it off removes the indexed messages. To keep the pages a conversation visits in search too, turn on **Keep visited pages in search** in the browser pane's **...** menu (**Browser options**). To clear the index for the current account, select **Clear local history** in the same Settings section. This does not delete your conversations.

## Agents and orchestration

Turn on **Orchestrate** in the composer to let an agent start helper agents for parts of a task. Choose which models they may use under **Settings > Agents and code > Models for helper agents**. The **Agents** place (Cmd/Ctrl+5) shows every session waiting on you. To set helper models, approve model upgrades and limit what a run can spend, see [Helper agent models and budgets](./helper-agent-models.md).

## Work on another computer

Under **Settings > Connections**, enter a machine in **Add a machine** as a host, `user@host`, `user@host:port`, or an SSH config alias. Hosts in your `~/.ssh/config` are listed too. Desktop tests the connection, then saves it. To run sessions on a machine, Desktop asks before it copies the Bike4Mind host program and a Node runtime to `~/.b4m/host` there over SSH.

## Import from Claude

**Settings > Data and privacy > Import from Claude** brings in your history. Sign in first: imported sessions are saved with your account's other conversations on this computer.

- **Claude Code sessions:** turn on **Keep in sync** to mirror sessions from `~/.claude/projects` (choose another folder with **Change...**). Only sessions that Claude Code ran in its own worktrees (a project's `.claude/worktrees` folder) are imported. Choose **All projects** or **Only these projects**, and optionally **Include subagent sessions**. Continuing an imported session here stops syncing it.
- **Claude chats:** export your data from Claude, then choose **Import export...** and select the `.zip` (or the `conversations.json` inside it). **Watch a folder...** imports new exports saved there.

If an import fails, the page shows the error and a failed count. Imports are read-only: Claude Code's files and your claude.ai account are never changed.
