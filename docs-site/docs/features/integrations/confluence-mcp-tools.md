---
title: Confluence MCP Tools Reference
description: Complete reference for all 23 Confluence MCP tools available in Bike4Mind for AI-powered wiki management
sidebar_position: 2
last_reviewed: 2026-12-16
tags: [confluence, mcp, tools, reference, api, cql]
---

# Confluence MCP Tools Reference

This reference documents all 23 Confluence MCP tools available through the Bike4Mind Atlassian integration, organized by category.

The tools that change content (creating, updating and deleting pages; creating, replying to, updating and deleting comments; adding and removing restrictions; uploading and deleting attachments) show a preview first and run only after you confirm it.

## Pages (7 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `confluence_get_page` | Retrieve a page by ID, or by title within a space (title needs `spaceKey`) | `pageId`, `title`, `spaceKey`, `includeContent` (default true) |
| `confluence_create_page` | Create a new page; uses your personal space when `spaceId` is omitted | `spaceId`, `title`, `content`, `parentId`, `labels[]` |
| `confluence_update_page` | Replace the page content and optionally change the title (creates a new version) | `pageId`, `content` (required), `newTitle`, `currentTitle` (display only in the preview) |
| `confluence_delete_page` | Delete a page (plain delete, no `purge`) | `pageId` |
| `confluence_search` | Search content using CQL (Confluence Query Language); a query that does not look like CQL is searched as a page title | `query`, `spaceKey`, `limit` (1-25, default 10) |
| `confluence_list_pages` | List pages in a space or across all spaces | `spaceId`, `usePersonalSpace`, `limit` (1-250, default 25) |
| `confluence_get_page_children` | Retrieve child pages for a given page | `pageId`, `limit` (1-50, default 25) |

:::danger Destructive Action
`confluence_delete_page` sends a plain delete request without `purge`. Atlassian's REST API documentation says this moves the page to the trash, where it can be restored later. The tool's own description and confirmation preview still say the deletion cannot be undone, so treat it as permanent.
:::

## Spaces (3 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `confluence_list_spaces` | List available Confluence spaces | `limit` (1-50, default 20), `type` (`global` or `personal`), `expand` |
| `confluence_get_space` | Fetch space details by key | `spaceKey`, `expand` |
| `confluence_get_current_user` | Get authenticated user profile and personal space | - |

## Comments (6 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `confluence_create_comment` | Create a page-level or inline comment | `pageId`, `content`, `inlineOriginalSelection` |
| `confluence_reply_to_comment` | Reply to an existing comment (threaded discussion) | `pageId`, `parentCommentId`, `content` |
| `confluence_list_comments` | List comments on a page with threaded replies | `pageId`, `limit` (1-50, default 25), `start` |
| `confluence_get_comment` | Get details of a specific comment | `commentId` |
| `confluence_update_comment` | Update an existing comment (own comments only) | `commentId`, `content` |
| `confluence_delete_comment` | Delete a comment (own comments only) | `commentId` |

:::tip Inline Comments
Use the `inlineOriginalSelection` parameter in `confluence_create_comment` to create inline comments that annotate specific text on a page.
:::

## Restrictions (3 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `confluence_get_page_restrictions` | Get current view/edit restrictions on a page | `pageId` |
| `confluence_add_page_restriction` | Add view or edit restrictions for users/groups (supports bulk) | `pageId`, `operation`, `restrictionType`, `subject` or `restrictions[]` |
| `confluence_remove_page_restriction` | Remove restrictions from a page (supports bulk) | `pageId`, `operation`, `restrictionType`, `subject` or `restrictions[]` |

**Restriction operations:**

| Operation | Description |
|---|---|
| `read` | Controls who can view the page |
| `update` | Controls who can edit the page |

**Restriction types:**

| Type | Description |
|---|---|
| `user` | Restrict to specific user |
| `group` | Restrict to a group |

## Attachments (4 tools)

| Tool | Description | Key Parameters |
|---|---|---|
| `confluence_list_attachments` | List the attachments on a page | `pageId`, `limit` (default 50; values outside 1-100 are clamped to that range) |
| `confluence_upload_attachment` | Upload a file to a page, up to 25 MB (supports Slack files; adds the file to the page body) | `pageId`, `filename`, `content`, `slackFileUrl`, `mimeType`, `comment` |
| `confluence_download_attachment` | Download an attachment by ID (returns base64-encoded content) | `attachmentId` |
| `confluence_delete_attachment` | Delete an attachment from a page | `attachmentId` |

:::tip Embedding uploads in the page
After an upload, the tool appends the file to the page body: images as an image, other file types with a `view-file` macro. If that step fails, the file stays attached and the tool reports the failure.
:::

## CQL Quick Reference

CQL (Confluence Query Language) is used with `confluence_search`.

