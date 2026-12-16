---
title: Confluence Integration
description: Connect Confluence to Bike4Mind for AI-powered page management, search, and collaboration
sidebar_position: 1
last_reviewed: 2026-12-16
tags: [confluence, atlassian, integration, wiki, pages]
---

# Confluence Integration

Connect your Atlassian account to Bike4Mind and let AI agents create, search, and manage Confluence pages, comments, and attachments - all through natural conversation.

## Overview

With the Confluence integration, you can:

- **Page management** - create, update, search, and delete pages
- **Search** - find content using CQL (Confluence Query Language)
- **Comments** - create, reply to, update, and delete page comments (including inline comments)
- **Restrictions** - view and manage page access restrictions for users and groups
- **Attachments** - upload, download, list, and delete attachments
- **Spaces** - browse and search across Confluence spaces

## Getting Started

### Step 1: Connect Atlassian

Confluence and Jira share a single Atlassian OAuth connection:

1. Open the **Integrations** page and click **Connect** on the **Jira and Confluence** row. You can also open your profile, go to the **Integrations** tab, and click **Link** next to **Atlassian (Jira, Confluence)**.
2. Authorize access on the Atlassian consent screen
3. Select your Atlassian site (if you have more than one; a single site is selected for you)
4. The connection is complete - both Jira and Confluence are now available

:::tip Already Connected Jira?
Jira and Confluence share one Atlassian connection, so there is no separate Confluence connect step.
:::

### Step 2: Start Using Confluence Tools

Once connected, ask AI agents about your Confluence content:

- *"Find our deployment runbook in Confluence"*
- *"Create a meeting notes page in the Engineering space"*
- *"Show me the child pages under Architecture"*
- *"Add a comment to the API documentation page"*

## Key Features

### Page Management

| Action | What It Does | Example Prompt |
|---|---|---|
| Get page | Retrieve a page by ID or search by title and space | *"Find the 'Sprint Retro' page in the TEAM space"* |
| Create page | Create a new page in a space with optional parent and labels | *"Create a meeting notes page in Engineering"* |
| Update page | Replace the page content (required) and optionally change the title | *"Update the deployment checklist with the new step"* |
| Delete page | Delete a page (see the note below) | *"Delete the outdated draft page"* |
| List pages | List pages in a space or across all spaces | *"Show all pages in the Architecture space"* |
| Get children | Retrieve child pages for a given page | *"What are the subpages under API Docs?"* |

:::warning Deleting a page
Bike4Mind sends a plain delete request with no `purge` option. Atlassian's REST API documentation says deleting a page this way moves it to the trash, where it can be restored later. Bike4Mind's own confirmation preview still warns that the action cannot be undone, so confirm a deletion only when you mean it.
:::

:::warning Confluence Storage Format
Page content is stored in Confluence Storage Format (XHTML-based). The create and update tools take the page body in this format.
:::

### Search (CQL)

Search Confluence with CQL (Confluence Query Language). The search tool treats a query as CQL only when it contains one of the lowercase words `type`, `space`, `text`, `title`, `created` or `modified` followed by `=` or `~` (spaces in between are allowed); any other query, such as `label = "architecture"` on its own, is turned into a page title search. A CQL query without a `type =` clause is limited to pages:

- *"Search for pages about authentication"*
- *"Find recently updated pages in the Engineering space"*
- *"Search for pages with the 'architecture' label"*

