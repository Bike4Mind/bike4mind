---
title: Slack Admin Guide
description: Set up and manage the Bike4Mind Slack app for your workspace with manifest-based configuration
sidebar_position: 2
last_reviewed: 2026-12-16
tags: [slack, admin, setup, oauth, workspace]
---

# Slack Admin Guide

This guide covers setting up the Bike4Mind Slack app for your workspace, including app creation, OAuth installation, and workspace management.

**Target Audience:** Bike4Mind administrators who set up Slack

## Quick Setup Guide

Follow these four steps to get the Slack integration running:

1. **[Get Slack Config Token](#step-1-get-slack-config-token)** - Generate an app configuration token in Slack
2. **[Create Slack App](#step-2-create-slack-app)** - Use the Bike4Mind admin panel to create the app
3. **[Install to Workspace](#step-3-install-app-to-workspace)** - Complete OAuth installation
4. **[Add the Bot to Channels](#step-4-add-the-bot-to-channels)** - Add the bot to the channels where you want it

## Step 1: Get Slack Config Token

1. Go to [https://api.slack.com/apps](https://api.slack.com/apps).
2. Under **Your App Configuration Tokens**, below the list of apps, click **Generate Token**.
3. Copy the generated token.

:::warning Token Expiration
Slack states that each app configuration token expires 12 hours after it is generated. Use it right away in Step 2.
:::

## Step 2: Create Slack App

Bike4Mind creates the Slack app from a manifest, so you do not configure it by hand in Slack:

1. Open the admin console and go to **Platform > Slack workspaces**.
2. Click **Create Slack app**.
3. Fill in the form:
   - **App Name**: the bot name (defaults to your branding tag line, if one is set)
   - **Description**: a short description of the bot
   - **Background Color**: the app's background color (defaults to `#2c2d30`)
   - **Base URL**: your Bike4Mind URL (filled in from the page you are on)
   - **Slack Config Token**: the token from Step 1
   - **Workflow Steps**: a switch that enables custom Slack Workflow functions (requires a paid Slack plan)
4. Review the **Manifest Preview** on the right, then click **Create Slack App**.

You need the `settings:manage` admin permission to create an app.

**What happens:**
- Bike4Mind calls Slack's `apps.manifest.create` method with the manifest.
- The app is created with these settings:
  - OAuth scopes (bot and user)
  - Event subscriptions at `<base URL>/api/slack/events`
  - Slash commands `/notebook`, `/b4m`, `/channel` and `/paint`
  - Interactivity at `<base URL>/api/slack/interactive`
  - The Home tab and Messages tab of the app, and four global shortcuts (Create Notebook, View My Notebooks, Quick Ask followed by the app name, cut to 24 characters, Help)
  - With **Workflow Steps** on, three workflow functions: create a notebook, send a message and query
- The app ID, client ID, client secret, signing secret and verification token are saved, along with your config token for later manifest updates.

### Required Scopes

The manifest requests these bot scopes. Descriptions are Slack's own, from the [Slack scopes reference](https://docs.slack.dev/reference/scopes).

| Scope | Slack's description |
|---|---|
| `app_mentions:read` | View messages that directly mention your Slack app in conversations that the app is in |
| `channels:history` | View messages and other content in public channels that your Slack app has been added to |
| `channels:manage` | Manage public channels that your Slack app has been added to and create new ones |
| `channels:read` | View basic information about public channels in a workspace |
| `chat:write` | Send messages as your Slack app |
| `commands` | Add shortcuts and slash commands that people can use |
| `files:read` | View files shared in channels and conversations that your Slack app has been added to |
| `files:write` | Upload, edit, and delete files as your Slack app |
| `groups:history` | View messages and other content in private channels that your Slack app has been added to |
| `groups:read` | View basic information about private channels that your Slack app has been added to |
| `groups:write` | Manage private channels that your Slack app has been added to and create new ones |
| `im:history` | View messages and other content in direct messages that your Slack app has been added to |
| `im:read` | View basic information about direct messages that your Slack app has been added to |
| `im:write` | Start direct messages with people |
| `mpim:history` | View messages and other content in group direct messages that your Slack app has been added to |
| `mpim:read` | View basic information about group direct messages that your Slack app has been added to |
| `mpim:write` | Start group direct messages with people |
| `reactions:read` | View emoji reactions and their associated content in channels and conversations that your Slack app has been added to |
| `reactions:write` | Add and edit emoji reactions |
| `users:read` | View people in a workspace |
| `users:read.email` | View email addresses of people in a workspace |

It also requests these user scopes, granted by each person when they connect their own Slack account:

| User scope | Used for |
| --- | --- |
| `reminders:write` | Creating Slack reminders for the person |
| `search:read` | Searching the workspace's messages as the person |
| `channels:history`, `groups:history`, `im:history`, `mpim:history` | Reading messages and threads the person can see, when they ask the assistant about them |
| `users:read` | Finding people in the workspace |
| `chat:write` | Sending a message as the person, only after they confirm it |

People who connected before these scopes were added are asked to reconnect once.

The bot events it subscribes to are `app_home_opened`, `app_mention`, `reaction_added`, `message.channels`, `message.groups`, `message.im` and `message.mpim`, plus `function_executed` when **Workflow Steps** is on.

## Step 3: Install App to Workspace

After the app is created, it appears in the **Slack workspaces** table with **Not installed** in the **Installed** column.

1. Click **Install** next to the app. This opens the install page, which shows **Add to Slack**.
2. Click **Add to Slack**. Slack shows a warning that the app is "not approved by Slack"; the install page explains this is normal for apps that are not listed in Slack's Marketplace.
3. Review the permissions on Slack's consent screen and click **Allow**.
4. After the success page, the **Installed** column shows the install date and **Status** shows **Active**.

The install page recommends that a Slack workspace admin performs the installation.

:::tip Multi-Workspace Support
Bike4Mind supports installing Slack apps to multiple workspaces. See [Multi-Workspace OAuth](../slack-multi-workspace-oauth.md) for details.
:::

## Step 4: Add the Bot to Channels

The message-history scopes above cover public channels, private channels and group direct messages "that your Slack app has been added to", and Slack sends the app a mention event only when the app is part of the conversation ([Slack: app_mention event](https://docs.slack.dev/reference/events/app_mention)). So add the bot to each channel where you want it.

1. Add the bot to each channel where you want agents to respond.
2. Mention the bot or an agent in the channel to check that it replies.

Direct messages to the bot are processed without adding it to a channel.

## Workspace Management

### Viewing Connected Workspaces

Open the admin console and go to **Platform > Slack workspaces** to see a table with these columns:

- **Workspace**
- **Team ID**
- **App ID**
- **Bot name**
- **Installed** (install date, or **Not installed** with an **Install** button)
- **Status** (**Active** or **Inactive**)
- **Manifest** (see [Updating the App](#updating-the-app))

### Removing a Workspace

To disconnect a workspace:

1. Open the admin console and go to **Platform > Slack workspaces**.
2. Open the workspace's **More actions** (...) menu and choose **Deactivate workspace**.
3. Pick or write a reason (it is not sent to the server) and confirm.

:::warning Deactivating a Workspace
The bot stops replying in a deactivated workspace. The same menu has **Reinstall in Slack** and **Export channel history** for an installed workspace.
:::

### Updating the App

The **Manifest** column compares your Slack app with the manifest Bike4Mind expects:

| Status | Meaning | What to do |
|---|---|---|
| **Checking** | The status check is running | Wait |
| **Up to date** | The app matches the manifest | Nothing |
| **Update available** | The app differs from the manifest | Click the update icon (**Update manifest**) and confirm |
| **Reconnect needed** | No configuration token is stored, or Slack rejected the stored one | Click the icon (**Reconnect configuration token**) and paste a fresh token |
| **Check failed** | The check could not run | Hover the chip to see the message |

Slack's documentation says some manifest changes, such as adding scopes, only take effect for existing installs after workspaces reinstall the app ([Slack: configuring apps with app manifests](https://docs.slack.dev/app-manifests/configuring-apps-with-app-manifests)), so reinstall in a workspace when an update adds scopes.

## Configuration Storage

Slack app credentials and configuration are stored in the database: app ID, client ID, client secret, signing secret and verification token, the stored configuration token, and per workspace the team ID, bot user ID and bot token. The bot token, client ID and these secrets are excluded from queries unless code asks for them explicitly. The bot token, client secret, signing secret, verification token and configuration token are encrypted at rest.

:::danger Never Share Bot Tokens
Slack bot tokens begin with `xoxb-`. Never share them in public channels, commit them to code, or expose them in logs.
:::

## Permissions and Access

Creating a Slack app, updating or reconnecting a manifest, checking manifest status and starting an install all require the `settings:manage` admin permission.

## Known Limitations

- **Scope changes** - adding scopes to the manifest needs a reinstall in each workspace before the new scopes apply.
- **Rate limits** - Slack rate-limits its APIs. When a limit is exceeded, Slack returns HTTP 429 with a `Retry-After` header ([Slack: rate limits](https://docs.slack.dev/apis/web-api/rate-limits)).

## Error Handling

| Message | Cause | Recovery |
|---|---|---|
| "Configuration token expired or invalid. Generate a fresh app configuration token in Slack and try again." | Slack rejected the token you submitted | Generate a new token in Step 1 |
| "Configuration token expired or invalid. Reconnect with a fresh app configuration token." | Slack rejected the stored token | Use **Reconnect configuration token** |
| "Unable to reach the Slack API. Please try again." | Network error calling Slack | Retry |
| Installation Cancelled | You cancelled on Slack's consent screen | Start again from **Install** (or **Reinstall in Slack**) in **Platform > Slack workspaces** |
| Invalid Authorization Code | The code from Slack was invalid or expired | Start again from **Install** (or **Reinstall in Slack**) in **Platform > Slack workspaces** |

## Troubleshooting

For common issues, see the [Troubleshooting Guide](./troubleshooting.md#slack).

**Quick fixes:**

- **App creation fails** - make sure your config token has not expired
- **Bot does not respond after install** - check that the bot was added to the channel
- **Install fails** - the error page suggests you have admin permissions in your Slack workspace

## Related Documentation

- [Slack Integration Guide](./slack-integration.md) - End-user features and agents
- [Slack Commands Reference](./slack-commands.md) - All commands and mention patterns
- [Organization Slack Integration](../org-slack-self-service.md) - Self-service connection
- [Slack Multi-Workspace OAuth](../slack-multi-workspace-oauth.md) - Multi-workspace setup
- [Slack Model Configuration](../slack-model-config.md) - AI models per channel
