---
title: Building an app on Bike4Mind
description: Sign users in with Bike4Mind, bill AI usage to their own credits, and read their account state
sidebar_position: 1
content_type: ['conceptual', 'how-to']
audience: ['developers']
tags: [developers, oauth, oidc, api]
---

# Building an app on Bike4Mind

This guide is for developers building their own app on top of Bike4Mind (B4M). It assumes you have never seen the B4M codebase. By the end your app will:

- let users **sign in with B4M** (OpenID Connect, authorization code + PKCE),
- run AI completions **billed to the signed-in user's B4M credits**, not to you,
- detect when a user **runs out of credits**, and
- read the user's **plan and balance**.

Throughout, `https://<your-b4m-host>` is the B4M deployment you integrate with (hosted B4M or your own self-hosted instance) and `https://app.example.com` is your app.

This guide is about B4M acting as an identity provider _for your app_. If you want B4M itself to accept sign-ins from an enterprise IdP such as Okta, see [Identity Providers](../features/identity-providers.md) instead.

## 1. What B4M gives you

| Capability                 | How                                                                                  | Scope                                  |
| -------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------- |
| Sign-in                    | OIDC authorization code + PKCE                                                       | `openid email profile`                 |
| Per-user billing           | Exchange the user's ID token for a short-lived API key at `POST /api/oauth/ai-token` | `ai:generate`                          |
| AI completions             | `POST /api/ai/v1/completions` (streamed)                                             | `ai:generate`                          |
| Credit balance             | `GET /api/v1/credits`                                                                | `ai:generate` or `me:read`             |
| User plan and entitlements | `GET /api/v1/me`                                                                     | `me:read`                              |
| The user's functions       | [Functions](../api/functions.md) routes, with the exchanged key (opt-in, section 5)  | `functions:invoke`, `functions:author` |

The full public API is described by the OpenAPI spec at `https://<your-b4m-host>/api/v1/openapi.json`, with an interactive reference at `https://<your-b4m-host>/api/v1/docs`. This guide covers the integration flow; use the reference for every endpoint's full request and response shape.

