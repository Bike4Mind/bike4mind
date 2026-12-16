---
title: Slack Multi-Workspace OAuth
description: How to connect multiple Slack workspaces to Bike4Mind
sidebar_position: 10
last_reviewed: 2026-12-16
tags: [slack, oauth, integration, admin]
---

# Slack Multi-Workspace OAuth

Bike4Mind supports connecting multiple Slack workspaces through OAuth. Each workspace has its own bot token, so the Bike4Mind bot can respond to messages in any connected workspace.

## For Admins: Installing the Bot

Installing needs the `settings:manage` admin permission. First create the Slack app for the workspace; see the [Slack Admin Guide](./integrations/slack-admin-guide.md).

### Step 1: Start the Installation

1. Open **Admin**, then **Platform > Slack workspaces**.
2. Find the workspace that shows **Not installed** in the **Installed** column and click **Install**.
3. On the install page, click **Add to Slack**.

The install page is `/integrations/slack/install?workspaceId=<id>`. It needs the `workspaceId` and shows "Workspace ID is required. Please access this page from the admin panel." without it.

### Step 2: Authorize in Slack

1. Approve the install on Slack's authorization page. The install page notes that Slack shows a warning that the app is "not approved by Slack", which it calls normal for private apps not listed in Slack's public Marketplace, and that it is safe to click "Allow".

The install page recommends that a Slack workspace admin performs the installation.

### Step 3: Installation Complete

After authorization you are redirected to a page titled "Installation Complete!" (or "Successfully Reinstalled!" for a reinstall).

## Using the Bot

Add the bot to the channels where you want to use it. If the app is mentioned in a conversation it is not part of and is not invited to, Slack sends no event ([Slack: app_mention event](https://docs.slack.dev/reference/events/app_mention)).

Once it is in a channel, mention an agent to start chatting:

```text
@agent hello
```

In a channel the bot processes app mentions and messages that start with an agent name such as `@agent`. Direct messages to the bot are processed too. See the [Slack Commands Reference](./integrations/slack-commands.md).

## For Admins: Managing Workspaces

### Viewing Connected Workspaces

1. Open **Admin**, then **Platform > Slack workspaces**.
2. The table lists only active workspaces. For each one it shows:
   - Workspace
   - Team ID
   - App ID
   - Bot name
   - Installed (the installation date)
   - Status
   - Manifest (the app manifest status)

### Deactivating a Workspace

1. Open **Admin**, then **Platform > Slack workspaces**.
2. Find the workspace in the table.
3. Open the row's **More actions** (...) menu and choose **Deactivate workspace**.
4. Pick or write a reason and click **Deactivate workspace**. The reason is required by the dialog but is not sent to the server.

Once deactivated, the bot stops replying in that workspace, and the workspace no longer appears in the table.

## Troubleshooting

### Bot Not Responding

1. **Check workspace status**: In **Platform > Slack workspaces**, verify the workspace is listed. Deactivated workspaces are not shown.
2. **Verify the bot is in the channel**: Slack sends no mention event for a conversation the app is not part of and is not invited to.
3. **Check for mentions**: in channels, the bot responds to app mentions and to messages that start with an agent name.

### Reinstallation Required

For an active, installed workspace, open the row's **More actions** (...) menu and choose **Reinstall in Slack** to run the OAuth flow again. A completed reinstall stores the new bot token.

## Security Notes

- Each workspace has its own bot token.
- Bot tokens are encrypted at rest and are not returned by normal database queries.
- A deactivated workspace is no longer matched to incoming Slack events.
- The OAuth flow uses a signed state parameter bound to the browser that started the install, as protection against CSRF.

---

## Related Features

- [Organization Slack Integration](./org-slack-self-service.md) - Org-level Slack workspace setup
- [Slack AI Model Configuration](./slack-model-config.md) - Configure AI models per channel and org
- [GitHub Slack Notifications](./github-slack-notifications.md) - Get GitHub notifications in Slack
- [Organizations & Teams](./organizations-teams.md) - Manage your organization
