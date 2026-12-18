---
title: System Health
description: Check the email, database, OAuth and integration configuration of your deployment and run connection tests.
sidebar_position: 15
last_reviewed: 2026-12-16
tags: [admin, health, monitoring, diagnostics]
---

# System Health

The **System health** tab shows the configuration and connection status for email, the database, sign-in providers and integrations, and lets you test each one.

## Who can open it

Admins can open the tab. A delegated admin needs the `settings:manage` permission, which also covers every test and circuit breaker action on the page. Each test, probe and circuit breaker change is limited to 5 requests a minute.

## Refreshing

The status and the integration health reload every 30 seconds. Select **Refresh** in the header to reload both at once. The status shows setting names and whether each is set, never their values.

On a self-hosted install that stores secrets unencrypted, a "Secrets are stored unencrypted" warning appears at the top.

## Email

The **Email** card shows **Configured** or **Missing**. When email is not configured, a warning says users will not receive verification emails, password resets or other system emails.

Under **Mail settings** the card shows whether mail is sent through **Amazon SES** or an **SMTP server**, then each setting that delivery method needs, with its setting name and a **Missing** chip when it is not set:

| Delivery | Settings checked |
|----------|------------------|
| Amazon SES | `MAIL_FROM` |
| SMTP server | `MAIL_HOST`, `MAIL_PORT`, `MAIL_USERNAME`, `MAIL_PASSWORD`, `MAIL_FROM` |

On a self-hosted install that uses an SMTP relay with both `MAIL_USERNAME` and `MAIL_PASSWORD` unset, those two show **Optional** instead of **Missing**.

The sender counts as set when either the `mailFrom` admin setting or the `MAIL_FROM` secret holds an address. The card says which one is used: "Set in admin settings (mailFrom)" or "From the MAIL_FROM secret".

When settings are missing, a **Missing settings** alert lists them. On a hosted deployment it shows the command to set each one:

```bash
./for-env <stage> npx sst secret set MAIL_HOST <value>
```

On a self-hosted install it says to set each one in `.env.selfhost` (Docker Compose) or the chart config values or runtime Secret (Kubernetes), then restart the app.

### Send test email

When email is configured, **Send test email** sends a test message to your own admin email address. A success shows the recipient and the message ID; a failure shows the error. Both show the time. If the request itself fails on the server, the page shows a generic failure message rather than the mail error. For some errors a "How to fix" line follows:

| Error | Guidance |
|-------|----------|
| Sender not verified in SES | Verify the sender address or domain under SES Verified Identities, in the region named in the error. |
| Address or recipient rejected | The SES account may be in sandbox mode: request production access, or verify recipient addresses for testing. |
| Connection refused | Check `MAIL_HOST` and `MAIL_PORT`. |
| Authentication failed | Check `MAIL_USERNAME` and `MAIL_PASSWORD`. |
| Timeout | Check `MAIL_HOST` and that the SMTP port is open. |

## Database

The **Database** card shows **Connected** or **Disconnected**, the **Database type** (`MongoAtlas`, or `MongoDB` on a self-hosted install) and the **Ready state** (Disconnected, Connected, Connecting or Disconnecting).

While the database is connected, **Test connection** runs a ping. A success shows the latency in milliseconds; a failure shows the error. Both show the time.

## OAuth providers

The **OAuth providers** card has a row for Google, GitHub and Okta. Each shows **Configured** or **Missing** and, when something is missing, a **Missing configuration** alert that lists it:

| Provider | Checked |
|----------|---------|
| Google | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` |
| GitHub | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` |
| Okta | `OKTA_AUDIENCE`, `OKTA_CLIENT_ID`, `OKTA_CLIENT_SECRET` (unless an identity provider is configured in the database), plus `JWT_SECRET` and `SECRET_ENCRYPTION_KEY` |

### Okta details

The Okta row also shows:

- **Config source**: **Database IDP**, **SST secrets** or **Not configured**. When both exist, a note says the database configuration is active and overrides the SST secrets.
- A **JWT_SECRET missing** alert when that secret is missing, saying Okta login fails with `error=okta_setup_failed`, with the command to generate and set it.
- A **Configuration warning** alert, for example when the Okta audience is not an HTTPS URL or includes an `/oauth2/` path instead of the base Okta domain.

### Test a provider

When a provider is configured, its **Test** button (**Test Google**, **Test GitHub** or **Test Okta**) checks that the provider's endpoints respond. A passed test shows the latency and the endpoint, and for Okta the config source. A failed test shows the error and, where it recognizes it, a "How to fix" line:

| Error | Guidance |
|-------|----------|
| Missing configuration | The command to set each required secret. |
| Network error | Check network connectivity and the provider URL. |
| Timeout | The provider may be unavailable or blocked by a firewall. |
| Okta 404 | Set `OKTA_AUDIENCE` to your Okta domain without a trailing slash. |
| Certificate error | The provider may have an invalid or expired certificate. |
| HTTP 401 or 403 | Check the client ID and secret. |
| HTTP 500, 502 or 503 | A temporary error on the provider's side. |

A passed Okta test can still show a **Warning** chip with a message. A passed Okta test also shows **Detailed diagnostics**:

- **JWKS**: how many signing keys were found.
- **Token Endpoint**: whether it responds, or that it may reject client credentials.
- **Userinfo Endpoint**: whether it responds.
- **Issuer**: whether the discovered issuer matches the expected URL.
- **Signing**: whether RS256 is supported.

## Integration health

The **Integration health** card has a row each for Slack, GitHub, Jira and Confluence (the card's text calls them Slack, GitHub and Atlassian) and says probes run automatically every 5 minutes. Select **Probe all**, or **Probe** on one integration, to run a probe now. Until an integration has been probed, its row shows **Not checked** and "No data yet".

Each integration shows:

- A status: **Healthy**, **Degraded**, **Unhealthy** or **Not checked**.
- **Latency** and **Success rate (24h)**, or `--` when there is no value.
- An alert after 3 or more consecutive failures, and the last error.
- When it was last checked.

### Circuit breaker

Each integration also shows its circuit breaker: **OK (auto)**, **OK (no data)**, **Tripped (auto)**, **Blocked (manual)** or **Forced open (manual)**. You can override it:

- **Block** blocks the integration. It appears unless the integration is already blocked.
- **Force open** appears when the breaker tripped or is blocked.
- **Reset to auto (all users)** appears while a manual override is set, and returns the integration to automatic mode.

Every override is written to the admin log.

The **Real-time (worst across users)** chips show the read and write breaker states (**CLOSED**, **HALF_OPEN** or **OPEN**). OPEN means the breaker is open for at least one user.

## Troubleshooting

The **Troubleshooting** card at the bottom suggests:

- Checking the setup documentation for the environment variables a fork needs.
- Running `./for-env <stage> npx sst secret list` to see the configured secrets.
- For email, checking the SMTP provider credentials and the SPF, DKIM and DMARC DNS records.
- For the database, checking the MongoDB connection string.

## Related Articles

- [Admin Settings](./admin-settings.md)
- [Models](./models.md)
