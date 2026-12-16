---
title: GitHub Webhooks
description: Configure an organization GitHub webhook, subscribe to its events, and track deliveries
sidebar_position: 2
last_reviewed: 2026-12-16
tags: [github, webhooks, notifications, events]
---

# GitHub Webhooks

Receive notifications when events happen in your GitHub repositories: issues opened, PRs merged, workflows completed, and more. Events from one organization webhook are routed to each subscribed member as Slack messages.

## Overview

The GitHub webhook system provides:

- **Organization-level webhook configuration** with an encrypted secret
- **Per-user subscriptions** with event and repository filtering
- **Delivery history** kept for 7 days, with a retry button on failed deliveries (a retry is accepted only when the payload was stored)
- **Secret rotation** with an immediate switch to the new secret

## Getting Started

### Step 1: Create a Webhook Configuration (Admin)

Organization owners create a webhook configuration that generates a unique URL for GitHub:

1. Open your organization and go to **Integrations > Webhooks**
2. Under **Select Events to Subscribe**, click the events you want. If you leave all unselected, all 8 events in the picker are enabled.
3. Click **Create Webhook Configuration**
4. Copy the **Webhook URL** and the secret

:::danger Save Your Secret
The webhook secret is shown in full only right after you create it or rotate it ("Copy this secret now. It will not be shown again."). Store it securely, because you need it when configuring the webhook in GitHub. If it is lost, rotate the secret.
:::

### Step 2: Configure in GitHub

1. In your GitHub organization, go to **Settings > Webhooks** and click **Add webhook**
2. Set:
   - **Payload URL**: The webhook URL from Step 1
   - **Content type**: `application/json`
   - **Secret**: The webhook secret from Step 1
