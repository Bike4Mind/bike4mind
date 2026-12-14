---
title: Approvals and the Sandbox
description: Choose how much a Bike4Mind Desktop agent can do on its own, set standing permission rules, and run commands in the macOS sandbox
sidebar_position: 5
tags: [desktop, permissions, security]
---

# Approvals and the Sandbox

Desktop agents read and edit files, run shell commands, and use tools on your computer. The approval mode decides which of those calls ask you first. Your own permission rules apply on top of it.

## Approval modes

Pick a mode from the mode pill in the composer:

| Mode | What it does |
| --- | --- |
| **Ask for approval** | Always ask before running a command or changing a file. |
| **Approve for me** | Runs everything except the always-ask list, repeated calls, leaving the sandbox, a signed-in site (once per site), and what your ask rules name. |
| **Full access** | Runs commands and edits without asking, except deletes that cannot be undone and the other actions that always ask, such as changes to protected settings. Commands can read any file on this computer and reach the internet. |

Things to know about the modes:

- **Approve for me** always asks before actions such as deleting outside your folders, `git clean`, publishing a package, a force-push, deleting a branch or tag on the remote, sending credentials off this computer, writing a `.env` file, printing the whole environment, merging a pull request, and deleting container volumes. It also asks about the same call made three times in a row, a command that needs to run outside the sandbox, and the first time a chat opens a site you are signed in to. The mode pill lists all of these.
- Commands run as you and are not confined to the folders you have shared; file edits are.
- Your own permission rules apply in every mode: deny rules block and ask rules ask.
- Deleting a conversation always asks, in every mode, because it cannot be undone.
- **Full access** lasts until you quit: a conversation left on it reopens on **Ask for approval**. A new conversation starts in the mode you picked last, except Full access, which is never carried over.
- A session an agent starts on its own never runs at Full access; it inherits at most Approve for me.

## Answering an approval card

When a call needs your approval, a card shows what the agent wants to do.

- **Allow once** runs this call. **Don't run** refuses it.
- The menu beside **Allow once** has more choices:
  - **Allow in this chat** covers the same kind of call for the rest of this conversation. It is kept with the conversation when you restart Desktop.
  - **Allow in this project** saves the rule for this project, when the project has its own rules.
  - **Always allow** saves the rule shown on the card to **Settings > Permissions**, so no session asks again.
- For a site you are signed in to, the second choice is **Always allow this site**, which saves a `BrowserSite(domain:<host>)` rule for that one site.
- An action that cannot be undone cannot be saved as a standing allow.

To keep a record, choose **Help > Export approval log...**.

## Standing permission rules

Open **Settings > Permissions** to add **Allow**, **Ask**, and **Deny** rules. Choose **Every project** or one project from the list. Rules use Claude Code syntax, for example:

```text
Bash(git status:*)
Read(~/notes/**)
WebFetch(domain:example.com)
BrowserSite(domain:example.com)
mcp__server__tool
```

`BrowserSite` is Desktop's own rule, for a site you are signed in to. When several rules match a call, deny wins over ask, and ask wins over allow.

### Rules from Claude Code

Desktop also reads your Claude Code permission settings and shows them under **Claude Code rules**, read-only. Turn off **Use them here** to stop using them. A project you have not trusted can add ask and deny rules, but not allow rules.

If Desktop cannot read a permission file, it refuses to run tools rather than ignore that file's restrictions. The error names the file: fix it, then retry.

### Capability ledger

**Settings > Permissions > Capability ledger** lists your local grants for files, tools, browser origins, imported identity, credit-spending actions, and model downloads, followed by recent audit events. Select **Revoke** to remove a grant.

## The macOS sandbox

On macOS, **Settings > Permissions > Run commands in a sandbox** has three choices:

- **Default (on in Approve for me):** on in Approve for me, off in the other modes.
- **On** or **Off:** applies in every mode.

Agent shell commands that do not need the network run in a macOS sandbox: they write only inside your shared folders and temp, cannot reach other computers directly or read credential folders, and Approve for me runs them without asking. Servers on this computer, such as a dev server or a local proxy, stay reachable. A command that needs more asks you first.

The sandbox is available on macOS only for now.
