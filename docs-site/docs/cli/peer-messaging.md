---
title: Local session messaging
description: Let two interactive CLI sessions on the same machine find each other and exchange text messages with /peers.
sidebar_position: 16
last_reviewed: 2026-12-16
---

# Local session messaging

Peer messaging lets interactive `b4m` sessions on the same machine discover each other and send plain-text messages, without any server in between.

## Prerequisites

- macOS or Linux. On native Windows, `/peers on` fails with "Local peer messaging currently supports macOS and Linux."
- Two interactive CLI sessions in the same repository. Separate Git worktrees of one repository count as the same repository.

Peer messaging is off until you run `/peers on` in a session. It is available only in the interactive CLI.

## Send your first message

1. In the first terminal, run `/peers on api-worker`. In the second, run `/peers on client-worker`. The name is optional (it defaults to `CLI`) and can be up to 100 printable characters on one line.
2. Run `/peers list` to see the other sessions you can reach (up to 50). Each entry shows the session ID, its name, and whether it is ready (`presence.ready`) and what inbound policy it has (`presence.policy`).
3. Send a message with the session ID from the list. The session's name or a prefix of its ID also works when it matches exactly one of the listed sessions:

   ```text
   /peers send <session-id> The response field is now displayName.
   ```

4. The recipient prints a `[peers]` line when the message arrives. Run `/peers inbox` to see it. Incoming messages are held by default, so approve it with `/peers release <message-id>`. Release fails if the message has expired, the sender session is no longer connected, or the policy is `refuse`. The message runs when the recipient session is idle.
5. In the sender, check the outcome with `/peers status <session-id> <message-id>`. The recipient can answer with `/peers reply <received-message-id> <text>`.

`/peers on`, `off`, `accept`, `hold` and `refuse` print a one-line confirmation. The other `/peers` commands print their results as JSON; `/peers delete` prints a confirmation line before its JSON.

## Commands

| Command | What it does |
|---|---|
| `/peers on [name]` | Enables messaging for this session. Incoming messages start out held. |
| `/peers off` | Disables messaging and unregisters this session. |
| `/peers list` | Lists reachable sessions and their readiness. |
| `/peers send <session-id> <text>` | Sends a message. |
| `/peers reply <message-id> <text>` | Replies to a message you received. |
| `/peers inbox` | Lists received messages and receipts. |
| `/peers status <session-id> <message-id>` | Shows the receipt and correlated result of a message you sent. |
| `/peers cancel <session-id> <message-id>` | Withdraws a message that has not been delivered. |
| `/peers release <message-id>` | Approves one held incoming message. |
| `/peers delete <message-id>` | Removes the stored content of a message. This does not cancel remote work. |
| `/peers accept`, `/peers hold`, `/peers refuse` | Sets the inbound policy. |

## Inbound policy

The policy decides what happens when a message arrives.

| Policy | Behavior |
|---|---|
| `hold` (default) | Messages wait until you run `/peers release <message-id>`. Switching back to `hold` holds again the pending messages that were waiting to run. |
| `accept` | Pending and future messages may start idle model turns, which incur model usage. |
| `refuse` | Pending messages are rejected, and new ones are refused. |

## Agent tools

While messaging is on, the agent has three tools: `peer_list`, `peer_send` and `peer_status`. The agent cannot turn messaging on or change the inbound policy. `peer_list` and `peer_status` ask for permission like other tools, and you can trust them.

Every `peer_send` asks you for approval first, in every permission mode. The prompt names the recipient and shows the message text, and warns that it may start model usage in the recipient. Plan mode refuses `peer_send`. In a turn that was started by a peer message, the agent can only send back to that sender. Your own `/peers send` and `/peers reply` commands are not counted against the agent's per-turn send limit.

## Who can find whom

Sessions find each other only when all of these match:

- the same local user, since the registry lives in your home directory
- the same account on the same backend, or the same local-only identity if you are signed out
- the same repository (the Git common directory, or the folder itself outside Git)
- the same additional granted directories

If you change the account, model, API configuration, additional directories or conversation, messaging turns off and you run `/peers on` again. Pending messages are not replayed after that.

## What crosses the connection

The recipient receives the message text and finds your session's ID and name in the local registry. When the recipient's turn finishes, its final answer (cut to 12 KiB) goes back to the sender as the receipt's `result`, which `/peers status` shows.

Delivery to a recipient is paused outside normal permission mode, while its input box has text, while another turn is running, and while a dialog is open.

Connection details are stored in the `~/.bike4mind/peers` directory. The CLI creates its config and peer directories with `0700` permissions.

## Limits

| Limit | Value |
|---|---|
| Message size | 8 KiB of UTF-8 text |
| Pending messages per recipient | 20 |
| Agent sends per turn | 2 |
| Reply chain | 5 hops |
| Messages per sender | 10 per minute, per recipient |
| Pending message lifetime | 15 minutes |
| Returned result | 12 KiB |
| Receipt retention | 7 days |

## Message states

A receipt is in one of these states: `queued`, `held`, `delivered`, `completed`, `rejected`, `expired`, `cancelled`, `unknown`, `failed` or `stopped`.

`unknown` means the CLI cannot confirm what happened, for example after a disconnect. Check it with `/peers status` before you resend, so you do not run the same work twice.

## Not supported

- Native Windows.
- Delivery between machines.

## Next steps

- [CLI commands](./commands.md)
- [CLI tools](./tools.md)
- [Troubleshooting](./troubleshooting.md)
