---
title: Jira Integration
description: Connect Jira to Bike4Mind for AI-powered issue management, sprint tracking, and real-time webhooks
sidebar_position: 1
last_reviewed: 2026-12-16
tags: [jira, atlassian, integration, oauth, webhooks]
---

# Jira Integration

Connect your Atlassian account to Bike4Mind and let AI agents manage Jira issues, track sprints, search with JQL, and receive real-time webhook notifications - all through natural conversation.

## Overview

With the Jira integration, you can:

- **Manage issues** - create, update, delete, search, transition, and assign issues
- **Bulk operations** - create up to 50 issues, or update labels on or transition up to 1,000 issues, in one call
- **Sprint management** - create, start, close sprints, and move issues between them
- **Board views** - browse Scrum and Kanban boards with configurable grouping
- **JQL search** - powerful Jira Query Language search from conversations
- **Issue links** - create dependencies, duplicates, and other relationships
- **Attachments** - upload, download, and manage issue attachments
- **Webhooks** - receive real-time notifications for issue, comment, and sprint events

## Getting Started

### Step 1: Connect Atlassian

Jira and Confluence share a single Atlassian OAuth connection:

1. Open the **Connections** page, go to its **Integrations** tab, and click **Connect** on the **Jira and Confluence** row. You can also open your profile, go to the **Integrations** tab, and click **Link** next to **Atlassian (Jira, Confluence)**.
2. You'll be redirected to Atlassian to authorize access
3. Review and approve the requested permissions
4. **Select your Atlassian site** (if you have access to multiple sites; a single site is selected for you)
5. You'll be redirected back to Bike4Mind with the connection complete

:::tip One Connection, Two Services
Connecting Atlassian grants access to both Jira and Confluence on your selected site. You don't need to connect them separately.
:::

### Step 2: Start Using Jira Tools

Once connected, AI agents can access your Jira data. Ask in a conversation:

- *"Search for open bugs in the MOBILE project"*
- *"Create a task for updating the API documentation"*
- *"Show me the current sprint for the frontend board"*
- *"Move PROJ-123 to In Progress"*

### Atlassian OAuth Flow

The connection follows a multi-step OAuth 2.0 flow:

1. **Connect** - Initiates OAuth with CSRF-protected state parameter
2. **Authorize** - Redirects to Atlassian for consent
3. **Callback** - Receives authorization code, exchanges for tokens
4. **Site Selection** - Choose which Atlassian site to connect (auto-selected if only one)
5. **Finalize** - Completes connection, enables MCP tools

:::info Token Management
Bike4Mind refreshes the access token when it is within 5 minutes of expiring. If Atlassian rejects the refresh token, the connection is marked as needing a reconnect: the Atlassian card in your profile **Integrations** tab then shows **Reconnect**.
:::

## Key Features

### Issue Management

| Action | What It Does | Example Prompt |
|---|---|---|
| Create issue | Create with summary, description, type, assignee, labels | *"Create a bug for the login crash on iOS"* |
| Bulk create | Create 1-50 issues/subtasks in one operation (the tool descriptions tell the agent to use it for 2 or more) | *"Create subtasks for each acceptance criteria"* |
| Update issue | Modify summary, description, labels | *"Add the 'backend' label to PROJ-123"* |
| Bulk update | Add, remove or set labels on 1-1,000 issues at once | *"Add 'sprint-15' label to all open issues"* |
| Search issues | JQL-powered search, up to 100 results per call | *"Find all P1 bugs assigned to me"* |
| Delete issue | Delete an issue. The tool's own warning says it cannot be undone. Jira does not delete an issue that has subtasks, and Bike4Mind does not set the `deleteSubtasks` option. | *"Delete PROJ-999"* |

### Sprint and Board Management

| Action | What It Does | Example Prompt |
|---|---|---|
| List boards | View all Scrum/Kanban boards | *"Show me all boards in the MOBILE project"* |
| List sprints | View sprints with state filtering | *"Show active sprints for board 42"* |
| Create sprint | Create a new sprint with goals and dates | *"Create a sprint called 'Sprint 16' for next iteration"* |
| Sprint issues | View all issues in a sprint with JQL filtering | *"Show me bugs in the current sprint"* |
| Move to sprint | Move up to 50 issues to a sprint | *"Move these 5 issues to Sprint 16"* |
| Board config | View columns with their WIP limits, the board filter and estimation settings | *"What's the board configuration?"* |

### Workflow Transitions

| Action | What It Does | Example Prompt |
|---|---|---|
| Get transitions | List available status transitions for an issue | *"What transitions are available for PROJ-123?"* |
| Transition issue | Change issue status with optional comment | *"Move PROJ-123 to Done with a comment"* |
| Bulk transition | Transition up to 1,000 issues at once | *"Close all resolved bugs in Sprint 15"* |

### Issue Links

| Action | What It Does |
|---|---|
| List link types | View available link types (Blocks, Duplicates, Relates to, etc.) |
| List issue links | See all links on an issue |
| Create link | Create a dependency between two issues |
| Create multiple links | Batch create up to 10 links |
| Delete link | Remove a link between issues |

## Webhooks

### Overview

Jira webhooks deliver real-time notifications when events happen in your Jira projects. Events are routed to Slack channels or DMs based on subscription preferences.

### Supported Events

Bike4Mind formats these events into a Slack message. Any other event Jira sends is posted with a generic format.