3. Under "Which events would you like to trigger this webhook?", choose the events you want to receive (see [Supported Events](#supported-events))
4. Click **Add webhook**

Source: [GitHub: Creating webhooks](https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks).

### Step 3: Subscribe to Events (Members)

Each team member subscribes individually:

1. Go to **Profile > Integrations** and find **GitHub Webhook Subscriptions**
2. Click **Subscribe to Organization** (**Subscribe to Organization Webhook** when you have no subscriptions yet), choose the organization under **Select Organization**, and click **Subscribe**

A subscription from this screen covers all repositories and all events. Where the messages go is set in your GitHub notification settings; see [GitHub Slack Notifications](../github-slack-notifications.md).

## Webhook Configuration API

Organization owners (and platform admins) manage the configuration through these endpoints:

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/organizations/{id}/webhooks/github` | Create webhook config |
| `GET` | `/api/organizations/{id}/webhooks/github` | Get config (secret masked) |
| `PUT` | `/api/organizations/{id}/webhooks/github` | Update `repos`, `subscribedEvents`, or `enabled` |
| `DELETE` | `/api/organizations/{id}/webhooks/github` | Delete config and all subscriptions |
| `POST` | `/api/organizations/{id}/webhooks/github/rotate-secret` | Rotate webhook secret |
| `POST` | `/api/organizations/{id}/webhooks/github/test` | Send a signed test ping to a target URL you supply |

In the organization page, **Send Test Ping** posts a signed `ping` event to the **Test Ping Target URL** you enter. Private and internal addresses are rejected, and redirects are not followed.

## Supported Events

Bike4Mind processes these GitHub events. Any other event is acknowledged and ignored. The event picker in the organization page also lists `release` and `deployment`, which fall in that ignored group.

| Event | What Bike4Mind does with it |
|---|---|
| `ping` | Logged; confirms the webhook is set up. No notification. |
| `push` | Notifies subscribers about pushes to `main`, `master`, `develop` or a `release/` branch. Tag pushes, branch deletions and pushes with no commits (other than a new branch) are skipped, and the pusher is not notified. A subscriber receives it when its events list is empty or includes `push`. |
| `pull_request` | Opened (notifies the requested reviewers), merged (notifies the PR author unless they merged it), review requested (notifies the requested reviewer) |
| `pull_request_review` | A submitted review that approves or requests changes notifies the PR author |
| `pull_request_review_comment` | A created review comment by someone other than the PR author notifies the PR author and anyone @mentioned in it |
| `issues` | Opened (notifies the assignees and the subscribers who receive `issues` events, except the author), closed (notifies the author when someone else closed it), assigned (notifies the assignee unless they assigned themselves) |
| `issue_comment` | A created comment notifies the users it @mentions, on issues and PRs |
| `workflow_run` | A completed run notifies the user who triggered it: a failure when their **CI Failed** setting is on (on by default), a success only when their **CI Passed** setting is on (off by default) |
| `check_run` | Received and logged; no notification is sent |
| `check_suite` | Received and logged; no notification is sent |

## Subscription Management

A subscription belongs to one user and one organization. Its fields include:

| Field | Description |
|---|---|
| `organizationId` | The organization whose webhook you subscribe to |
| `events` | Event types to receive. Empty means all supported events. |
| `repos` | Repositories to receive events for. Empty means all repositories. |
| `enabled` | Whether the subscription is active |

If the organization configuration lists specific repositories or events, a subscription can only choose from those.

### Subscription API

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/webhooks/github/subscriptions` | List your subscriptions |
| `POST` | `/api/webhooks/github/subscriptions` | Create a subscription |
| `GET` | `/api/webhooks/github/subscriptions/{id}` | Get a subscription |
| `PUT` | `/api/webhooks/github/subscriptions/{id}` | Update a subscription |
| `DELETE` | `/api/webhooks/github/subscriptions/{id}` | Delete a subscription |

:::info Subscription Limits
Each organization can have up to **500** subscriptions. A user can have one subscription per organization.
:::

## Delivery Tracking

An event is recorded for each enabled subscription that covers its repository. A current member's subscription whose events list excludes the event gets no record. Each record has:

| Field | Description |
|---|---|
| **Status** | `success`, `failed`, `skipped`, or `pending` |
| **Correlation ID** | ID for tracing a delivery across systems |
| **Processing time** | Time taken to process the event |
| **Error message** | Why a delivery failed or was skipped |

Delivery records are kept for 7 days.

### Delivery API

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/webhooks/deliveries` | List your deliveries (filter by `subscriptionId`, `status`, `since`; up to 100 per page) |
| `POST` | `/api/webhooks/deliveries/{id}/retry` | Retry a failed delivery |

### Retrying Failed Deliveries

1. In **Profile > Integrations > GitHub Webhook Subscriptions**, click the history icon (**View delivery history**) on a subscription
2. Find the failed delivery and click the replay icon in its row

A retry is accepted only for a failed delivery whose subscription is enabled and whose payload and target URL were stored. The records written when an organization webhook event is fanned out to subscribers store neither, so a retry on one of those is rejected. You can retry up to 20 times per minute.

## Security

### Signature Verification

Bike4Mind checks each incoming request against the webhook secret using the `X-Hub-Signature-256` header, which GitHub sets to an HMAC hex digest of the body using SHA-256 ([GitHub: validating deliveries](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)). A request that fails the check is rejected with `401 Unauthorized`.

### Secret Encryption

Webhook secrets are encrypted at rest with AES-256-GCM, using the `SECRET_ENCRYPTION_KEY` environment variable.

### Secret Rotation

1. Click the rotate icon next to **Webhook Secret** and confirm **Rotate Secret** (or call `POST /api/organizations/{id}/webhooks/github/rotate-secret`)
2. A new secret is generated and shown once
3. The old secret stops working immediately, so update the secret in your GitHub webhook settings right away

Rotation is limited to 3 per hour per organization.

## Limits

| Limit | Value |
|---|---|
| Subscriptions per organization | 500 |
| Secret rotations | 3 per hour per organization |
| Test pings | 10 per minute per organization |
| Delivery retries | 20 per minute per user |
| Slack notifications | 100 per user per day |
| Request body size | 1 MB; larger bodies are rejected with `413` |

:::info GitHub's Webhook Behavior
GitHub records a delivery as failed when your server takes longer than 10 seconds to respond, and it does not automatically redeliver failed deliveries. Its documentation says you can redeliver deliveries from the past 3 days. See [Redelivering webhooks](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks) and [Handling failed deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries).
:::

## Known Limitations

- **Event filtering** applies per subscription: Bike4Mind receives every supported event GitHub sends, then filters per subscription
- **Slack delivery only** - organization webhook events are delivered as Slack messages

## Troubleshooting

For common webhook issues, see the [Troubleshooting Guide](./troubleshooting.md#webhooks).

**Quick fixes:**

- **Delivery rejected with 401** - Make sure the secret in GitHub matches the current secret. If it is lost, rotate it.
- **No deliveries received** - Check that the webhook URL is correct in GitHub and that the switch on the organization's Webhooks page is on and its status shows **Active**
- **Events show "skipped"** - No notification was sent to you for that event, for example because you were not a target of it; see [GitHub Slack Notifications](../github-slack-notifications.md)

## Related Documentation

- [GitHub Integration](./github-integration.md) - Connect your GitHub account
- [GitHub MCP Tools Reference](./github-mcp-tools.md) - All 43 GitHub tools
- [GitHub Slack Notifications](../github-slack-notifications.md) - Slack delivery for GitHub events
- [Troubleshooting](./troubleshooting.md) - Cross-integration troubleshooting guide