See the [Confluence MCP Tools Reference](./confluence-mcp-tools.md#cql-quick-reference) for CQL syntax.

### Comments

| Action | What It Does | Example Prompt |
|---|---|---|
| Create comment | Add a page-level or inline comment | *"Add a comment to the API docs about the new endpoint"* |
| Reply to comment | Create a threaded reply | *"Reply to the review comment about error handling"* |
| List comments | Show the comments on a page with threaded replies | *"Show comments on the deployment page"* |
| Update comment | Edit your own comment | *"Update my comment to include the fix details"* |
| Delete comment | Remove your own comment | *"Delete my draft comment"* |

:::info Comment Ownership
The update and delete comment tools are limited to comments you authored.
:::

### Page Restrictions

| Action | What It Does |
|---|---|
| Get restrictions | View current view/edit restrictions on a page |
| Add restrictions | Restrict view or edit access to specific users or groups (supports bulk) |
| Remove restrictions | Remove restrictions for users or groups (supports bulk) |

### Attachments

| Action | What It Does |
|---|---|
| List attachments | List the files attached to a page (50 by default, up to 100 per call) |
| Upload attachment | Upload a file (supports Slack files and base64 content). Images are embedded in the page body; other file types are added with a `view-file` macro |
| Download attachment | Download a file by ID (returns base64-encoded content) |
| Delete attachment | Remove a file from a page |

### Space Management

| Action | What It Does |
|---|---|
| List spaces | List available Confluence spaces (20 by default, up to 50 per call) |
| Get space | View space details by key |
| Personal space | Access your personal Confluence space |

## Permissions and Scopes

The Atlassian OAuth integration requests these classic Confluence scopes:

| Scope | Atlassian's description |
|---|---|
| `read:confluence-content.all` | Read all content, including content body |
| `write:confluence-content` | Permits the creation of pages, blogs, comments, and questions |
| `write:confluence-file` | Upload attachments |
| `search:confluence` | Search Confluence |
| `read:confluence-user` | View user information in Confluence that you have access to |

It also requests these granular scopes: `read:page:confluence`, `write:page:confluence`, `delete:page:confluence`, `read:space:confluence`, `write:space:confluence`, `read:comment:confluence`, `write:comment:confluence`, `read:attachment:confluence`, `write:attachment:confluence` and `delete:attachment:confluence`, plus `offline_access`. Your own Confluence permissions still apply.

## Rate Limits

Atlassian can rate limit Confluence API requests with a `429` status.

:::info Rate Limit Behavior
When a request gets a `429`, Bike4Mind retries it once after the `Retry-After` delay (5 seconds if none is given, plus up to 1 second of jitter, capped at 10 seconds). If the retry is also limited, the error is returned to the conversation. Attachment uploads and downloads are not retried.
:::

## Known Limitations

- **Single site** - connects to one Atlassian site at a time (shared with Jira)
- **Comment editing** - you can only edit/delete your own comments
- **Attachment size** - the upload tool rejects files larger than 25 MB
- **Page versioning** - updates always create a new version; AI cannot access or restore previous versions
- **Space creation** - creating new spaces is not supported through MCP tools

## Error Handling

When Atlassian rejects a request, the tool returns the error to the conversation:

- A `401` or `403` response produces "Confluence API returned 401" (or 403) followed by Atlassian's message and a note that the OAuth token may have expired and that you should confirm you have permission to view the page or space. If the token expired, reconnect Atlassian in your profile **Integrations** tab.
- Any other error status produces "Confluence API Error", the status code, and Atlassian's message.
- Attachment uploads and downloads report their own errors: "Confluence attachment upload error" or "Failed to download attachment", with the status code.
- A `403` while creating a comment produces "Permission Denied (403). Check 'write:comment:confluence' scope."
- A `429` response is retried once, as described under Rate Limits.

## Troubleshooting

For common issues, see the [Troubleshooting Guide](./troubleshooting.md#confluence).

**Quick fixes:**

- **Space with key "..." not found** - verify the space key is correct
- **Page with title "..." not found in space "..."** - make sure the title is exact; use the search tool to find the page
- **Permission Denied: You can only update your own comments.** - you can only update or delete comments you wrote
- **Confluence API returned 401** - reconnect Atlassian in your profile **Integrations** tab

## Related Documentation

- [Confluence MCP Tools Reference](./confluence-mcp-tools.md) - All 23 tools with CQL reference
- [Jira Integration](./jira-integration.md) - Shared Atlassian OAuth
- [Troubleshooting](./troubleshooting.md) - Cross-integration troubleshooting guide
- [External Integrations Overview](./index.md) - All integrations at a glance
