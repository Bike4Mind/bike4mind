---
title: GitHub Slack Notifications
description: Get GitHub activity notifications delivered as Slack DMs
sidebar_position: 13
tags: [github, slack, notifications, integration, webhooks]
---

# GitHub Slack Notifications

Get notified in Slack when important things happen on your GitHub repositories - PR reviews, CI failures, @mentions, push commits, and more. Notifications are delivered as Slack messages from the Bike4Mind bot, as a DM unless you set a channel.

## What You'll Get

### Pull Request Notifications

| Notification      | When It Triggers                       | Who Gets Notified           |
| ----------------- | -------------------------------------- | --------------------------- |
| PR Opened         | A new pull request is opened           | Requested reviewers         |
| Review Requested  | Your review is requested on a PR       | The requested reviewer      |
| PR Approved       | Your pull request is approved          | PR author                   |
| Changes Requested | A reviewer requests changes on your PR | PR author                   |
| PR Merged         | Your pull request is merged by someone else | PR author              |
| PR Review Comment | Someone comments on your PR's code     | PR author (and @mentioned users, who receive it as an @Mention) |

### CI/CD Notifications

| Notification | When It Triggers                            | Who Gets Notified           |
| ------------ | ------------------------------------------- | --------------------------- |
| CI Failed    | A GitHub Actions workflow fails             | The person who triggered it |
| CI Passed    | A GitHub Actions workflow succeeds (off by default) | The person who triggered it |

### Code & Issue Notifications

