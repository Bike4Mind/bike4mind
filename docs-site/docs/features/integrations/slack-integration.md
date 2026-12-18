---
title: Slack Integration
description: Use AI agents in Slack with agent mentions, thread context, and natural language commands for GitHub, Jira, and Confluence
sidebar_position: 1
last_reviewed: 2026-12-16
tags: [slack, integration, agents, ai]
---

# Slack Integration

Bring Bike4Mind's AI agents into your Slack workspace. Mention agents to ask questions, create issues, manage projects, and run workflows without leaving Slack.

## Overview

The Slack integration provides:

- **AI agents in channels** - agents with different focus areas
- **Thread context** - agents read the thread they are called from
- **Slash commands** - quick actions with `/b4m`, `/notebook`, `/channel` and `/paint`
- **Cross-integration actions** - work with GitHub, Jira and Confluence from Slack
- **Model configuration** - Slack workspace admins and owners can set the AI model defaults for the organization and per channel

## Available Agents

| Agent | Focus | Example |
|---|---|---|
| `@agent` | General-purpose assistant | `@agent please summarize this thread` |
| `@dev` | Technical assistant for development tasks, such as GitHub issues and technical discussions | `@dev please create a GitHub issue for the bug discussed` |
| `@pm` | Project management tasks, such as Jira tickets, epics and Confluence documentation | `@pm please create a Jira epic from this conversation` |
| `@analyst` | Business and data analysis: reporting and insights | `@analyst analyze this week's discussions` |
| `@researcher` | Information gathering: searching documentation and compiling answers | `@researcher find all conversations about [topic]` |

See the [Slack Commands Reference](./slack-commands.md) for how mentions are matched and for the slash commands.

## Getting Started

### Prerequisites

- A Bike4Mind account
- A Slack workspace with the Bike4Mind bot installed (see [Admin Guide](./slack-admin-guide.md))
- Optional: GitHub and Atlassian accounts connected in Bike4Mind, for GitHub, Jira and Confluence actions

### Step 1: Link Your Slack Account

1. Open **Profile** and go to the **Integrations** tab.
2. In **Slack Integration**, click **Connect with Slack**.
3. Approve the connection in Slack.

If the **Connect with Slack** button is not shown, ask an administrator to configure Slack OAuth.

If you message the bot before linking, it replies with these instructions.

When you ask to share a curated file, review the file and destination in the preview. Click **Confirm** to publish its download link in that conversation, or **Cancel** to discard it. Only the person who made the request can confirm or cancel; a click from anyone else is refused.

### Step 2: Start Using Agents

In any Slack channel the Bike4Mind bot has been added to:

```text
@agent What's the status of our deployment pipeline?
```

```text
@dev please create a GitHub issue for the timeout bug in the login flow
```

```text
@pm please create a Jira ticket for the feature request we just discussed
```

## Key Features

### Thread Context

When you write to an agent in a thread, it reads the thread. Outside a thread it reads the 20 most recent channel messages.

### Cross-Integration Actions

| Service | Requires |
|---|---|
| GitHub (issues, pull requests, code search, workflow runs) | GitHub connected |
| Jira (issues, sprints) | Atlassian connected |
| Confluence (pages, search) | Atlassian connected |

Write actions show a preview with **Confirm** and **Cancel** buttons before they run. See the [Slack Commands Reference](./slack-commands.md#confirmation-before-action).

### Push Notifications

Receive GitHub event notifications in Slack. See [GitHub Slack Notifications](../github-slack-notifications.md) for setup.

## Permissions and Scopes

The scopes the bot requests, with Slack's descriptions, are listed in the [Slack Admin Guide](./slack-admin-guide.md#required-scopes).

## Rate Limits

Slack documents about one `chat.postMessage` message per second per channel, with short bursts allowed. When a limit is exceeded Slack returns HTTP 429 with a `Retry-After` header giving the seconds to wait. Bike4Mind's Slack client is configured to retry a failed Slack call up to 2 times. See [Slack rate limits](https://docs.slack.dev/apis/web-api/rate-limits).

## Known Limitations

- **Bot must be in the channel** - the bot receives messages only in channels it has been added to, including private channels
- **File size** - files shared in Slack for analysis are limited to 50 MB, and images to 10 MB. Your account's own file-size and storage limits also apply
- **File type** - Slack attachments are accepted by filename extension: PDF, DOCX, XLS, XLSX, plain text (`.txt`, `.log`, `.sql`, `.ini`, `.env`, `.conf`, `.text`, `.mmd`, or no extension), Markdown (`.md`, `.mdx`), PNG, JPG (`.jpg`, `.jpeg`, `.jfif`, `.jpe`), WEBP and GIF. Other types, such as CSV and PPTX, are refused, as is an unrecognized or date-style extension (for example `Meeting notes 2026.09.07`); a message about the refused file is posted in the thread

## Error Handling

| Problem | Cause | Recovery |
|---|---|---|
| Bot does not respond | Bot not added to the channel | Add the bot to the channel |
| Bot replies that your account is not linked | Slack account not linked | Link it in **Profile > Integrations** |
| The agent says your Atlassian account is not connected | Atlassian is not linked | Connect it in **Profile > Integrations** |

## Troubleshooting

For common issues, see the [Troubleshooting Guide](./troubleshooting.md#slack).

## Related Documentation

- [Slack Admin Guide](./slack-admin-guide.md) - App setup and workspace management
- [Slack Commands Reference](./slack-commands.md) - All slash commands and mention patterns
- [Organization Slack Integration](../org-slack-self-service.md) - Self-service workspace connection
- [Slack Multi-Workspace OAuth](../slack-multi-workspace-oauth.md) - Multi-workspace setup
- [Slack Model Configuration](../slack-model-config.md) - Configure AI models per channel
- [GitHub Slack Notifications](../github-slack-notifications.md) - GitHub events in Slack DMs
