---
title: Approvals and the Sandbox
description: Choose how much a Bike4Mind Desktop agent can do on its own, set standing permission rules, and run commands in the macOS sandbox
sidebar_position: 5
last_reviewed: 2026-12-16
tags: [desktop, permissions, security]
---

# Approvals and the Sandbox

Desktop agents read and edit files, run shell commands, and use tools on your computer. The approval mode decides which of those calls ask you first. Your own permission rules apply on top of it.

## Approval modes

Pick a mode from the mode pill in the composer:

| Mode | What it does |
| --- | --- |
| **Ask for approval** | Always ask before running a command or changing a file. |
| **Approve for me** | Runs commands and edits with prompts for the always-ask list, repeated calls, leaving the sandbox without a standing allow, a signed-in site (once per site), and what your ask rules name. |
| **Full access** | Runs commands and edits without asking, except deletes that cannot be undone and the other actions that always ask, such as changes to protected settings. Commands can read any file on this computer and reach the internet. |

Things to know about the modes:

- **Approve for me** always asks before actions such as deleting outside your folders, `git clean`, publishing a package, a force-push (unless you saved a rule for it), deleting a branch or tag on the remote, sending credentials off this computer, writing a `.env` file, printing the whole environment, merging a pull request (unless you asked for it or saved a rule for it, as below), and deleting container volumes. It also asks about the same call made three times in a row, a command that needs to run outside the sandbox, and the first time a chat opens a site you are signed in to. The mode pill lists all of these.
- In **Approve for me** and **Full access**, merging a pull request runs without asking when the message that started the reply says only that: "merge #12", or "merge it" for the pull request shown in the conversation, with nothing else but a short "thanks" or "LGTM". The message can also name several pull requests: "merge #12 and #13", or "merge #12, #13 and #14". It covers each pull request you name in the conversation's repository, once, when that merge is the only command Claude runs in that step and `gh` would act on the repository's `origin`. Deleting the branch as well needs the message to ask for it ("merge #12 and delete the branch"), and works for one pull request at a time. A new message ends the instruction, even while it waits for the reply to take it, so you can stop the merges that have not run yet. In a conversation an agent started, an instruction you type there counts in the same way; the task the agent wrote for it does not, and if that task never started there, nothing you send in that conversation counts. A suggested next prompt that you accept with Tab and send unedited does not count either. A message with a condition, a "don't", an exception ("but not #13") or a range ("#12 to #15"), a pull request you did not name, a pull request the conversation started tracking after your message, a remote or `gh` default changed after it, and text from a file, web page, tool result or another conversation still lead to a card.
- A permission rule you saved in the app that names the action itself, such as `Bash(gh pr merge:*)` or `Bash(git push --force:*)`, lets that action run without asking, in every mode. Other commands in the same call are decided as they would be on their own. A broader rule, such as `Bash(gh:*)`, and rules read from Claude Code settings files do not.
- **Approve for me** and **Full access** also ask when Desktop could not finish checking a command, even if a saved rule allows that command. That card can only be allowed once: an "Allow in this chat" answer does not cover it.
- Commands run as you and are not confined to the folders you have shared; file edits are.
- Your own permission rules apply in every mode: deny rules block and ask rules ask.
- When an agent deletes conversations, it always asks, in every mode, because that cannot be undone. No **Always allow** answer covers it.
- **Full access** lasts until you quit: a conversation left on it reopens on **Ask for approval**. A new conversation starts in the mode you picked last, except Full access, which is never carried over.
- A conversation an agent starts through its session tools begins in the same mode as the conversation that started it, never a wider one.

## Answering an approval card

When a call needs your approval, a card shows what the agent wants to do.

- **Allow in this chat** is the primary action on standard approval cards. Choose **Allow once** from the menu to run just this call, or **Don't run** to refuse it. Once-only calls, file edits, generations, and irreversible deletes have a one-time primary action.
- The menu beside the primary action shows the choices available for that call:
  - **Allow in this chat** covers the same kind of call for the rest of this conversation. It is kept with the conversation when you restart Desktop. On a card held by the always-ask list, it covers only the exact command or call shown.
  - **Allow in this project** saves the rule for every session in this project. It appears only on calls that can be saved that way.
  - **Always allow** saves the rule shown on the card to **Settings > Permissions** for use in any session.
- For a site you are signed in to, **Always allow** reads **Always allow this site** and saves a `BrowserSite(domain:<host>)` rule for that one site.
- **Always allow** on a card for a run outside the sandbox saves `OutsideSandbox` across chats and projects. It also covers shell scripts and Git hooks a chat wrote that such a run starts, when Desktop can read their contents and finds nothing in them that needs your approval. Other code a chat wrote, such as a script another interpreter runs, a configuration file a tool reads, or a script Desktop cannot read, still asks each time. Remove it in **Settings > Permissions > Desktop rules** to restore sandbox approval prompts.
- When an approval card shows an outbound shell write, **Always allow** can save `OutboundWrite` for outbound shell writes to any host or service, in every chat and project. **Approve for me** already allows routine outbound shell writes. Manage the saved rule in **Settings > Permissions > Desktop rules**.
- Other effects in a command still follow the chat's approval mode and may require approval.
- An irreversible action can only be allowed once.

To keep a record, choose **Help > Export approval log...**.

## Standing permission rules

Open **Settings > Permissions > Desktop rules** to add **Allow**, **Ask**, and **Deny** rules. Choose **Every project** or one project from the list. Rules use Claude Code syntax, for example:

```text
Bash(git status:*)
Read(~/notes/**)
WebFetch(domain:example.com)
BrowserSite(domain:example.com)
mcp__server__tool
```

`BrowserSite` is Desktop's own rule, for a site you are signed in to. When several rules match a call, deny wins over ask, and ask wins over allow.

### Rules from Claude Code

Desktop also reads your Claude Code permission settings and shows them under **Settings > Permissions > Claude Code**, read-only. Turn off **Use them here** to stop using them. A project you have not trusted can add ask and deny rules, but not allow rules.

While **Use them here** is on, Desktop refuses to run tools if it cannot read one of those files, rather than ignore that file's restrictions. The error names the file: fix it, then retry. The exception is a worktree session's read of the main checkout's file: if that cannot be read, it is skipped.

### Capability ledger

**Settings > Permissions > Activity** shows a **Capability ledger** that lists your local grants for files, tools, browser origins, imported identity, credit-spending actions, and model downloads, followed by recent audit events. Select **Revoke** to remove a grant.

## The sandbox

**Settings > Permissions > Run commands in a sandbox** has three choices:

- **Default (on in Approve for me):** on in Approve for me, off in the other modes.
- **On** or **Off:** applies in every mode.

Agent shell commands that do not need the network run in a sandbox (Seatbelt on macOS, bubblewrap on Linux): they write only inside your shared folders and temp, cannot reach other computers directly or read credential folders, and on macOS Approve for me runs them without asking. On Linux, a command whose writes Desktop cannot read still asks first. On macOS, servers on this computer, such as a dev server or a local proxy, stay reachable; on Linux the sandbox has a network of its own, so they do not. A command that needs more asks you first.

The choice is disabled on a computer where Desktop cannot sandbox commands, such as Windows or a Linux computer without bubblewrap.
