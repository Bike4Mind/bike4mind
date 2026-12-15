---
title: Integration Troubleshooting
description: Diagnose and resolve common issues across GitHub, Slack, Jira, and Confluence integrations
sidebar_position: 99
last_reviewed: 2026-12-16
tags: [troubleshooting, integrations, github, slack, jira, confluence, webhooks]
---

# Integration Troubleshooting

This guide covers common issues and solutions across all Bike4Mind integrations. Use the quick diagnosis section to identify your problem, then jump to the relevant section.

## Quick Diagnosis

**What best describes your issue?**

| Symptom | Likely Cause | Jump To |
|---|---|---|
| `401` Unauthorized | Token expired, revoked or invalid | [Authentication Issues](#authentication-issues) |
| Slack says your account "isn't linked yet" | Slack account not linked | [Slack Issues](#slack) |
| Webhook not delivering events | Signature, URL, or circuit breaker | [Webhook Issues](#webhooks) |
| 429 error | Too many API calls | [Rate Limit Issues](#rate-limit-issues) |
| 403 error | Insufficient access on external service | [Permission Issues](#permission-issues) |
| Slack bot doesn't respond | Bot not in channel, or account not linked | [Slack Issues](#slack) |
| Tool returns unexpected error | API or configuration problem | [Per-Integration Sections](#github) |

## Authentication Issues

Authentication problems are the most common integration issue. Connected accounts use OAuth tokens that can expire or be revoked.

### Token Expired

**Symptoms:** `401 Unauthorized` errors

**Resolution:**
1. Open your profile and select the **Integrations** tab
2. Find the affected integration
3. Disconnect it, then connect it again: **Unlink** then **Link** for Atlassian (Jira, Confluence), **Disconnect** then **Connect with GitHub** for GitHub, **Unlink** then **Connect with Slack** for Slack. An expired Atlassian connection shows **Reconnect**.
4. Re-authorize on the external service

:::info Automatic Token Refresh
Atlassian tokens (Jira/Confluence) are refreshed automatically when a request uses one that is within 5 minutes of expiring. If Atlassian rejects the refresh token, the connection is marked as needing reconnection and you see "Connection expired. Reconnect to keep using this integration, or unlink it."
:::

### Token Revoked

**Symptoms:** `401 Unauthorized` after revoking app access

**Resolution:** Same as token expired: disconnect and reconnect in the **Integrations** tab of your profile.

### OAuth Flow Fails

**Symptoms:** An error toast during connection, such as "Invalid or expired authorization" (GitHub)

**Resolution:**
1. Clear browser cookies for Bike4Mind
2. Ensure you're logged in to the correct Bike4Mind account
3. Try connecting again
4. If the issue persists, the Atlassian and Slack connection links are valid for 10 minutes, so restart the flow

## Connection Issues

### Atlassian Site Selection

**Symptoms:** Connected but no Jira/Confluence data available, or "Selected site not found in your Atlassian account. Please reconnect your Atlassian account."

**Resolution:**
1. You may have selected the wrong Atlassian site
2. Unlink Atlassian in the **Integrations** tab of your profile
3. Link it again and select the correct site
4. If you only have one site, it's selected automatically

## Webhook Issues {#webhooks}

### Webhook Not Receiving Events

**Possible causes:**

| Cause | Check | Fix |
|---|---|---|
| Wrong URL | Verify URL in GitHub/Jira webhook settings | Copy URL from Bike4Mind webhook config |
| Webhook disabled | Check status in external service | Re-enable the webhook |
| Events not selected | Check subscribed events in external service | Add missing events |
| Jira deliveries show `filtered` for one subscriber | The issue does not match the subscription's filters, or the subscriber's Atlassian connection is missing, expired, on another site, or cannot see the issue | Check the subscription's filters; the subscriber reconnects Atlassian to the same site and checks their Jira access to the project |

### Invalid Signature

**Symptoms:** `401` responses on webhook deliveries

**Resolution:**
1. Verify the webhook secret in the external service matches the one in Bike4Mind
2. For Jira webhooks, the previous secret is also accepted for 24 hours after a rotation, so update the secret in Jira within that window
3. If the secret was lost, rotate it in Bike4Mind and update the external service

:::warning Secret Mismatch
If the secret in the external service doesn't match Bike4Mind, **all** webhook deliveries will fail. This is the most common webhook issue.
:::

### Subscription Auto-Disabled

**Symptoms:** No notifications received, subscription shows "Auto-disabled"

**Cause:** Circuit breaker triggered after 10 consecutive delivery failures.

**Resolution:**
1. For GitHub subscriptions, check the failure reason in the delivery history
2. Fix the underlying issue. For Jira notifications sent to a channel, add the Slack bot to that channel, and make sure you are a member of it (otherwise saving the notification fails with "You must be a member of the notification channel"). The app does not request the `chat:write.public` scope, and Slack's `chat.postMessage` documentation says the app must be a member of the conversation it posts to ([Slack: chat.postMessage](https://docs.slack.dev/reference/methods/chat.postMessage)).
3. For GitHub webhook subscriptions, click **Re-enable** in the **GitHub Webhook Subscriptions** section of your profile's **Integrations** tab

### Delivery Retry

To retry a failed webhook delivery:

1. In the **Integrations** tab of your profile, open **GitHub Webhook Subscriptions** and view a subscription's **Delivery History**
2. Find the failed delivery
3. Click the retry icon on that row (shown only for failed deliveries)
4. Or via API: `POST /api/webhooks/deliveries/{id}/retry`

### Webhook Rate Limiting

**Symptoms:** `429 Too Many Requests` on webhook endpoint

**Jira webhooks:** Limited to 120 requests/minute per webhook config (60-second sliding window), counted in memory by each server instance.

**Resolution:** If Jira webhooks are being rate limited, consider:
- Reducing the number of events your Jira webhook sends
- Filtering to specific projects rather than all projects

## Rate Limit Issues

### GitHub Rate Limits

| Limit | Value | How to Check |
|---|---|---|
| REST API | 5,000 requests/hour per user | GitHub returns `403` or `429` |
| Search API | 30 requests/minute per user; code search is 10 requests/minute | GitHub returns `403` or `429` |
| GraphQL | 5,000 points/hour per user, separate from the REST limit | GitHub returns `403` or `429` |

These are GitHub's documented limits for a personal account: see [REST API rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), [search rate limits](https://docs.github.com/en/rest/search/search#rate-limit) and [GraphQL rate limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api). Higher limits apply to some GitHub Enterprise Cloud apps.

**Resolution:** Wait for the limit to reset. Reduce request frequency by:
- Batching related queries
- Using specific filters instead of listing everything

### Atlassian (Jira/Confluence) Rate Limits

Jira Cloud applies an hourly points quota and per-second burst limits, and returns `429` with a `Retry-After` header when one is exceeded ([Atlassian: rate limiting](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/)).

**Resolution:** Wait for the `Retry-After` period before retrying.

### Slack Rate Limits

| Limit | Value |
|---|---|
| `chat.postMessage` | About 1 message/second per channel |

**Resolution:** Slack returns `429` with a `Retry-After` header when you exceed a limit ([Slack: rate limits](https://docs.slack.dev/apis/web-api/rate-limits)). Wait for that period before retrying.

## Permission Issues

Access to repositories, projects, issues and spaces comes from your own account on the external service. If a tool reports that something is missing or forbidden, check your access to it on GitHub, Jira or Confluence directly.

### Confluence

| Issue | Resolution |
|---|---|
| "Permission Denied: You can only delete your own comments." | You can only delete comments you authored |

## Per-Integration Troubleshooting

### GitHub {#github}

| Problem | Solution |
|---|---|
| Agent can't find repository | Verify the repository name (`owner/repo` format) and that you have access to it. If the tool says the repository is not in the repositories selected for the GitHub connection, add it under **Select Repositories for Integration** in the GitHub Integration section of **Profile > Integrations** (with none selected, all repositories are available) |
| PR diff too large | GitHub limits a diff to 20,000 lines, 300 files or 1 MB; use `get_pull_request_files` instead of `get_pull_request_diff` |
| Draft PR conversion fails | Draft conversion uses GitHub's GraphQL API, which has its own rate limit |

### Slack {#slack}

| Problem | Solution |
|---|---|
| Bot doesn't respond | Add the bot to the channel |
| Slack says your account "isn't linked yet" | In the **Integrations** tab of your profile, open the Slack section and click **Connect with Slack** |
| Bot doesn't see messages | Ensure the bot has the `channels:history` scope (the app manifest requests it for public channels) |

### Jira {#jira}

| Problem | Solution |
|---|---|
| "Selected site not found in your Atlassian account" | Unlink and link Atlassian again, selecting the correct site |
| JQL returns no results | Verify JQL syntax; use the `jira_search_issues` tool with simpler queries first |

### Confluence {#confluence}

| Problem | Solution |
|---|---|
| Page not found by title | `confluence_get_page` finds a page by title only together with its space key, and reports "Page with title ... not found in space ..." when there is no match; check the title and space key, or search with `confluence_search`, which accepts CQL |

## Error Code Reference

| HTTP Status | Meaning | Where it appears |
|---|---|---|
| `400` | Bad Request | Jira rejects an invalid search request, such as invalid JQL |
| `401` | Unauthorized | Jira: credentials are incorrect or missing. Bike4Mind webhook endpoints: the signature or routing token is not valid |
| `403` | Forbidden | GitHub: primary or secondary rate limit exceeded |
| `404` | Not Found | Jira: the issue is not found or you cannot view it |
| `413` | Payload Too Large | A webhook payload exceeds the 1 MB limit |
| `429` | Too Many Requests | A rate limit was exceeded; check the `Retry-After` header |

## External Service Status Pages

If an integration is completely unresponsive, check the external service status:

- **GitHub:** [https://www.githubstatus.com/](https://www.githubstatus.com/)
- **Slack:** [https://status.slack.com/](https://status.slack.com/)
- **Atlassian (Jira + Confluence):** [https://status.atlassian.com/](https://status.atlassian.com/)

## Getting Help

If your issue isn't covered here:

1. Check the integration-specific documentation (linked from each section above)
2. Contact your organization admin for access and permission issues
3. For persistent issues, reach out to Bike4Mind support with:
   - The integration affected
   - The exact error message
   - Steps to reproduce the issue
   - Your organization name

## Related Documentation

- [GitHub Integration](./github-integration.md)
- [Slack Integration](./slack-integration.md)
- [Jira Integration](./jira-integration.md)
- [Confluence Integration](./confluence-integration.md)
- [External Integrations Overview](./index.md)