:::info How confluence_search reads a query
The tool treats a query as CQL only when it contains one of the lowercase words `type`, `space`, `text`, `title`, `created` or `modified` followed by `=` or `~`, with or without spaces in between. Any other query, such as `label = "architecture"` or `lastModified >= startOfMonth()` on its own, is searched as a page title. A CQL query without a `type =` clause gets `type=page` added, and `spaceKey` adds `space=<key>` when the query has no space clause. Start a query with `type = page AND` to use the other fields below.
:::

### Basic Syntax

A clause is a field, an operator and a value or function. Clauses combine with `AND`, `OR` and `NOT`, and parentheses set the order.

```text
field operator value [AND/OR field operator value]
```

### Common Queries

| Query | Description |
|---|---|
| `text ~ "deployment guide"` | Pages whose title, body or labels contain the text |
| `space = "ENG" AND type = page` | Pages in a specific space |
| `type = page AND label = "architecture"` | Pages with a specific label |
| `type = page AND creator = currentUser()` | Pages you created |
| `type = page AND lastModified >= startOfMonth()` | Pages modified since the start of this month |
| `type = page AND ancestor = 12345` | Pages under a specific page, at any depth |
| `title = "API Documentation"` | Exact title match |
| `title ~ "API"` | Title contains "API" |
| `space = "ENG" AND label in ("api", "docs")` | Pages in a space with either label |
| `type = page AND created >= now("-4w")` | Pages created in the last 4 weeks |

### Operators

| Operator | Usage | Example |
|---|---|---|
| `=` | Exact match | `space = "ENG"` |
| `!=` | Not equal | `type != "comment"` |
| `~` | Contains (text search) | `text ~ "authentication"` |
| `in` | In list | `label in ("api", "docs")` |
| `not in` | Not in list | `space not in ("ARCHIVE")` |
| `>=`, `<=` | Range comparison, on fields that support it such as dates | `lastModified >= startOfMonth()` |

### Fields

| Field | Description | Example |
|---|---|---|
| `text` | Full-text search across title, content body and labels | `text ~ "webhook"` |
| `title` | Page title | `title = "Meeting Notes"` |
| `space` | Space key | `space = "ENG"` |
| `type` | Content type (for example page, blogpost, comment, attachment) | `type = page` |
| `label` | Content labels | `label = "architecture"` |
| `creator` | Content creator | `creator = currentUser()` |
| `lastModified` | Last modification date | `lastModified >= startOfMonth()` |
| `created` | Creation date | `created >= startOfYear()` |
| `ancestor` | Ancestor page ID (all descendants of that page) | `ancestor = 12345` |
| `parent` | Direct parent page ID | `parent = 12345` |

### Functions

| Function | Description |
|---|---|
| `currentUser()` | The authenticated user |
| `now("-4w")` | Relative date (4 weeks ago), as in Atlassian's own example |
| `startOfMonth()`, `startOfYear()` | Start of the current month or year (Atlassian lists these for date fields) |

## Permissions Required

All Confluence tools require the Atlassian OAuth connection. The integration requests the scopes listed under Permissions and Scopes in [Confluence Integration](./confluence-integration.md#permissions-and-scopes). Your own Confluence permissions still apply.

## Rate Limits

When Atlassian answers a request with `429`, Bike4Mind retries it once and then returns the error. The retry waits for the `Retry-After` delay (5 seconds when Atlassian sends no usable delay), plus up to 1 second of random jitter, and never longer than 10 seconds in total. Attachment uploads and downloads are not retried. Uploads are limited to 25 MB per file.

## Error Handling

- A `401` or `403` response is returned as "Confluence API returned 401" (or 403) with Atlassian's message, and a note that the OAuth token may have expired and that you should confirm you can view the page or space. Reconnect Atlassian in your profile **Integrations** tab if the token expired.
- Any other error status is returned as "Confluence API Error", the status code, and Atlassian's message.
- `confluence_upload_attachment` and `confluence_download_attachment` report their own errors: "Confluence attachment upload error" or "Failed to download attachment", with the status code.
- A `403` when `confluence_create_comment` adds a page (footer) comment, or when `confluence_reply_to_comment` posts a reply, is returned as "Permission Denied (403). Check 'write:comment:confluence' scope." An inline comment (one with `inlineOriginalSelection`) gets the general "Confluence API returned 403" message instead.
- Updating or deleting a comment you did not write is refused with "Permission Denied: You can only update your own comments." (or "delete").
- A `429` response is retried once, as described under Rate Limits.

## Related Documentation

- [Confluence Integration](./confluence-integration.md) - Setup and getting started
- [Jira MCP Tools Reference](./jira-mcp-tools.md) - Jira tools (shared Atlassian connection)
- [External Integrations Overview](./index.md) - All integrations at a glance