**Not yet available to third-party apps:** mementos (the user's saved memories) have no public API or scope yet. Do not build against them.

## 2. Choose your shape

The supported shape for a third-party app is an **external app on its own domain**, registered with B4M as a **confidential relying-party client**. Your app has a server that holds a client secret; the browser never sees it.

You do **not** need an intermediate identity provider (for example a hosted user pool sitting in front of B4M). B4M is itself the OIDC provider: your app signs users in against B4M directly and uses the ID token B4M issues.

Building a module that runs inside a B4M deployment is not a third-party option; this guide covers external apps only.

## 3. Sign in with B4M

### Discovery

Fetch the discovery document from `https://<your-b4m-host>/.well-known/openid-configuration`. It advertises:

| Field                                   | Value                                          |
| --------------------------------------- | ---------------------------------------------- |
| `issuer`                                | the B4M host URL                               |
| `authorization_endpoint`                | `{issuer}/oauth/authorize`                     |
| `token_endpoint`                        | `{issuer}/api/oauth/token`                     |
| `userinfo_endpoint`                     | `{issuer}/api/oauth/userinfo`                  |
| `jwks_uri`                              | `{issuer}/api/oauth/jwks`                      |
| `scopes_supported`                      | `openid`, `email`, `profile`, `offline_access` |
| `code_challenge_methods_supported`      | `S256`                                         |
| `token_endpoint_auth_methods_supported` | `client_secret_post`, `none`                   |
| `id_token_signing_alg_values_supported` | `RS256`                                        |

Use `jwks_uri` exactly as published. `/.well-known/jwks.json` also answers today, but it is an alias, not the advertised URL. Both documents are cached for an hour, so cache them on your side too.

Discovery does not list the `ai:generate` and `me:read` scopes, or the functions scopes, because they are not sign-in scopes, but you **must still request them in the authorization request** so the user consents to them. B4M records the scopes the user consented to, and the token exchange (section 5) can only mint scopes from that set wherever the consent check is enforced (see section 5).

### The authorization request

Use the authorization code flow with PKCE (`S256`), plus `state` and `nonce`. **Always send PKCE**, even though your client is confidential. Note that this is advice, not a server guarantee: B4M requires `code_challenge` only from public clients, so a confidential client that omits it is not refused. Send it anyway.

1. On your server, generate a random `state`, a random `nonce`, and a random `code_verifier`. Compute `code_challenge = BASE64URL(SHA256(code_verifier))`. Store all three in the user's pre-login session.
2. Redirect the browser to `authorization_endpoint` with: `client_id`, `redirect_uri`, `response_type=code`, `scope=openid email profile ai:generate`, `state`, `nonce`, `code_challenge`, `code_challenge_method=S256`.
3. B4M signs the user in if needed. The first time a user signs in to your app, B4M shows a consent screen. An approval is remembered for your app, so later sign-ins redirect straight back; a request that adds a scope the user has not approved yet shows the screen again. Send `prompt=consent` to show the screen again.
4. B4M redirects to your `redirect_uri` with `?code=...&state=...`. If the user denies consent, you get `?error=access_denied&state=...` instead. Other errors (an unknown client, a `redirect_uri` that is not registered, a scope your client is not allowed) are shown on the B4M page and **do not** redirect back to you.

`redirect_uri` must match one of your registered redirect URIs exactly.

Add `me:read` to `scope` if you will read the user's state (section 7). Request every API scope you will ever exchange for: where the consent check is enforced (section 5), a scope the user never consented to is rejected at the exchange, and the fix is to send the user through this request again with that scope included.

### The code exchange

On your callback, check that `state` matches the stored value, then POST to `token_endpoint` from your **server**, as a form or JSON body:

| Parameter       | Value                                                                   |
| --------------- | ----------------------------------------------------------------------- |
| `grant_type`    | `authorization_code` (see below for `refresh_token`)                    |
| `code`          | from the callback                                                       |
| `redirect_uri`  | the same value as in the authorization request                          |
| `client_id`     | your client id                                                          |
| `client_secret` | your client secret (sent in the body; HTTP Basic auth is not supported) |
| `code_verifier` | the stored PKCE verifier                                                |

Codes live for 10 minutes and are single-use. The token endpoint allows 20 requests per minute per IP. A wrong secret returns 401 `invalid_client`, an unknown `client_id` or unregistered `redirect_uri` returns 401 `unauthorized_client`, and a code whose grant the user has since revoked returns 400 `access_denied`.

The response is `{ access_token, id_token, token_type: "Bearer", expires_in, scope }`. If you requested the `offline_access` scope (and the user consented), it also includes a `refresh_token`; see "Refresh tokens" below.

### Verify the ID token

The ID token is an RS256 JWT with a `kid` header. Verify it before you trust it:

- the signature, against the keys at `jwks_uri`,
- `iss` equals the discovery `issuer`,
- `aud` equals your `client_id`,
- `exp` has not passed,
- `nonce` equals the value you stored.

Its claims are `sub` (the stable B4M user id), `iss`, `aud`, `iat`, `exp` and `nonce`, plus `email` with the `email` scope and `name` and `picture` with the `profile` scope (`picture` is omitted when the user has none). Key your own user records on `sub`.

**Keep the ID token on your server.** You need it again for the billing exchange in section 5.

### Sessions and lifetimes

Currently the access token lives 30 minutes and the ID token 1 hour; always trust `expires_in` and the token's `exp` rather than these numbers. Give the browser your own HttpOnly session cookie and keep every B4M token server-side.

Without a refresh token, when the ID token expires you send the user through `authorization_endpoint` again. A user who is still signed in to B4M and has already consented is redirected straight back with a new code, without seeing a B4M page.

The B4M access token is only good for `GET {issuer}/api/oauth/userinfo`, which returns `sub`, `email` and `email_verified` (email scope), and `name` and `picture` (profile scope). Every other B4M API rejects it. To call AI or account APIs, use the exchange in section 5.

### Refresh tokens

Add `offline_access` to the requested `scope` to get a refresh token. The user sees it on the consent screen as "Stay connected to your account when you are not using the app". Any registered third-party client may request it.

To refresh, POST to `token_endpoint` from your server:

| Parameter       | Value                                                                       |
| --------------- | --------------------------------------------------------------------------- |
| `grant_type`    | `refresh_token`                                                             |
| `refresh_token` | the most recent refresh token you received                                  |
| `client_id`     | your client id                                                              |
| `client_secret` | your client secret (confidential clients only)                              |
| `scope`         | optional; a subset of the original scopes, to narrow this response's tokens |

The response is `{ access_token, id_token, refresh_token, token_type: "Bearer", expires_in, scope }`. The new ID token has no `nonce`.

Refresh tokens **rotate on every use**:

- Store the new `refresh_token` from every response and discard the old one. The old one stops working immediately.
- **Serialize refreshes per token.** Presenting a refresh token that has already been used is treated as theft: B4M revokes the whole token family, including the newest token, and returns 400 `invalid_grant`. Two workers refreshing the same token at once will log the user out. If you lose a refresh response, send the user through `authorization_endpoint` again.
- A refresh token expires after 30 days without use, and in any case 90 days after the original authorization. Then the user must authorize again.

A refresh returns 400 `invalid_grant` when the token is unknown, expired, reused or revoked, when the user revoked your app, signed out everywhere or reset their password, or when the account is suspended. A wider `scope` than the original returns 400 `invalid_scope`. A bad or missing client secret returns 401 `invalid_client`.

Refreshes are rate-limited per client, not per IP, so one backend can refresh for all of your users: up to 600 refreshes per minute per `client_id`. Over that, B4M returns 429 `temporarily_unavailable` with a `Retry-After` header. Wait that many seconds and retry with the same refresh token; a 429 does not use the token up.

The `/api/oauth/refresh` endpoint and the device flow serve first-party B4M clients only (the B4M CLI and desktop app). They are not available to third-party apps.

Users can review and revoke the apps they have granted access to from their B4M account.

## 4. Register a client

Every app needs a registered OAuth client. A client record has:

| Field                     | Meaning                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| `clientId`                | your public client id, generated at registration                                            |
| client secret             | generated at registration and shown once; B4M stores only a hash                            |
| `name`                    | your app's name, shown on the consent screen                                                |
| `redirectUris`            | the exact callback URLs B4M may redirect to                                                 |
| `allowedScopes`           | the scopes your client may request, including at the token exchange                         |
| `tokenEndpointAuthMethod` | `client_secret_post` (confidential) or `none` (public, PKCE only)                           |
| `clientType`              | `relying-party` for third-party apps: users see a consent screen and your tokens are scoped |
| `isActive`                | whether the client can be used                                                              |
| `federatedIdp`            | the trust config that enables the AI-token exchange (below)                                 |

The `federatedIdp` trust config for an app that signs in with B4M is:

| Field           | Value                                           |
| --------------- | ----------------------------------------------- |
| `subjectSource` | `sub` (the B4M user id is the ID token's `sub`) |
| `issuer`        | the B4M host URL (the discovery `issuer`)       |
| `audience`      | your `client_id`                                |
| `jwksUri`       | the published `jwks_uri`                        |

With that config, the client's `allowedScopes` are `openid email profile ai:generate me:read`.

### Self-hosted B4M

The exchange verifies the ID token by fetching B4M's own JWKS over HTTPS from inside the `app` container. So it works only when B4M serves its public URL over HTTPS with a publicly trusted certificate (the [Caddy setup](../self-host/security.md#path-b-public-domain-with-the-bundled-caddy-proxy), with `APP_URL=https://<your-domain>`). On a plain `http://` install, or with a self-signed certificate, every exchange fails with 401 `invalid_grant`.

If the install has no admin user yet, register clients with the seed script. A stock install pulls images and has no Node toolchain, so on the host first install Node 24 and pnpm, then run `pnpm install --filter @bike4mind/scripts...` from the repository root. One pass registers the client with its trust config. The compose network's `mongo` hostname does not resolve from the host, so use the published port with `directConnection=true`. If you set `MONGO_HOST_PORT` in `.env.selfhost`, use that port instead of 27017:

```bash
MONGODB_URI="mongodb://localhost:27017/bike4mind?replicaSet=rs0&directConnection=true" \
CLIENT_NAME="My App" \
REDIRECT_URIS="https://app.example.com/callback" \
FEDERATED_SUBJECT_SOURCE=sub \
FEDERATED_ISSUER="https://<your-b4m-host>" \
FEDERATED_JWKS_URI="https://<your-b4m-host>/api/oauth/jwks" \
  pnpm --filter @bike4mind/scripts exec tsx src/seed-oauth-client.ts
```

- `REDIRECT_URIS` is comma-separated.
- `FEDERATED_ISSUER` must equal the discovery `issuer` exactly (no trailing slash), or every exchange fails with 401 `invalid_grant`.
- `FEDERATED_AUDIENCE` can be omitted with `FEDERATED_SUBJECT_SOURCE=sub`; it defaults to the generated `client_id`.
- `CLIENT_TYPE` defaults to `relying-party`. Leave it.
- The script prints the `client_id` (shaped `b4m_<name>_<hex>`) and the client secret **once**. Store the secret in your app's secret manager.
- The script is idempotent by name: if a client with that `CLIENT_NAME` exists, it changes nothing.
- It always creates a confidential client. That is what you want: the AI-token exchange requires a client secret.

With the script, register the trust config in the same run. To add it to an existing client later, use the admin console, which lets you set the scopes in the same edit. A raw database edit that adds `federatedIdp` leaves `allowedScopes` without `ai:generate` and `me:read`, and the exchange then fails with 403 `invalid_scope`.

An admin can also register, edit, deactivate and rotate clients from the admin console (Trust and safety > OAuth clients), which applies the same rules as the script. Editing a client changes its redirect URIs, active state, allowed scopes and federated trust config. The opt-in scopes, `federated:admin-status`, `functions:invoke`, and `functions:author`, can be ticked only on a federated relying-party client. Turning federation on in the form ticks `ai:generate` and `me:read`. The script remains the fallback for installs that have no admin user yet.

Removing a scope takes effect at once for every user of the client. An app that still requests a removed scope gets 400 `invalid_scope` at `/authorize`. Grants users already approved are kept, but `ai-token` and `federated-admin` calls that need a removed scope return 403 `invalid_scope`, because the client no longer has it. The admin console asks you to confirm before it removes a scope or turns federation off.

Redirect URIs must be https (http only for localhost, 127.0.0.1 and [::1]); when you edit a client, URIs it already stores are kept even if they predate these rules, and only newly-added ones are checked.

A stock self-hosted stack does not expose the completions API (`/api/ai/v1/completions`) on its public origin, so your app's completion calls return 404. Add this route inside the existing site block in `selfhost/caddy/Caddyfile`, before the catch-all `handle { reverse_proxy app:3000 }` (see [the sample in the Caddyfile](https://github.com/bike4mind/bike4mind/blob/main/selfhost/caddy/Caddyfile)):

```caddyfile
@completions path /api/ai/v1/completions
handle @completions {
	reverse_proxy chatcompletion:8080
}
```

Keep it a `handle` block: a bare `reverse_proxy @completions` loses to the catch-all and still 404s. Then change `CHAT_COMPLETION_PUBLIC_URL` in `.env.selfhost` from its `http://localhost:8788` default to `https://<your-domain>`, so the CLI is pointed at the public origin too.

Set `OAUTH_RSA_PRIVATE_KEY` (a base64-encoded RSA private key PEM) to the same value on every instance. Generate one with `openssl genrsa 2048 | base64 | tr -d '\n'`. Without it, each process generates its own signing key at startup, so ID tokens stop verifying after a restart and verify only intermittently across replicas.

Caddy and the app read these files only at startup, so recreate both containers after the edits:

```bash
docker compose -f compose.selfhost.yaml -f compose.caddy.yaml \
  --env-file .env.selfhost --profile proxy up -d --force-recreate caddy app
```

### Hosted B4M

Registration on hosted B4M is done by the maintainers on request and is not self-serve yet. Open an issue on the [Bike4Mind GitHub repository](https://github.com/bike4mind/bike4mind/issues) with your app's name and redirect URIs, and never post a secret in the issue.

## 5. Bill the user, not yourself

To run AI on a user's behalf, your server exchanges that user's B4M ID token for a short-lived B4M API key that bills **the user's** credits.

### The exchange

`POST https://<your-b4m-host>/api/oauth/ai-token` with a JSON body:

| Field           | Value                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `client_id`     | your client id                                                                                                                 |
| `client_secret` | your client secret (always required, so call this from your server only)                                                       |
| `id_token`      | the user's B4M ID token from sign-in                                                                                           |
| `scope`         | optional, space-separated from `ai:generate`, `me:read`, `functions:invoke`, and `functions:author`; defaults to `ai:generate` |

Every requested scope must be in your client's `allowedScopes`, and the user must have consented to it in the authorization request (section 3). Hosted B4M enforces the consent check. On a self-hosted deployment it is warn-only unless the operator sets `OAUTH_AI_TOKEN_ENFORCE_GRANT=true`; set it, and do not rely on the lenient default.

#### The functions scopes

An admin can grant your client `functions:invoke` and `functions:author`, one client at a time; neither is ever a default. Request each in the authorization request beside `ai:generate`, and the consent screen names it in plain words. The exchange then mints one key holding every scope you asked for, and the key reaches the [Functions](../api/functions.md) routes and the routes its other scopes already reach, nothing else. The consent check is always enforced for an exchange that asks for a functions scope, on every deployment.

A key the user creates in their profile follows a stricter rule: a functions scope shares that key only with the other functions scope. An exchanged key may carry them beside `ai:generate` and `me:read` because it lives 15 minutes, belongs to one user and one client, and reaches only the routes that name one of its scopes.

A successful response is:

```json
{ "api_key": "b4m_live_...", "token_type": "ApiKey", "expires_in": 900, "scope": "ai:generate" }
```

The key currently lives 15 minutes; use `expires_in` rather than hard-coding 900. Send it as `Authorization: Bearer b4m_live_...` (the `x-api-key` header is accepted for older callers).

#### With the SDK

`@bike4mind/sdk` wraps the exchange. Run it on your server only, since it sends the client secret. It returns `{ apiKey, expiresAt, scope }` and throws `B4mApiError` on failure, with `errorCode` set to the OAuth `error` and `message` to its `error_description`:

```ts
import { B4mApiError, exchangeIdToken } from '@bike4mind/sdk';

try {
  const { apiKey, expiresAt } = await exchangeIdToken({
    baseUrl: 'https://your-b4m-host',
    clientId,
    clientSecret,
    idToken,
    signal: AbortSignal.timeout(10_000),
  });
} catch (error) {
  if (error instanceof B4mApiError) {
    error.status; // 429: pause minting for error.retryAfterSeconds
    error.errorCode; // e.g. 'invalid_grant': the user must sign in again
  }
}
```

The ID token must still be valid when you exchange it. Once it expires, re-authorize the user (section 3) before you can mint another key. A 403 `access_denied` for missing consent also needs re-authorization, and only helps if the new authorization request includes the API scopes you exchange for.

| Response                      | Meaning                                                                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 401 `invalid_client`          | unknown `client_id` or wrong secret                                                                                                          |
| 403 `subscription_required`   | the deployment limits API key access to paid plans and the user has no qualifying subscription                                               |
| 403 `access_denied`           | the client has no trust config, the user has not consented to these scopes, or the user has not accepted the B4M terms                       |
| 403 `invalid_scope`           | a requested scope is not `ai:generate` or `me:read`, or is not allowed for this client                                                       |
| 401 `invalid_grant`           | the ID token is invalid or expired, or its subject is not a B4M user                                                                         |
| 400 `invalid_request`         | the body is malformed, `scope` is empty, or the user has reached their cap on API keys                                                       |
| 429                           | rate limited (300 per minute per client, and per IP); both send `Retry-After`                                                                |
| 503 `temporarily_unavailable` | B4M could not look up this user's consent (only where the consent check is enforced); retry that user after a short delay (no `Retry-After`) |
| other 5xx                     | an unexpected B4M failure; retry with backoff, and do not ask the user to re-authorize                                                       |

The per-client and per-IP limits return different 429 bodies, so branch on the status and `Retry-After`, not the `error` field.

### One live key per user: cache it in one place

Every successful exchange **revokes the previous key** minted for the same user and app. At most one key is live per (user, app) pair. That has consequences:

- Cache one key per user and reuse it until it is close to expiry. Do not mint per request.
- Keep that cache in **one place**, and let only one mint per user be in flight at a time. Two concurrent cold-cache requests in the same process otherwise each mint, and the second revokes the first. If two processes each mint for the same user, each mint revokes the other's key, the next request fails, both re-mint, and the loop never converges. A multi-instance deployment needs a shared cache (for example Redis) keyed by user id, or a single service that owns minting.
- Never "evict and retry" a rejected key across processes for the same reason.

### Safeguards

- **Expiry skew.** Re-mint shortly before `expires_in` runs out (for example 60 seconds early), not after a request fails.
- **Default lifetime.** If `expires_in` is ever missing, assume the 900-second default rather than caching forever.
- **Negative cache.** After a 400, 401 or 403 from the exchange, remember the failure for that ID token briefly instead of retrying on every request, and log the `error` and `error_description` to tell the cases apart. `invalid_grant`, and an `access_denied` for missing consent, mean the user must sign in again (with the API scopes included). `access_denied` with "Policy acceptance required" means the user must accept the B4M terms in B4M; re-authorizing does not help. `invalid_client`, `invalid_scope` or a missing trust config mean your client is misconfigured. A 400 `invalid_request` is a malformed request or the user's API-key cap. `subscription_required` is a user state too: the user needs a qualifying plan, and re-authorizing does not help. A 429 or 5xx is different. A 429 is client-wide, so pause every mint for its `Retry-After` seconds (or a default when it is absent). A 5xx is a B4M-side failure (a 503 affects only that user) and carries no `Retry-After`; retry that user after a short delay, and do not ask them to re-authorize.
- **Timeout.** Bound the exchange call with a timeout so a slow B4M does not hang your request path.
- **One re-mint.** If B4M rejects a cached key, mint once and retry once. If that fails too, surface the error. Re-mint only if the rejected key is still the cached one: if another request already replaced it, use the replacement, or your re-mint revokes it.

Revoking your app's access in B4M stops new exchanges wherever the consent check is enforced (hosted B4M, or `OAUTH_AI_TOKEN_ENFORCE_GRANT=true`), but a key already minted stays valid until it expires (up to 15 minutes).

## 6. Handle "out of credits"

### Before you start

`GET https://<your-b4m-host>/api/v1/credits` with the user's `ai:generate` key returns `{ "balance": 31667 }`. Use it as an advisory pre-flight check before a batch of work, not as a gate: when the deployment does not enforce credits (the self-hosted default), balances can sit at 0 while completions succeed. The completion's own `insufficient_credits` answer below is the authoritative signal. A 401 means the key itself was rejected (see "One re-mint" above).

### During a completion

`POST /api/ai/v1/completions` checks everything it can before it opens the stream: the JSON body, the key and its scopes, the rate limit, the model and the user's credits. Any of those failing returns a JSON error with a real HTTP status and no stream:

Every status code and its `errorCode` values are listed in the [in-app API reference](https://app.bike4mind.com/api/v1/docs). Branch on the status and `errorCode`, never on the `error` prose. A key missing a scope is a 403 and `required_scopes` names the scopes. Without it, the account may be suspended or under a dispute (contact support), or a JWT caller may need to enroll in MFA in the web app.

Out of credits is a 422 with `errorCode: "insufficient_credits"` (never 402). A failure body also carries `request_id`, which arrives as the `X-Request-ID` header too.

Retry summary: a 400 `invalid_request` must not be retried unchanged. A 429 is retried after the `Retry-After` seconds. A 503, including `provider_not_configured` (the model's provider is not configured here, or a self-hosted model server such as Ollama or local image is unreachable), is retried later or with another model.

Once the stream opens the status is 200 and stays 200. A failure after that point arrives as one in-band event:

```json
{ "type": "error", "message": "...", "requestId": "...", "code": "provider_error" }
```

- `code: "insufficient_credits"`: the user ran out of credits mid-generation. Prompt them to top up their B4M balance.
- `code: "invalid_request"`: the model provider rejected your request. Change the request or choose another model; do not retry it unchanged. The provider's own response body is never forwarded.
- `code: "provider_rejected"`: the model provider refused B4M's credentials. Your key is fine; retry later or pick another model.
- `code: "content_blocked"`: the model declined the request. Retrying the same prompt gets the same answer; rephrase it or pick another model.
- `code: "provider_error"`: the model provider failed. Retry, or pick another model. The provider's own response body is never forwarded.
- `code` absent, or any other `code`: show `message` and log `requestId`.

The stream opens with keep-alive comments and a `{ "type": "meta", "requestId": "..." }` event; ignore both. Text arrives as `content` events with a `text` field. With a reasoning model, the text can contain `<think>...</think>` spans (possibly several) holding the model's reasoning; strip them before you show the reply, and never show or log a `thinking` field. A successful stream ends with `data: [DONE]`. An `error` event is terminal and is not followed by `[DONE]`; a stream that ends with neither is incomplete. Check the terminal event's `stopReason` too: `max_tokens` means the reply was truncated, even when `[DONE]` follows. Handle other non-success reasons as an incomplete or unusable reply; see the [streaming guide](../api/completions/streaming.md).

Branch on `code`, never on `message`, which is prose and can change. (The JSON, non-streaming B4M APIs report the credit condition the same way this endpoint does before the stream: HTTP 422 with `errorCode: "insufficient_credits"`.)

### Short replies from reasoning models

A reasoning model spends tokens thinking before it writes the visible reply, and those thinking tokens count against `max_tokens`. With a small budget the model can use all of it on reasoning and the stream ends with no visible text.

For a short streamed reply, set a small `max_tokens` and turn thinking off with `reasoningEffort: "none"`:

```json
{
  "model": "claude-sonnet-5",
  "messages": [{ "role": "user", "content": "Summarize this in one sentence: ..." }],
  "stream": true,
  "max_tokens": 800,
  "options": { "reasoningEffort": "none" }
}
```

Otherwise, omit `max_tokens` on reasoning models and let B4M size the ceiling.

On a model that cannot turn thinking off, `none` falls back to the lowest effort, so the model still reasons a little and a very small `max_tokens` can still come back short. Adapters that do not support the field ignore it. See the `reasoningEffort` field of the completions request in the API reference (`https://<your-b4m-host>/api/v1/docs`, spec at `/api/v1/openapi.json`) for the allowed values (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`) and the per-adapter behavior.

## 7. Read the user's state

Request `me:read` at the exchange (`scope: "ai:generate me:read"`) and call `GET https://<your-b4m-host>/api/v1/me`:

```json
{
  "id": "...",
  "name": "Ada Lovelace",
  "tier": "basic",
  "subscription": {
    "plan_name": "Professional",
    "price_id": "price_123",
    "interval": "monthly",
    "current_period_ends_at": "2026-10-18T00:00:00.000Z"
  },
  "credits": { "balance": 31667 },
  "entitlements": ["base"]
}
```

- `id` is the same stable B4M user id as the ID token's `sub`.
- `tier` is one of `free`, `basic`, `pro`, `other`. Use `tier != "free"` for "is this user paying" and `subscription?.price_id` for which product; tier names do not track a plan's marketing name.
- `subscription` is `null` when the user has none, and can also be `null` for a paying user (for example `tier: "other"`, a subscriber on a retired price). Do not treat `null` as "not paying".
- `credits.balance` is the user's personal balance, the same number as `GET /api/v1/credits`.

### Is this user a B4M admin?

A federated app that runs its own ops console can ask whether its signed-in user is a B4M admin, instead of keeping a separate admin list. `POST https://<your-b4m-host>/api/oauth/federated-admin` takes the same client auth and ID token as the exchange in section 5:

| Field           | Value                                 |
| --------------- | ------------------------------------- |
| `client_id`     | your client id                        |
| `client_secret` | your client secret (server-side only) |
| `id_token`      | the ID token for your logged-in user  |

The response is `{ "is_admin": boolean }`. Nothing is minted; a subject that resolves to no B4M user, or to a blocked account, is simply not an admin.

This is gated on the opt-in `federated:admin-status` scope, which is **not** one of the scopes section 5 exchanges for. Two things must be true: an operator has added the scope to your client's `allowedScopes`, and the user's grant covers it, which means requesting it in the authorization request (section 3). The grant is enforced with no grace period, so users who consented before the scope existed must re-authorize before this endpoint answers for them. The scope is available only to relying-party clients; a first-party client is refused outright.

Errors follow section 5: 400 `invalid_request` for a malformed body, 401 `invalid_client`, 401 `invalid_grant` for a bad or expired ID token, 403 `access_denied` when the client has no trust config or the user's grant does not cover `federated:admin-status` (re-authorize with the scope), 403 `invalid_scope` when the client is not registered for the scope or is not a relying party, 429 with `Retry-After` at 300 requests per minute per client, and 503 `temporarily_unavailable` when the grant cannot be read (retry; do not re-authorize). Cache the answer per user for a few minutes rather than asking on every request.

## 8. What not to do

- Never send the client secret or a minted `b4m_live_` key to the browser. Both stay on your server.
- Never put credentials in URLs, query strings or fragments.
- Never log a full key. Log its first few characters, or the `requestId`.
- Never pay for users' work with a single "house" API key of your own. Use the exchange so each user is billed for their own usage.
- Never match on error `message` text. Use `code` / `errorCode`.
- Never skip `state`, `nonce` or PKCE.
- Never send the OAuth access token to any B4M route other than `userinfo`. It is not an API credential. To call AI or account APIs, exchange the **ID token** at `/api/oauth/ai-token` (section 5) and use the `b4m_live_` key you get back. A relying-party client that sends the access token to completions is refused; a client still classified first-party receives a full session token from `/api/oauth/token`, which works but is a full-account credential and must not be used this way.

## 9. Worked example

A minimal server-side flow in TypeScript, run as an ES module (`"type": "module"`, since it uses top-level `await`), using Node 18+ (`fetch`, `crypto`), [`@bike4mind/sdk`](https://www.npmjs.com/package/@bike4mind/sdk) for the key exchange and [`jose`](https://github.com/panva/jose) for ID-token verification. Session storage and the HTTP framework are left to you: `session` stands for your server-side session store.

### Setup

```ts
import crypto from 'node:crypto';
import { B4mApiError, exchangeIdToken } from '@bike4mind/sdk';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const B4M = 'https://your-b4m-host';
const CLIENT_ID = process.env.B4M_CLIENT_ID!;
const CLIENT_SECRET = process.env.B4M_CLIENT_SECRET!; // server-side only
const REDIRECT_URI = 'https://app.example.com/callback';

const discovery = await fetch(`${B4M}/.well-known/openid-configuration`).then(r => r.json());
const JWKS = createRemoteJWKSet(new URL(discovery.jwks_uri));

const b64url = (buf: Buffer) => buf.toString('base64url');
```

### Login: redirect to B4M with PKCE

```ts
function login(session: Record<string, string>): string {
  const state = b64url(crypto.randomBytes(16));
  const nonce = b64url(crypto.randomBytes(16));
  const codeVerifier = b64url(crypto.randomBytes(32));
  const codeChallenge = b64url(crypto.createHash('sha256').update(codeVerifier).digest());
  Object.assign(session, { state, nonce, codeVerifier });

  const url = new URL(discovery.authorization_endpoint);
  url.search = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: 'openid email profile ai:generate',
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  }).toString();
  return url.toString(); // redirect the browser here
}
```

### Callback: exchange the code and verify the ID token

```ts
async function callback(session: Record<string, string>, query: URLSearchParams) {
  if (query.get('error')) throw new Error(`Sign-in failed: ${query.get('error')}`);
  if (!query.get('state') || query.get('state') !== session.state) throw new Error('State mismatch');

  const res = await fetch(discovery.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: query.get('code')!,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code_verifier: session.codeVerifier,
    }),
  });
  if (!res.ok) throw new Error(`Token exchange failed: ${res.status}`);
  const { id_token } = await res.json();

  const { payload } = await jwtVerify(id_token, JWKS, { issuer: discovery.issuer, audience: CLIENT_ID });
  if (payload.nonce !== session.nonce) throw new Error('Nonce mismatch');

  // Keep the ID token server-side; it is needed for the billing exchange.
  return { userId: payload.sub!, idToken: id_token };
}
```

### A per-user key cache

```ts
type CachedKey = { key: string; expiresAt: number };
const keys = new Map<string, CachedKey>();
const inFlight = new Map<string, { idToken: string; promise: Promise<string> }>(); // userId -> mint in progress
// Keyed by ID token, so a fresh sign-in is not blocked by a failure on the old token.
const failures = new Map<string, { until: number; reason: 'rejected' | 'unavailable'; detail: string }>();
let clientBackoffUntil = 0; // a 429 from the exchange pauses minting for every user

const SKEW_MS = 60_000;
const NEGATIVE_TTL_MS = 60_000;
const RETRY_5XX_MS = 5_000;

// Every mint revokes the user's previous key, so concurrent callers share one in-flight
// mint, and a caller whose key was rejected passes it as rejectedKey so it re-mints only if
// nobody has replaced that key yet. With several instances, move this state to a shared
// store keyed by userId, or two minting processes fight.
async function getUserKey(userId: string, idToken: string, { rejectedKey = '' } = {}): Promise<string> {
  const cached = keys.get(userId);
  const usable = cached && cached.expiresAt - SKEW_MS > Date.now() && cached.key !== rejectedKey;
  if (usable) return cached.key;
  const pending = inFlight.get(userId);
  if (pending) {
    // Another session's token may be the one that fails; then mint with ours.
    if (pending.idToken === idToken) return pending.promise;
    return pending.promise.catch(() => getUserKey(userId, idToken, { rejectedKey }));
  }

  const promise = mintKey(userId, idToken).finally(() => inFlight.delete(userId));
  inFlight.set(userId, { idToken, promise });
  return promise;
}

async function mintKey(userId: string, idToken: string): Promise<string> {
  const now = Date.now();
  // O(n) per mint; use a TTL cache if you track many failed tokens.
  for (const [token, f] of failures) if (f.until <= now) failures.delete(token);
  if (clientBackoffUntil > now) throw new Error('B4M asked us to back off; retry later');
  const failure = failures.get(idToken);
  if (failure?.reason === 'rejected') throw new Error(`Exchange recently failed: ${failure.detail}`);
  if (failure) throw new Error('B4M temporarily unavailable; retry later');

  try {
    const { apiKey, expiresAt } = await exchangeIdToken({
      baseUrl: B4M,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      idToken,
      scope: 'ai:generate',
      signal: AbortSignal.timeout(10_000),
    });
    keys.set(userId, { key: apiKey, expiresAt: expiresAt.getTime() });
    return apiKey;
  } catch (error) {
    if (!(error instanceof B4mApiError)) throw error;
    // Log this: it tells "re-authorize the user" apart from "fix your client config".
    const detail = `${error.status} ${error.errorCode ?? ''} ${error.message}`.trim();
    if (error.status === 429) {
      const retryAfterS = error.retryAfterSeconds ?? NEGATIVE_TTL_MS / 1000;
      clientBackoffUntil = Date.now() + retryAfterS * 1000;
    } else if (error.status >= 500) {
      // A B4M-side failure (503: this user's consent lookup failed): retry them shortly, without
      // pausing everyone or asking them to re-authorize. 5xx responses carry no Retry-After.
      failures.set(idToken, { until: Date.now() + RETRY_5XX_MS, reason: 'unavailable', detail });
    } else {
      failures.set(idToken, { until: Date.now() + NEGATIVE_TTL_MS, reason: 'rejected', detail });
      keys.delete(userId);
    }
    throw new Error(`ai-token exchange failed: ${detail}`);
  }
}
```

### A streamed completion that handles "out of credits"

```ts
class OutOfCreditsError extends Error {}
class RateLimitedError extends Error {
  constructor(readonly retryAfterS: number) {
    super(`Rate limited; retry in ${retryAfterS}s`);
  }
}

async function checkBalance(key: string): Promise<Response> {
  return fetch(`${B4M}/api/v1/credits`, { headers: { Authorization: `Bearer ${key}` } });
}

async function complete(userId: string, idToken: string, prompt: string): Promise<string> {
  let key = await getUserKey(userId, idToken);

  // Pre-flight: a 401 here means the cached key was rejected. Re-mint exactly once.
  // The balance is advisory; the completion's own insufficient_credits answer is authoritative.
  let pre = await checkBalance(key);
  if (pre.status === 401) {
    key = await getUserKey(userId, idToken, { rejectedKey: key });
    pre = await checkBalance(key);
  }
  if (pre.status === 401) throw new Error('B4M rejected a freshly minted key');
  if (!pre.ok) console.warn(`Balance check failed (${pre.status}); continuing, it is advisory`);
  else if ((await pre.json()).balance <= 0) console.warn(`User ${userId} shows a zero balance`);

  const res = await fetch(`${B4M}/api/ai/v1/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-opus-4-8', // pick a model from the API reference
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  if (!res.ok) {
    // Failures found before the stream opens are JSON with a real status.
    const err: { error?: string; errorCode?: string; request_id?: string } = await res.json().catch(() => ({}));
    if (err.errorCode === 'insufficient_credits') throw new OutOfCreditsError(err.error);
    if (res.status === 429) throw new RateLimitedError(Number(res.headers.get('Retry-After')) || 60);
    throw new Error(
      `Completion failed (${res.status} ${err.errorCode ?? ''}, request_id ${err.request_id}): ${err.error}`
    );
  }
  if (!res.body) throw new Error('Completion response had no body');

  // From here the status is 200; a failure arrives as an error event.
  let text = '';
  let stopReason: string | undefined;
  let buffer = '';
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      buffer += decoder.decode(r.value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        // Reasoning models wrap their reasoning in <think> spans; never show it to users.
        if (data === '[DONE]') {
          if (stopReason === 'max_tokens') throw new Error('Completion was truncated; increase max_tokens');
          if (stopReason && !['end_turn', 'stop', 'stop_sequence'].includes(stopReason)) {
            throw new Error(`Completion did not finish with an answer: ${stopReason}`);
          }
          return text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
        }
        const event = JSON.parse(data);
        if (event.type === 'error') {
          if (event.code === 'insufficient_credits') throw new OutOfCreditsError(event.message);
          throw new Error(`Completion failed (requestId ${event.requestId}): ${event.message}`);
        }
        if (typeof event.stopReason === 'string') stopReason = event.stopReason;
        if (event.type === 'content') text += event.text;
      }
    }
    throw new Error('Completion stream ended without [DONE]');
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}
```

Catch `OutOfCreditsError` in your UI and send the user to top up their B4M balance. On `RateLimitedError`, wait `retryAfterS` seconds before retrying. For a model that reasons inside its output budget, omitting `max_tokens` lets B4M size the ceiling.

## Further reading

- The API reference: `https://<your-b4m-host>/api/v1/docs` (spec at `/api/v1/openapi.json`).
- [Federated AI-token exchange](https://github.com/bike4mind/bike4mind/blob/main/docs/architecture/federated-ai-token-exchange.md): the server-side design of the exchange endpoint.