| Event | Description |
|---|---|
| `jira:issue_created` | New issue created |
| `jira:issue_updated` | Issue fields changed |
| `jira:issue_deleted` | Issue deleted |
| `comment_created` | New comment on an issue |
| `comment_updated` | Comment edited |
| `comment_deleted` | Comment deleted |
| `sprint_created` | New sprint created |
| `sprint_updated` | Sprint details changed |
| `sprint_started` | Sprint started |
| `sprint_closed` | Sprint completed |
| `sprint_deleted` | Sprint removed |

### Webhook Configuration

You create a webhook configuration for your Atlassian site (one per site), then register the URL and secret it returns as a webhook in Jira. Only the config's creator or a Bike4Mind admin can update or delete it:

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/webhooks/jira/config` | Create webhook config |
| `GET` | `/api/webhooks/jira/config` | Get config (secret masked) |
| `PUT` | `/api/webhooks/jira/config` | Update config |
| `DELETE` | `/api/webhooks/jira/config` | Delete config and subscriptions |

### Webhook Subscriptions

Individual users create their own subscriptions:

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/webhooks/jira/subscriptions` | List your subscriptions |
| `POST` | `/api/webhooks/jira/subscriptions` | Create a subscription |
| `PUT` | `/api/webhooks/jira/subscriptions/{id}` | Update a subscription |
| `DELETE` | `/api/webhooks/jira/subscriptions/{id}` | Delete a subscription |

Subscriptions support filters by project, priority, and issue type, with delivery to Slack channels or DMs.

Each event is delivered only to subscribers whose own Atlassian connection is to the same site and can see the event's issue, comment, project or board. A skipped delivery is recorded as `filtered`. Events not tied to an issue, project or board go only to the config's creator. If your Jira alerts stop, reconnect Atlassian and check that your Jira account can still open the issue.

### Secret Rotation

Rotate the webhook secret without downtime:

1. Send `PUT /api/webhooks/jira/config` with `rotateSecret: true`. The response shows the new secret once.
2. Both old and new secrets are accepted for **24 hours**
3. Update the secret in your Jira webhook configuration
4. After 24 hours, only the new secret is accepted

### Circuit Breaker

| Threshold | Behavior |
|---|---|
| **10 consecutive failed Slack deliveries** | Subscription auto-disabled |
| **Re-enable** | Update the subscription with `enabled: true` after investigating |

### Webhook Rate Limits

| Limit | Value |
|---|---|
| Incoming webhooks | 120 requests/minute per config |
| Window | 60-second sliding window |
| Payload size | 1 MB maximum (larger requests are rejected with `413`) |

:::warning Rate Limit Exceeded
When the rate limit is exceeded, webhooks are rejected with `429 Too Many Requests`.
:::

## Permissions and Scopes

The Atlassian OAuth integration requests these classic Jira scopes:

| Scope | Atlassian's description |
|---|---|
| `read:jira-work` | Read Jira project and issue data, search for issues and objects associated with issues like attachments and worklogs |
| `write:jira-work` | Create and edit issues in Jira, post comments as the user, create worklogs, and delete issues |
| `read:jira-user` | View user information in Jira that the user has access to, including usernames, email addresses, and avatars |
| `manage:jira-project` | Create and edit project settings and create new project-level objects (for example, versions and components) |
| `manage:jira-configuration` | Take Jira administration actions (for example, create projects and custom fields, view workflows, and manage issue link types) |
| `manage:jira-webhook` | Fetch, register, refresh, and delete dynamically declared Jira webhooks |

It also requests the granular and Jira Software scopes `read:project:jira`, `read:issue-details:jira`, `read:jql:jira`, `read:board-scope:jira-software`, `read:board-scope.admin:jira-software`, `write:board-scope:jira-software`, `read:sprint:jira-software` and `write:sprint:jira-software`, plus `offline_access`. Your own Jira permissions still apply.

## Rate Limits

When Atlassian rate limits a Jira request, it returns a `429` status with a `Retry-After` header.

:::info Atlassian Rate Limit Behavior
Bike4Mind retries a `429` once after the `Retry-After` delay (5 seconds if none is given, plus up to 1 second of jitter, capped at 10 seconds). If the retry is also limited, the error is returned to the conversation.
:::

## Known Limitations

- **Single site connection** - you can connect to one Atlassian site at a time. If your account has several sites, you pick one on the site selection page when you connect.
- **Bulk operations** - create supports 1-50 items, label update supports 1-1,000, transition supports 1-1,000
- **Attachment size** - the upload tool rejects files larger than 20 MB
- **Webhook payloads** - when a delivery fails, Bike4Mind stores a trimmed copy of the payload; issue descriptions and comment bodies are not kept

## Error Handling

When Atlassian rejects a request, the tool returns `Error: Jira API error (<status>): <response body>`, with the status Atlassian sent (for example `400`, `401`, `403` or `404`) and its response body. A `429` is retried once, as described under Rate Limits.

## Troubleshooting

For common issues, see the [Troubleshooting Guide](./troubleshooting.md#jira).

**Quick fixes:**

- **Jira API error (403)** - check your Jira project permissions for the project
- **Atlassian card shows Reconnect** - reconnect Atlassian in your profile **Integrations** tab
- **Webhook not delivering** - check that the webhook URL and secret are correctly configured in Jira

## Related Documentation

- [Jira MCP Tools Reference](./jira-mcp-tools.md) - All 40 tools with JQL reference
- [Confluence Integration](./confluence-integration.md) - Shared Atlassian OAuth
- [Troubleshooting](./troubleshooting.md) - Cross-integration troubleshooting guide
- [External Integrations Overview](./index.md) - All integrations at a glance