| Notification   | When It Triggers                                                        | Who Gets Notified                           |
| -------------- | ----------------------------------------------------------------------- | ------------------------------------------- |
| Push Commits   | Commits pushed to protected branches (main, master, develop, release/*) | Subscribers (except the pusher)             |
| Issue Opened   | A new issue is opened                                                   | Assignees + subscribers (except the author) |
| Issue Closed   | An issue is closed                                                      | Issue author (if closed by someone else)    |
| Issue Assigned | You're assigned to an issue                                             | The assignee                                |
| @Mentions      | Someone @mentions you in a comment                                      | The mentioned user                          |

:::note Push, issue and review-comment notifications
Push Commits, Issue Opened, Issue Closed, Issue Assigned and PR Review Comment have no toggle in your notification settings. You receive them whenever you are a target, notifications are enabled, and you have an active subscription to the organization.
:::

---

## For Organization Admins

Organization admins configure a single webhook URL that covers the entire team. Team members then subscribe individually.

### Step 1: Create the Organization Webhook

1. Go to your **Organization** page in Bike4Mind
2. Open the **Integrations** tab and pick **Webhooks**
3. Under **Select Events to Subscribe**, click the events you want (or leave all unselected for all events), then click **Create Webhook Configuration**
4. You'll see:
   - **Webhook URL** - Copy this to add to GitHub
   - **Secret** - Shown once when created. Copy and save it securely.

:::caution Save Your Secret
The webhook secret is only displayed once when created. If you lose it, you'll need to rotate (regenerate) it from the Webhooks section of the Integrations tab.
:::

### Step 2: Add the Webhook to GitHub

Add the webhook at the **GitHub organization level**. GitHub requires an organization owner to create organization webhooks ([GitHub: Creating webhooks](https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks)):

1. Go to your GitHub organization **Settings** > **Webhooks** > **Add webhook**
2. Configure the webhook:
   - **Payload URL**: Paste the webhook URL from Step 1
   - **Content type**: Select `application/json`
   - **Secret**: Paste the secret from Step 1
3. Under **Which events would you like to trigger this webhook?**, select **Let me select individual events** and choose the events below (GitHub event names; see [GitHub's event reference](https://docs.github.com/en/webhooks/webhook-events-and-payloads)):
   - `pull_request` - PR opened, merged, review requested
   - `pull_request_review` - Approvals, changes requested
   - `pull_request_review_comment` - Code review comments
   - `issues` - Issue opened, closed, assigned
   - `issue_comment` - @mentions in issue and PR comments
   - `push` - Commits pushed to branches
   - `workflow_run` - CI/CD pass/fail notifications
4. Click **Add webhook**

GitHub sends a `ping` event when the webhook is created ([GitHub: Creating webhooks](https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks)).

### Step 3: Verify the Webhook

After adding the webhook to GitHub:

1. Return to your Bike4Mind **Organization** > **Integrations** > **Webhooks**
2. Look for the **Last delivery** time to confirm events are being received
3. Try creating a test PR or pushing a commit to verify notifications flow through

### Managing the Webhook

#### Rotating the Secret

If you need to regenerate the webhook secret (e.g., if it was exposed):

1. Go to **Organization** > **Integrations** > **Webhooks**
2. Click the rotate icon next to **Webhook Secret** and confirm **Rotate Secret**
3. Copy the new secret and update it in GitHub's webhook settings right away. The old secret stops working immediately.

#### Disabling the Webhook

Toggle the **Webhook integration enabled** switch off (the status shows **Disabled**) to stop webhook processing without deleting the configuration.

---

## For Team Members (Subscribers)

Each team member opts in to receive notifications by subscribing to the organization webhook.

### Step 1: Connect Your Slack Account

1. Go to **Profile > Integrations > Slack Integration**.
2. Click **Connect with Slack** and complete the connection.

### Step 2: Connect Your GitHub Account

1. Go to **Profile > Integrations > GitHub Integration**.
2. Click **Connect with GitHub** and approve the connection.
3. Your verified GitHub login appears in notification settings.

### Step 3: Subscribe to the Organization

1. Go to **Profile > Integrations** and find **GitHub Webhook Subscriptions**
2. Click **Subscribe to Organization** (when you have no subscriptions yet, the button reads **Subscribe to Organization Webhook**)
3. Select your organization from the **Select Organization** dropdown
4. Click **Subscribe**

If no organization appears, your organizations have no webhook configuration yet; ask your organization admin to enable GitHub webhooks.

Your subscription covers **all repos** and **all events**.

### Step 4: Configure Your Notification Preferences

In **Profile > Integrations > GitHub Integration** (after you connect GitHub and link Slack), click **Enable Notifications**, toggle which notifications you want, and click **Save Settings**:

**Pull Request Events:**

- **PR Opened** - When someone opens a PR and requests your review
- **Review Requested** - When your review is specifically requested
- **PR Approved** - When your PR gets approved
- **Changes Requested** - When a reviewer requests changes on your PR
- **PR Merged** - When your PR is merged

**CI/CD Events:**

- **CI Failed** - When a workflow run you triggered fails
- **CI Passed** - When a workflow run you triggered succeeds (off by default, since it can be noisy)

**Mentions:**

- **@Mentions** - When someone @mentions your GitHub username

You can also set a **Default Channel ID** and a **CI Alerts Channel ID** (optional; leave them empty for DMs). CI notifications go to the CI alerts channel if set, otherwise to the default channel, otherwise as a DM. All other notifications go to the default channel, otherwise as a DM. To stop notifications, click **Disable**.

---

## Understanding Your Delivery History

Each subscription has a delivery history showing all webhook events. Access it by clicking the history icon next to your subscription.

### Delivery Statuses

| Status      | Meaning                                                       |
| ----------- | ------------------------------------------------------------- |
| **Success** | You were a notification target and received a Slack message   |
| **Skipped** | You weren't a notification target for this event (see below)  |
| **Failed**  | Delivery attempted but failed (for example, Slack could not deliver the message or the channel check failed) |
| **Pending** | Delivery is queued and will be attempted shortly              |

### Why Events Show "Skipped"

**"Skipped"** is normal and expected. It means the event was processed, but you weren't the intended recipient. Common reasons:

| Event Type          | Why You See "Skipped"                           |
| ------------------- | ----------------------------------------------- |
| PR Opened           | You weren't a requested reviewer                |
| PR Approved/Changes | You're not the PR author                        |
| CI Failed/Passed    | You didn't trigger the workflow                 |
| Push Commits        | You were the pusher (no self-notification)      |
| Issue Events        | You're not the author, assignee, or mentioned   |
| Any event           | The event's toggle is off, you hit the daily limit, or you have no Slack destination |
| PR Review Comment   | You're not the PR author and weren't @mentioned |

**Self-notification prevention:** You won't receive notifications for your own actions. If you open a PR, approve a review, or push commits, you already know - so no notification is sent.

### Example Scenario

You subscribe to an organization. A coworker opens a PR requesting your review:

1. **Your coworker** (PR author) > Sees "skipped" for the `pull_request.opened` event (authors don't get notified for their own PRs)
2. **You** (requested reviewer) > See "success" and receive a Slack message (a DM unless you set a channel)

---

## Managing Your Subscription

### Pausing Notifications

Temporarily pause notifications without unsubscribing:

1. Go to **Profile > Integrations** and find **GitHub Webhook Subscriptions**
2. Toggle the **Enabled** switch off for your subscription (the status shows **Paused**)

### Unsubscribing

1. Go to **Profile > Integrations** and find **GitHub Webhook Subscriptions**
2. Click the **delete** icon next to your subscription
3. Confirm **Unsubscribe**

---

## Troubleshooting

### Not Receiving Notifications

Check these in order:

1. **Org webhook enabled?** Organization page > Integrations > Webhooks > Enabled toggle must be ON
2. **Subscription enabled?** Profile > Integrations > GitHub Webhook Subscriptions > Enabled toggle must be ON
3. **GitHub connected?** Profile > Integrations > GitHub Integration must show **Connected**. If your GitHub login changed, click **Disconnect**, then **Connect with GitHub**.
4. **Notifications enabled?** In the GitHub Integration section, notifications must be enabled and the toggle for the event type you expect must be ON
5. **Slack connected?** Profile > Integrations > Slack Integration > Connect with Slack must be complete
6. **Are you the target?** Check delivery history - "skipped" means you weren't the intended recipient

### All Events Show "Skipped"

This usually means one of:

- **GitHub connection needs refreshing** - Disconnect and connect GitHub again to update your verified login
- **Self-notification** - You're seeing events you triggered yourself
- **Not a notification target** - The events are for other team members (PR reviews for different PRs, etc.)

### Rate Limited

There's a limit of **100 notifications per user per day**, counted from midnight on the server's clock. Events over the limit show as **Skipped** in your delivery history. If you're hitting this limit, consider disabling noisy notifications such as CI Passed.

### Webhook Secret Mismatch

If GitHub shows deliveries failing with a `401` response:

1. Verify the secret in GitHub matches the one in Bike4Mind
2. If lost, rotate the secret in Bike4Mind and update GitHub

---

## FAQ

**Q: Can I get notifications from multiple organizations?**

Yes. Subscribe to each organization separately in the Webhook Subscriptions section.

**Q: Who can see the webhook secret?**

Only the organization owner (the billing owner) and platform admins can manage the webhook. The secret is encrypted at rest and shown in full only when created or rotated.

**Q: Why don't I get notified when I open my own PR?**

By design. Self-notification is disabled because you already know about actions you performed.

**Q: Can I choose which repos I get notifications for?**

Your subscription covers all repositories in the organization's webhook.

**Q: What branches trigger push notifications?**

Only protected branches: `main`, `master`, `develop`, and `release/*` patterns. Feature branches are excluded to reduce noise.

**Q: Why are CI events "skipped" when CI passed?**

Check if you have **CI Passed** enabled in your notification preferences. It's disabled by default because successful CI runs are frequent and can be noisy.

---

## Related Features

- [Slack Multi-Workspace OAuth](./slack-multi-workspace-oauth.md) - Connect Slack workspaces to Bike4Mind
- [Organization Slack Integration](./org-slack-self-service.md) - Org-level Slack workspace setup
- [Slack AI Model Configuration](./slack-model-config.md) - Configure AI models per channel and org
- [Organizations & Teams](./organizations-teams.md) - Manage your organization

## Verified Accounts and Destinations

Connect both GitHub and Slack in **Profile > Integrations**. Notifications use your connected GitHub login.

For a channel destination, you must belong to that channel in your connected Slack workspace. Membership is checked when you save and again before delivery. Leave the channel fields empty to receive DMs at your verified Slack account.

If notifications stop after you leave a channel, choose a channel you belong to or switch to DMs. If your Slack connection predates workspace verification, reconnect with **Connect with Slack**. If channel verification fails, ask an administrator to check that the bot can read channel membership.
