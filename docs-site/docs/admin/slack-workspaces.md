---
title: Slack Workspaces
description: Manage Slack workspace connections, bot installations, channel exports, and app manifest updates from the admin panel
sidebar_position: 26
last_reviewed: 2026-12-16
tags: [admin, slack, integrations, workspaces]
---

# Slack Workspaces

The **Slack workspaces** tab lists the active Slack workspaces connected to the platform through OAuth, plus Slack apps created here that are not installed yet. From this tab you create new Slack apps, install or reinstall bots, export channel message history, manage app manifests, and deactivate workspaces.

You need full admin access or the **Manage settings** admin permission (`settings:manage`) to load the list and to use every action on this tab.

## Workspace Table

The main view displays a table of the active workspaces. The page title shows their number in parentheses, and the table lists every one of them on a single page. A deactivated workspace is not listed. Click the **Workspace** column header to sort by name. On a narrow screen the table keeps its columns and scrolls sideways inside its own frame.

| Column | Description |
|--------|-------------|
| **Workspace** | The workspace name |
| **Team ID** | The Slack team identifier (monospace) |
| **App ID** | The Slack application identifier (monospace) |
| **Bot name** | The name of the installed bot |
| **Installed** | The date the bot was installed, or a "Not installed" chip with an **Install** button |
| **Status** | An "Active" (green) status chip |
| **Manifest** | Current manifest status with actionable indicators |

Hover over or focus a row to show its **More actions** (...) menu; on a touch screen the menu button is always shown. On an installed workspace the menu holds **Export channel history** and **Reinstall in Slack**; every row has **Deactivate workspace**.

When no workspaces are connected, an empty state explains that a workspace appears once someone installs the bot at `/integrations/slack/install`, with a **Create Slack app** button. While the list loads you see a loading indicator, and if it fails to load you see an error with a **Try again** button. **Refresh** reloads the list and keeps the current rows on screen while it does.

## Creating a Slack App

Click the **Create Slack app** button in the header to open the **Create Slack app from manifest** dialog. Fill in **App Name**, **Description**, **Background Color**, **Base URL** (prefilled with the current site) and **Slack Config Token**, choose whether to turn on **Workflow Steps** (on by default), review the **Manifest Preview**, and click **Create Slack App**. After successful creation, the workspace list refreshes and the new app shows "Not installed" until you install it.

If saving the new app fails after Slack has created it, the app stays in Slack and is not added to the list.

## Installing a Bot

For workspaces that show "Not installed", an **Install** button appears next to the chip in the Installed column. Clicking it navigates to `/integrations/slack/install?workspaceId={id}` to start the OAuth installation flow. On an installed workspace, **Reinstall in Slack** in the **More actions** menu opens the same address.

## Manifest Management

The manifest status of each workspace is checked when the list loads or refreshes, and again after you update a manifest or reconnect a token. The checks for all workspaces run in parallel.

| Manifest Status | Indicator | Action |
|----------------|-----------|--------|
| **Checking** | Grey "Checking" chip | Wait for check to complete |
| **Up to date** | Green "Up to date" chip | No action needed |
| **Update available** | Amber "Update available" chip | Click the update icon to review and apply changes |
| **Reconnect needed** | Red "Reconnect needed" chip | Click the reconnect icon to provide a new configuration token |
| **Check failed** | Grey "Check failed" chip with tooltip | Hover for error details |

"Reconnect needed" appears when no configuration token is stored for the app, or when Slack rejects the stored token as expired or invalid.

### Updating a Manifest

When a manifest update is available, clicking the update icon opens the **Update manifest** dialog, which shows:

- The workspace name being updated
- A scrollable **Changes to apply** list of the differences between the current and expected manifest (field name, current value, and new value)
- A note that the update changes scopes, events, commands, interactivity settings, and workflow steps but keeps the app's name, description, and color, and that a workflow already using a workflow step whose inputs changed needs that step re-added in Workflow Builder

### Reconnecting a Configuration Token

When the manifest status shows "Reconnect needed", clicking the reconnect icon opens the **Reconnect configuration token** dialog. The dialog explains how to generate a token under **Your App Configuration Tokens** at `api.slack.com/apps`. The token is checked against Slack before it is stored; a token Slack rejects shows an error in the dialog. Slack app configuration tokens expire 12 hours after they are generated.

## Channel Message Export

