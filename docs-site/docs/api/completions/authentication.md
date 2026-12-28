---
title: Authentication
description: Authenticate to the Completions API with an API key, and see which scopes, subscription and errors apply.
sidebar_position: 2
last_reviewed: 2026-12-16
---

# Authentication

The Completions API accepts an API key, or the access token of a signed-in session. Use an API key for your own integrations.

## Send your credential

Send an API key in any of these headers:

```text
Authorization: Bearer b4m_live_<key>
X-API-Key: b4m_live_<key>
Authorization: ApiKey b4m_live_<key>
```

`Authorization: Bearer` is the canonical form and `X-API-Key` is the legacy one. If a request carries more than one, `X-API-Key` is read first. A `Bearer` value that starts with `b4m_` is treated as an API key. Any other `Bearer` value is checked as a session access token (a JWT).

The server tries the API key first. If the request has no valid API key, it checks the `Authorization: Bearer` value as a JWT. A JWT from a relying-party OAuth app is not accepted on this endpoint. Rate limits differ: an API key has its own per-minute and per-day limits (see [Rate limits and size](./reference.md#rate-limits-and-size)), and a JWT caller has a per-user limit.

## Order of checks

1. The request body is read and validated. A malformed body returns 400 or 422 even without credentials, and a body over 25 MB returns 413.
2. The credential is checked: 401 for a missing or invalid one, 403 for a key without a required scope.
3. The per-key rate limit and any account-level limits are applied: 429.
4. Model, credit and run checks follow. See [Error Handling](./errors.md).

## Create an API key

Open the profile menu in the web app, then select **More > API Keys** and **Create API Key**. [Call the API from a script](../../tutorials/call-the-api-from-a-script.md#1-create-an-api-key) walks through the form. The app shows the key once, so copy it when you create it. You can also rotate or revoke a key from that page.

A key starts with `b4m_live_`. You cannot change the scopes of an existing key. To add a scope, create a new key and revoke the old one.

Under **Advanced settings**, **Requests per minute** and **Requests per day** set the key's rate limits. A key created without explicit limits gets 60 requests per minute and 1000 per day.

## Scopes

The endpoint needs `ai:chat` or `ai:generate`. Either one is enough. An **MCP** key is refused here with 403, whatever scopes it holds. In the create form they are **Chat** and **Generate** under **AI**.

| Scope | Use |
| --- | --- |
| `ai:chat` | Call `POST /api/ai/v1/completions`. |
| `ai:generate` | Call `POST /api/ai/v1/completions`. |
| `ai:end-user-id` | Send `end_user_id`. An administrator grants it, and the key also needs `ai:chat` or `ai:generate`. See [End users of your product](./reference.md#end-users-of-your-product). |

The same two scopes open `POST /api/v1/completion-runs` and its run endpoints. For every other endpoint's scopes, see the [generated reference](https://app.bike4mind.com/api/v1/docs).

## Subscription access

Hosted API keys and CLI/desktop cloud access require paid standing by default. An active paid subscription, an organization seat on a paid plan, or a credit purchase qualifies. A plan sold only for another product does not. An organization-billed key also qualifies when its billing organization has a paid subscription. Administrators, developer-tagged users and keys provisioned by an administrator are exempt from this access switch. A signed-in session of the Bike4Mind iOS or Android app is also exempt on `POST /api/v1/turns`.

An administrator changes it in the admin area under **Settings > General**, on the **Security** tab, in the **API Rate Limiting** group, as **API Key Access**: `all` opens access, `paid` requires paid standing, and `disabled` permits only the exemptions. Self-hosted installations default to `all`. Changes apply within 30 seconds and also affect existing keys and CLI/desktop sessions.

Under `paid`, an account without paid standing may still hold an MCP key whose scopes are all non-spending: `me:read`, `notebooks:read`, `files:read`, `projects:read`, `datalake:read` and `artifacts:publish`. Its exposure ceiling stays `private`. Creating an MCP key with any other scope is refused with HTTP 403, listing the refused scopes in `paid_scopes` and an `upgrade_url`. Any other kind of key is refused with 403 and an `upgrade_url`. If a paid account downgrades, its MCP keys keep their non-spending scopes and lose the rest on the next request. A route those scopes reach that still spends credits, such as `POST /api/v1/sessions/semantic-search`, answers "This endpoint spends credits and requires an active paid subscription" with an `upgrade_url`.

Under `paid`, keys from the AI-token exchange also work for accounts without paid standing, unless that is turned off for the app's OAuth client. `disabled` refuses them. A refused exchange returns HTTP 403 with `error: "subscription_required"`, so your app can direct users to upgrade.

### Troubleshooting subscription access

If a valid key receives "API keys require an active paid subscription", check the subscription and the administrator's access setting. Replacing the key does not change eligibility. An organization-billed key qualifies through its billing organization's plan, not through your own. A 5xx response means the server could not complete verification; retry with backoff instead of discarding the credential.

## Keep your key safe

Keep the key on your server and out of version control. Read it from an environment variable such as `B4M_API_KEY`.

To serve browser users, proxy the request through your backend so the key never reaches the browser. This Express handler forwards the body and streams the reply back:

```javascript
import { Readable } from 'node:stream';

app.post('/api/my-completion-proxy', authenticateUser, async (req, res) => {
  const response = await fetch('https://app.bike4mind.com/api/ai/v1/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.B4M_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(req.body),
  });

  res.status(response.status);
  res.setHeader('Content-Type', response.headers.get('content-type') ?? 'text/event-stream');
  Readable.fromWeb(response.body).pipe(res);
});
```

`authenticateUser` is your own middleware. Validate and limit `req.body` there too: this handler forwards whatever it receives under your key.

## Authentication errors

### 401 Unauthorized

The credential is missing, malformed, expired or revoked. The body is:

```json
{ "error": "Authentication failed. Provide a valid API key or JWT token.", "request_id": "..." }
```

Branch on the status, not the text. Check that the key starts with `b4m_live_`, that it is sent as `Authorization: Bearer <key>`, and that it is still listed as **Active** on the **API Keys** page. Otherwise create a new key.

### 403 Forbidden

When the key lacks a required scope, the body names them:

```json
{
  "error": "API key does not have permission for this endpoint (requires ai:chat or ai:generate)",
  "required_scopes": ["ai:chat", "ai:generate"],
  "request_id": "..."
}
```

Create a new key with **Chat** or **Generate** selected. A 403 without `required_scopes` has another cause: an MCP key, a subscription gate (see above), a suspended account or dispute, a model your plan or organization policy does not allow, or a spend freeze. JWT requests can also be blocked until MFA enrollment is complete in the web app. [Error Handling](./errors.md) lists the `errorCode` values.

## Next steps

- [API Reference](./reference.md) - endpoint behavior, credits and limits.
- [SSE Streaming Guide](./streaming.md) - parse the stream.
- [Error Handling](./errors.md) - troubleshoot errors.
