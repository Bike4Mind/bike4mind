---
title: Jira MCP Tools Reference
description: Complete reference for all 40 Jira MCP tools available in Bike4Mind for AI-powered project management
sidebar_position: 2
last_reviewed: 2026-12-16
tags: [jira, mcp, tools, reference, api, jql]
---

# Jira MCP Tools Reference

This reference documents all 40 Jira MCP tools available through the Bike4Mind Atlassian integration, organized by category.

Write tools (create, update, delete, comment, assign, transition, watcher, link, attachment and sprint-changing tools) show a preview first and run only after you confirm it.

## Issue Management (7 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `jira_get_issue` | Retrieve an issue by key (e.g., PROJ-123) with optional expanded fields | `issueKey`, `expand[]` |
| `jira_create_issue` | Create one issue with summary, description, type, assignee (account ID), labels and parent (for subtasks) | `projectKey`, `summary`, `issueTypeName`, `description`, `assignee`, `labels`, `parentKey` |
| `jira_bulk_create_issues` | Create 1-50 issues or subtasks in a single call (preferred when creating 2 or more) | `issues[]` (each with `projectKey`, `summary`, `issueTypeName`, etc.) |
| `jira_update_issue` | Update an existing issue's summary, description or labels (a non-empty `labels` list replaces the existing labels) | `issueKey`, `summary`, `description`, `labels[]` |
| `jira_bulk_update_issues` | Update labels on 1-1,000 issues at once (ADD/REMOVE/SET) | `issueIdsOrKeys[]`, `labels` (`values[]` and `action`) |
| `jira_search_issues` | Search issues using JQL with field selection (`maxResults` default 50, max 100) | `jql`, `maxResults`, `fields[]`, `expand[]` |
| `jira_delete_issue` | Delete an issue | `issueKey` |

:::danger Destructive Actions
`jira_delete_issue` permanently deletes an issue and cannot be undone. Bike4Mind does not ask Jira to delete subtasks, and Jira refuses to delete an issue that has subtasks unless the request asks for that ([Atlassian: Delete issue](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-delete)). Consider transitioning the issue to a closed status instead.
:::

## Projects and Configuration (4 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `jira_list_projects` | List accessible Jira projects, optionally filtered by name or key | `maxResults`, `query`, `expand` |
| `jira_get_project` | Get detailed project information | `projectKey`, `expand[]` |
| `jira_list_issue_types` | List available issue types for a project (Task, Epic, Subtask, etc.) | `projectKey` |
| `jira_list_project_members` | List all project members grouped by role with deduplication | `projectKey` |

## Workflow and Comments (5 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `jira_add_comment` | Add a comment to an issue | `issueKey`, `body` |
| `jira_get_transitions` | Get available workflow transitions for an issue | `issueKey` |
| `jira_update_issue_transition` | Execute a workflow transition to change issue status | `issueKey`, `transitionId`, `comment` |
| `jira_bulk_transition_issues` | Transition 1-1,000 issues to new statuses at once | `issues[]` (each with `issueIdOrKey`, `transitionId`) |
| `jira_assign_issue` | Assign an issue to a user | `issueKey`, `accountId` |

:::tip Transition Workflow
Always call `jira_get_transitions` first to get the available transition IDs, then use `jira_update_issue_transition` with the correct ID.
:::

## User Management (5 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `jira_get_current_user` | Get info about the authenticated Jira user | - |
| `jira_search_users` | Search for users by name, email, or username | `query`, `maxResults` |
| `jira_list_watchers` | Get all watchers for an issue | `issueKey` |
| `jira_add_watcher` | Add a user as watcher to an issue | `issueKey`, `userIdentifier` |
| `jira_remove_watcher` | Remove a watcher from an issue | `issueKey`, `userIdentifier` |

## Issue Links (5 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `jira_list_link_types` | List all available link types (Blocks, Duplicates, Relates to, etc.) | - |
| `jira_list_issue_links` | Get all links for a specific issue | `issueKey` |
| `jira_create_issue_link` | Create a link between two issues | `linkType`, `sourceIssue`, `targetIssue` |
| `jira_create_issue_links` | Create multiple links (max 10 per call) | `links[]` (each with `linkType`, `sourceIssue`, `targetIssue`) |
| `jira_delete_issue_link` | Delete a link between two issues | `sourceIssue`, `targetIssue`, `linkType` |

## Attachments (4 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `jira_list_attachments` | List all attachments on an issue | `issueKey` |
| `jira_upload_attachment` | Upload a file to an issue, up to 20 MB (supports Slack files, base64 content and a Bike4Mind file ID) | `issueKey`, `filename`, `content`, `slackFileUrl`, `fabFileId`, `mimeType` |
| `jira_download_attachment` | Download an attachment by ID (returns base64-encoded) | `attachmentId` |
| `jira_delete_attachment` | Delete an attachment from an issue | `attachmentId` |

