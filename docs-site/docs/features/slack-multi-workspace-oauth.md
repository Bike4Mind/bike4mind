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

1. Slack shows its authorization page, with a warning that the app is "not approved by Slack". The install page explains this is normal for apps not listed in Slack's Marketplace.
2. Review the permissions requested.
3. Click **Allow**.

The install page recommends that a Slack workspace admin performs the installation.

### Step 3: Installation Complete

After authorization you are redirected to a page titled "Installation Complete!" (or "Successfully Reinstalled!" for a reinstall).

## Using the Bot

Add the bot to the channels where you want to use it. Slack sends an app mention only for a conversation the app is part of ([Slack: app_mention event](https://docs.slack.dev/reference/events/app_mention)).

Once it is in a channel, mention an agent to start chatting:

```text
@agent hello
```

In a channel the bot processes app mentions and messages that start with an agent name such as `@agent`. Direct messages to the bot are processed too. See the [Slack Commands Reference](./integrations/slack-commands.md).

## For Admins: Managing Workspaces

### Viewing Connected Workspaces

1. Open **Admin**, then **Platform > Slack workspaces**.
2. The table shows, for each workspace:
   - Workspace name
   - Team ID
   - App ID
   - Bot name
   - Installation date
   - Status (**Active** or **Inactive**)
   - Manifest status

### Deactivating a Workspace

1. Open **Admin**, then **Platform > Slack workspaces**.
2. Find the workspace in the table.
3. Open the row's **More actions** (...) menu and choose **Deactivate workspace**.
4. Pick or write a reason (it is not stored yet) and click **Deactivate workspace**.

Once deactivated:
- The bot stops replying in that workspace.
- You can reconnect the workspace by reinstalling it through OAuth.

### Reactivating a Workspace

1. Open the workspace's **More actions** (...) menu and choose **Reinstall in Slack**, or use `/integrations/slack/install?workspaceId=<id>`.
2. Complete the OAuth flow again.
3. The workspace is marked active again and its bot token is replaced with the new one.

## Troubleshooting

### Bot Not Responding

1. **Check workspace status**: In **Platform > Slack workspaces**, verify the workspace is **Active**.
2. **Verify the bot is in the channel**: Slack sends no mention event for a conversation the app is not part of.
3. **Check for mentions**: in channels, the bot responds to app mentions and to messages that start with an agent name.

### Reinstallation Required

If the bot token becomes invalid, for example because the app was reinstalled in Slack, reinstall through OAuth with **Reinstall in Slack**.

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
