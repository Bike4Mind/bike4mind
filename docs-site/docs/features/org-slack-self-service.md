---
title: Team Slack Integration
description: How team owners can connect their Slack workspace to Bike4Mind
sidebar_position: 11
tags: [slack, organization, integration]
---

# Team Slack Integration

Team owners and co-owners can connect their team's Slack workspace from the **Integrations** tab of the team page. Once connected, team members can link their personal Slack accounts from their profile.

## Connecting Your Workspace

### Prerequisites

- You must be the **team owner** (or a platform admin)

### Step 1: Open Integrations

1. Open the account menu in the sidebar and choose **Teams**
2. Click **Open** on your team
3. Click the **Integrations** tab and choose **Slack**

### Step 2: Connect Slack

1. Click **Connect Slack Workspace**
2. You are redirected to Slack's authorization page
3. Approve the authorization for your workspace
4. You are redirected back to the Integrations tab and see "Slack workspace connected successfully!"

Once connected, the card shows your workspace name, the install date, and a **Connected** status badge.

## Disconnecting Your Workspace

1. Go to your team's **Integrations** tab
2. Click **Disconnect**
3. Confirm the action in the **Disconnect Slack Workspace** dialog

After disconnecting, team members no longer receive Slack notifications from this team, and API posting and Slack app reading are turned off for every channel. Disconnecting does not remove members' personal Slack account links.

## Linking Personal Slack Accounts

After the team's workspace is connected, each team member can link their own Slack account:

1. Open your profile and select the **Integrations** tab
2. In the Slack section, click **Connect with Slack**
3. Authorize in Slack

Once linked, you can chat with AI directly from any Slack channel or DM.

## Limitations

- Each team can connect **one Slack workspace**
- Each Slack workspace can only be connected to **one team**
- Only the team **owner** can connect or disconnect the workspace (managers and members cannot; platform admins can)

## Troubleshooting

| Error | Meaning |
|-------|---------|
| "Slack authorization was denied." | You clicked Cancel on the Slack consent page. Try again and click Allow. |
| "Authorization expired. Please try again." | The connect link is valid for 10 minutes, and must be finished in the browser that started it. Start the flow again. |
| "This Slack workspace is already connected to another team." | The workspace is in use by a different team. Disconnect it there first. |
| "Slack integration is not configured. Please contact support." | The system Slack app is not set up. Contact support. |
| "Slack is temporarily unavailable. Please try again later." | Slack's token endpoint did not return a successful response. Try again later. |

---

## Related Features

- [Slack Multi-Workspace OAuth](./slack-multi-workspace-oauth.md) - Connect Slack workspaces to Bike4Mind
- [Slack AI Model Configuration](./slack-model-config.md) - Configure AI models per channel and org
- [GitHub Slack Notifications](./github-slack-notifications.md) - Get GitHub notifications in Slack
- [Teams](./organizations-teams.md) - Manage your team