Open the **More actions** menu on an installed workspace and choose **Export channel history** to open the export dialog. The export runs either as an immediate download or as a background job.

### Export Configuration

| Field | Description |
|-------|-------------|
| **Channel ID** | Required. The Slack channel ID to export (e.g., `C01234ABCDE`). A **Check** button validates the channel before export. |
| **Export format** | JSON (structured data), CSV (spreadsheet), or Markdown (readable) |
| **Date range** | Optional date filtering with preset chips and **Start date** and **End date** pickers. Dates are UTC days: the export starts at the beginning of **Start date** and stops at the beginning of **End date**, so messages posted on **End date** itself are not included. |
| **Include thread replies** | Checkbox to include threaded message replies (on by default) |
| **Include user names (resolves user IDs)** | Checkbox to resolve user IDs to names (on by default) |
| **Background export** | Switch for background processing of large channels (up to 15 minutes); off by default |

### Date Range Presets

| Preset | Description |
|--------|-------------|
| **Last 7 days** | Start date 7 days before today, End date today |
| **Last 30 days** | Start date 30 days before today, End date today |
| **This month** | Start date the first day of the current month, End date today |
| **Last month** | Start date the first day and End date the last day of the previous month |
| **All time** | No date filtering (clears both start and end) |

The month presets work out the month in your browser's time zone and then take the UTC date, so east of UTC their dates can land one day earlier.

A warning is displayed when no date filter is set, advising that exports without date filters may time out on large channels.

### Channel Pre-Validation

After entering a channel ID, click **Check** to validate the channel before exporting. The result shows:

- The channel name, with a "Private" chip for a private channel
- An "Archived" chip if the channel is archived
- Estimated message count ("Unknown" when it cannot be estimated)
- Member count
- The date of the first message, when known
- A warning, when the check returns one

If the estimated message count is above 10,000 and no date filter is set, the **Last 30 days** preset is applied automatically.

The bot must be a member of the target channel. The dialog tells you to invite it by typing `/invite @BotName` in the channel in Slack; for a private channel you need permission to invite bots.

### Immediate Export

With **Background export** off, click **Export** and the file downloads when the export finishes. If the export is partial, a warning tells you how many warnings occurred and to check the exported file for details. An immediate export stops with an error once the channel reaches 50,000 messages in the chosen range; narrow the date range and export in batches.

### Background Export

With **Background export** on, click **Start export** and the export runs in the background with progress shown in the dialog. You can have one background export in progress at a time; starting another while one runs shows an error. While the export is running, the dialog stays open until it finishes or you cancel it.

| Dialog status | Description |
|---------------|-------------|
| **Starting...** | The job is queued |
| **Exporting...** | Export is in progress with a progress bar and message count |
| **Export complete** | The message count, file size, a **Download export** button and the link's expiry time are shown |
| **Export failed** | The error message is shown |
| **Export cancelled** | The export was cancelled |

Progress is polled every 2 seconds. To stop a running background export, click **Cancel export**, pick or write a reason in the confirmation dialog, and confirm. The reason is not sent to the server. The download link of a completed export expires one hour after the export finishes, and the dialog shows the expiry time.

### Export Error Handling

When an immediate export fails, the error message names the cause, with a suggestion such as turning on **Background export** or narrowing the date range, for gateway timeouts (504), request timeouts (408), payload-too-large errors (413), and HTML error pages from the server.

## Deactivating a Workspace

Open the **More actions** menu on a workspace and choose **Deactivate workspace**. A confirmation dialog asks you to pick or write a reason before you confirm. The reason is not sent to the server. Deactivating a workspace stops the bot from responding to messages in that workspace, and the workspace leaves the list. This tab has no action that reactivates a deactivated workspace.

## Audit log

These actions are recorded in the admin audit log: creating a Slack app, updating a manifest, reconnecting a configuration token, each channel export (immediate or background), and deactivating a workspace.

## Best Practices

- Validate a channel with the **Check** button before exporting, especially for large channels.
- Use date range filters for channels with more than 10,000 messages to avoid timeouts.
- Turn on **Background export** for large channels rather than relying on immediate downloads.
- Keep app manifests up to date by applying updates when the "Update available" indicator appears.
- Generate a new configuration token when the "Reconnect needed" status appears.

---

## Related Articles

- [Metrics](./metrics.md) - Slack Metrics analytics
- [Admin Dashboard Overview](./overview.md) - Navigation and layout
