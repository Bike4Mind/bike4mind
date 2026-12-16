---
title: Slack Commands Reference
description: Reference for Bike4Mind slash commands and agent mention patterns in Slack
sidebar_position: 3
last_reviewed: 2026-12-16
tags: [slack, commands, agents, reference]
---

# Slack Commands Reference

This reference covers the slash commands and agent mention patterns in the Bike4Mind Slack integration.

## Slash Commands

The Slack app manifest registers four slash commands: `/notebook`, `/b4m`, `/channel` and `/paint`. Slack does not let slash commands be invoked in message threads ([Slack: implementing slash commands](https://docs.slack.dev/interactivity/implementing-slash-commands)).

### `/b4m`

| Command | Description |
|---|---|
| `/b4m help` | Show the `/b4m` commands |
| `/b4m search <query>` | Search your Slack messages (query up to 500 characters; you need to have authorized the app to search your messages, otherwise the bot tells you so) |
| `/b4m schedule` | Open the scheduler dialog |
| `/b4m schedule "message" tomorrow at 9am` | Schedule a message inline |
| `/b4m schedule list` | List the scheduled messages in this channel |
| `/b4m schedule cancel <id>` | Cancel a scheduled message |
| `/b4m remind check report tomorrow` | Set a Slack reminder (view and manage reminders in Slack's "Later" tab). If you have not authorized reminders, the bot asks you to re-link your Slack account |
| `/b4m config` | Send you a direct message with the current AI model, temperature, max tokens and the system prompt as an attached file |

### `/notebook`

| Command | Description |
|---|---|
| `/notebook help` | Show the notebook commands |
| `/notebook status` | Show your default notebook, auto-create setting, name prefix and linked Slack user |
| `/notebook list` | List your 10 most recent notebooks |
| `/notebook create [name]` | Create a notebook and set it as your default for Slack messages |
| `/notebook set <id>` | Set your default notebook by ID |
| `/notebook auto on` or `/notebook auto off` | Turn automatic notebook creation on or off (with no argument it toggles the setting) |
| `/notebook config` | Show the configuration commands |

### `/channel`

Only Bike4Mind admins can use `/channel`; other users see "You do not have permission to manage channels."

| Command | Description |
|---|---|
| `/channel create <name> [private]` | Create a channel; append `private` for a private channel |
| `/channel archive <channel_id>` | Archive a channel |
| `/channel rename <channel_id> <new_name>` | Rename a channel |
| `/channel topic <channel_id> <topic>` | Set a channel topic |
| `/channel purpose <channel_id> <purpose>` | Set a channel purpose |

### `/paint`

`/paint <prompt>` generates an image. Without a model in the prompt you pick a model from a picker. To skip the picker, write `with` or `using` followed by a model name, such as `/paint a cat with flux-pro`; the recognized names are `flux-ultra`, `flux-pro`, `flux`, `gpt-image` and `openai`. The models listed by `/paint` with no prompt are GPT-Image, Flux Pro and Flux Ultra.

## Agent Mentions

Start a message with an agent name, or mention the bot and then the agent name, to talk to an agent. In a channel, a message that starts with `@agent`, `@pm`, `@dev`, `@analyst` or `@researcher` is processed; in a direct message every message is processed. In a thread the agent reads the thread; outside a thread it reads the 20 most recent channel messages.

| Agent | Focus |
|---|---|
| `@agent` | General-purpose assistant |
| `@dev` | Technical assistant for development tasks, such as GitHub issues and technical discussions |
| `@pm` | Project management tasks, such as Jira tickets and epics and Confluence documentation |
| `@analyst` | Business and data analysis: reporting, insights and patterns in conversations |
| `@researcher` | Information gathering: searching documentation and compiling answers |

Agents take natural language, not fixed syntax. Examples:

```text
@agent please summarize this thread
@pm please create a Jira epic from this conversation
@dev please create a GitHub issue for the bug discussed
@analyst analyze this week's discussions
@researcher find all conversations about [topic]
@agent list files
@agent share my latest file
@agent generate an image of a sunset
```

Tips the bot's own help text gives: mention timeframes such as "last hour" or "yesterday", add a priority with P0 to P3, assign people by name, and say "with images" to include screenshots.

If you choose a **Custom Agent for @agent Command (Optional)** in the Slack Integration section of **Profile > Integrations**, `@agent` uses that agent. See [Slack AI Model Configuration](../slack-model-config.md).

## Confirmation Before Action

For Jira, Confluence and GitHub write actions such as creating, updating or deleting an item, the agent posts a preview with **Confirm** and **Cancel** buttons. The action runs only after the person who made the request clicks **Confirm**.

## Permissions

| Action | Requires |
|---|---|
| Use any agent | A Bike4Mind account with your Slack account linked; otherwise the bot replies with linking instructions |
| GitHub actions | GitHub connected in Bike4Mind |
| Jira and Confluence actions | Atlassian connected in Bike4Mind |
| `/channel` | Bike4Mind admin |

## Rate Limits

Slack allows about one message per second per channel through `chat.postMessage`, with short bursts allowed. When Slack answers with HTTP 429, its `Retry-After` header says how many seconds to wait. Bike4Mind's Slack client is configured to retry a failed Slack call up to 2 times.

## Related Documentation

- [Slack Integration Guide](./slack-integration.md) - Overview and getting started
- [Slack Admin Guide](./slack-admin-guide.md) - App setup and workspace management
- [External Integrations Overview](./index.md) - All integrations at a glance
