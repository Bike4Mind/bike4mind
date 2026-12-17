---
title: Tool Definitions
description: Browse, search, edit, and manage AI tool definitions used by the platform
sidebar_position: 17
last_reviewed: 2026-12-16
tags: [admin, tools, definitions, ai]
---

# Tool Definitions

The **Tools** tab lists the AI tool definitions known to the platform and lets you override their descriptions and status. You open it from **AI > Tools** in the admin sidebar. A tool comes from code (built-in) or carries a database override. Below the tool list, the same tab has a **Platform connectors** section.

## Who can use it

Full administrators can use every action on this tab. A delegated administrator with `support:read` or `settings:manage` can open the tab and view tool details. **Edit tool**, **Revert to code defaults** and every platform connector change need `settings:manage`; without it the action is disabled, and hovering it shows "Missing permission: settings:manage". See [Delegated Admin Permissions](./delegated-permissions.md).

## What an override changes

An override is stored in the database and shown on this tab. The chat and agent tool runtime does not read overrides, so an edit or the **Enabled** switch changes what this tab shows, not which tools the AI is offered or how they are described to it. Tool calls do not update the usage counters described below.

## Interface Overview

The page header shows the title "Tools" with the number of tools that match the current filters, a help button and a **Refresh** button that reloads the tool list from the server.

## Filtering and Search

The filter bar sits above the table:

| Filter | Type | Description |
|--------|------|-------------|
| Search | Search box with debounce (300ms) | Searches by tool ID, name, description, short description or tags |
| Category | Filter chip | Filter by tool category (the categories of all known tools) |
| Status | Filter chip | Filter by Enabled or Disabled |

A filter chip applies as soon as you pick a value; the clear button on a set chip clears it. Changing any filter resets the pagination to page 1.

## Tools Table

Tools are sorted by category, then by name. Names and descriptions do not wrap: a long one is cut short with an ellipsis. On a narrow screen the table scrolls sideways inside its own frame instead of squeezing the columns. The table has the following columns:

| Column | Description |
|--------|-------------|
| Tool | Tool name, cut short with an ellipsis if it is long (hover it to see the full name). Up to 2 tags are shown below the name; additional tags display as a "+N" chip |
| Short description | One line; hover it to see the full text |
| Category | Tool category as a chip |
| Source | "DB" for a tool with a database override, "Code" for a built-in tool without one |
| Version | Override version ("v1", "v2", ...) or "-" for a tool without an override |
| Usage | The usage count stored on the tool's override; 0 for a tool without one |
| Success | Success rate from the stored counts as a percentage, or N/A when the usage count is 0 |
| Status | Status chip: Enabled or Disabled |

The row actions are in the "..." menu at the end of each row: **View details**, **Edit tool**, and, for a tool with a database override, **Revert to code defaults**.

If the list cannot load, the table shows "Could not load the tools." with a **Try again** button.

## Actions

### View Details

The details dialog, titled with the tool name, shows:

- **Tool ID** - the unique identifier (monospace font)
- **Category** - tool category
- **Tags** - all associated tags as chips, or "No tags"
- **Short description** - the UI-facing description
- **Full description** - the complete description in a scrollable pane
- **Source** - "Database override" or "Code"
- **Version** - version number, or "N/A" for a tool without an override
- **Status** - Enabled or Disabled
- **Usage count** - the stored usage count
- **Success rate** - percentage, or N/A when the usage count is 0
- **Last updated by** - editor name and time, shown only for a tool with an override

### Edit Tool

The "Edit tool" dialog names the tool at the top and allows modifying three fields:

| Field | Description | Limits |
|-------|-------------|--------|
| Short description (UI display) | Brief text for UI display | 10-500 characters |
| Full description (5-section template) | Detailed description; the placeholder shows the sections DATA TYPE, WHEN TO USE, WHEN NOT TO USE, RETURNS and EXAMPLE QUESTIONS | 50-10,000 characters |
| Enabled | Switch that sets the override's status to Enabled or Disabled | - |

Each description field shows its character count, but the dialog does not stop you saving outside the limits. The server enforces both length limits and rejects a save outside them with an error message, and the dialog stays open.

The save button is disabled until at least one field has been changed, and the dialog shows "No changes detected. Modify at least one field to enable saving." A banner shows the version that will be created ("Saving will create version 2" for an existing override, or "This will create the first override (v1) for this code-only tool" for a new override), and the save button repeats it: "Save changes (create v2)" or "Create override (v1)". Each save of an existing override increases its version by one.

### Revert to Code Defaults

For tools with database overrides, choose **Revert to code defaults** in the row's "..." menu. The confirmation dialog says it "Deletes the database override" for the tool, so the tool goes back to its code defaults, and that this cannot be undone. Confirming with **Revert to code defaults** marks the override as deleted; the tool then shows as "Code" again, with no version and a usage count of 0. If the revert fails, the dialog stays open so you can retry. A tool that exists only in the database cannot be reverted: the server rejects it because no code definition exists.

### Audit log

Saving an override and reverting one each record an entry in the admin audit log. A save entry lists the fields that changed, with their old and new values.

## Pagination

The table shows 50 tools per page by default. The table footer shows the range on the left (for example "1 to 50 of 120"), with a **Rows per page** select (25, 50 or 100) and Previous and Next arrow buttons on the right. The arrows are disabled at the first and last page.

## Empty State

When no tools match the current filters, the table shows "No tools match these filters" with a **Clear filters** button. When no tools are loaded at all, it shows "No tools are loaded" with a **Refresh** button.

## Platform connectors

The **Platform connectors** section lists MCP connectors added for the whole platform. Its description reads: "A platform connector appears in every user's Tools menu switched off, and nothing of it reaches a chat until that user turns it on." Use **Add connector** to add one; when none exist, the section shows "No platform connectors yet".

Each connector row has a "..." menu. Depending on the connector's state it offers **Review tools**, **Edit details**, **Refresh tools**, **Replace API key** (API-key connectors), **Turn off for all users** or **Turn on for all users**, and **Remove**.

While **Enable MCP Server** or **Enable Custom MCP Connectors** is off in Admin settings, users see no platform connectors, and connectors cannot be added, refreshed or given a new key.

## Best Practices

- **Review Before Editing** - use the details dialog to review the full tool definition before making changes in the edit dialog
- **Version Awareness** - each save of an override creates a new version; check the version shown before saving
- **Revert with Caution** - the confirmation dialog states that a revert cannot be undone

## Related Articles

- [Models](./models.md)
- [Agent Operations](./agent-operations.md)
- [System Prompts](./system-prompts.md)