:::tip Slack File Sharing
Use the `slackFileUrl` parameter to attach a file shared in Slack: when you confirm the upload, Bike4Mind downloads the file and attaches it to the Jira issue.
:::

## Agile / Boards (10 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `jira_list_boards` | List Jira boards visible to you, optionally filtered by type (`scrum`, `kanban` or `simple`); requires a Jira Software license | `projectKeyOrId`, `type`, `name`, `startAt`, `maxResults` |
| `jira_get_board` | Get details of a specific board | `boardId` |
| `jira_list_sprints` | List sprints with state filtering (`future`, `active`, `closed`, `future,active` or `active,closed`) | `boardId`, `state`, `startAt`, `maxResults` |
| `jira_get_sprint` | Get details of a specific sprint | `sprintId` |
| `jira_create_sprint` | Create a new sprint on a board (Jira creates it as a future sprint) | `name`, `boardId`, `goal`, `startDate`, `endDate` |
| `jira_update_sprint` | Update sprint name, goal, dates, or state (start/close) | `sprintId`, `name`, `goal`, `startDate`, `endDate`, `state` |
| `jira_get_sprint_issues` | Get all issues in a sprint with JQL filtering | `sprintId`, `jql`, `startAt`, `maxResults` |
| `jira_move_issues_to_sprint` | Move up to 50 issues to an open or active sprint | `sprintId`, `issues[]` |
| `jira_get_board_configuration` | Get board configuration (columns with their WIP limits, board filter and estimation settings) | `boardId` |
| `jira_get_board_issues` | Get issues on a board with JQL and grouping (`groupBy`: `status`, `assignee` or `epic`) | `boardId`, `jql`, `groupBy`, `startAt`, `maxResults` |

## JQL Quick Reference

JQL (Jira Query Language) is used with `jira_search_issues`, `jira_get_sprint_issues`, and `jira_get_board_issues`.

### Basic Syntax

```
field operator value [AND/OR field operator value]
```

### Common Queries

| Query | Description |
|---|---|
| `project = PROJ AND status = "In Progress"` | Issues in progress for a project |
| `assignee = currentUser() AND resolution = Unresolved` | Your unresolved issues |
| `priority = High AND created >= "-7d"` | High priority issues from the last 7 days |
| `labels in (bug, critical) AND status != Done` | Open issues with specific labels |
| `sprint in openSprints()` | Issues in any active sprint |
| `sprint = "Sprint 16" AND type = Bug` | Bugs in a specific sprint |
| `text ~ "login timeout"` | Full-text search across summary, description, environment, comments and custom text fields |
| `type = Epic AND status = "To Do"` | Unstarted epics |
| `parent = PROJ-100` | Child issues of a specific issue |
| `updated >= "-1d" ORDER BY updated DESC` | Issues updated in the last day |

### Operators

| Operator | Usage | Example |
|---|---|---|
| `=` | Exact match | `status = "Done"` |
| `!=` | Not equal | `status != "Done"` |
| `in` | In list | `priority in (High, Critical)` |
| `not in` | Not in list | `status not in (Done, Closed)` |
| `~` | Contains (text search) | `summary ~ "login"` |
| `>=`, `<=` | Comparison | `created >= "2024/01/01"` |
| `is EMPTY` | Field has no value | `assignee is EMPTY` |
| `is not EMPTY` | Field has a value | `labels is not EMPTY` |

### Functions

| Function | Description | Example |
|---|---|---|
| `currentUser()` | The authenticated user | `assignee = currentUser()` |
| `openSprints()` | All active sprints | `sprint in openSprints()` |
| `closedSprints()` | All completed sprints | `sprint in closedSprints()` |
| `now()` | Current date/time | `due <= now()` |

Dates in a query can be relative: `"-7d"` means 7 days ago, using `w`, `d`, `h` or `m` units ([Atlassian: JQL fields](https://support.atlassian.com/jira-software-cloud/docs/jql-fields/)).

## Permissions Required

All Jira tools require the Atlassian OAuth connection. The integration requests the scopes listed under Permissions and Scopes in [Jira Integration](./jira-integration.md#permissions-and-scopes). Your own Jira permissions still apply.

## Rate Limits

When Atlassian answers a request with `429`, Bike4Mind retries it once after the `Retry-After` delay (capped at 10 seconds) and then returns the error.

## Error Handling

When Jira answers with an error status, the tool returns the message `Error: Jira API error (<status>): <response body>` to the assistant. Fix the cause the response describes, for example an invalid JQL query, a wrong issue key or missing project permissions. If Atlassian access has expired, reconnect Atlassian in **Profile > Integrations**.

## Related Documentation

- [Jira Integration](./jira-integration.md) - Setup, features, and webhooks
- [Confluence MCP Tools Reference](./confluence-mcp-tools.md) - Confluence tools (shared Atlassian connection)
- [External Integrations Overview](./index.md) - All integrations at a glance
