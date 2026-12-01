# Federated AI-token exchange

`POST /api/oauth/ai-token` lets a registered OAuth client trade an ID token for its
logged-in user against a short-lived, revocable API key scoped to that user.
The default scope is `ai:generate`. The app then calls `/api/ai/v1/completions` with the key as `Authorization: Bearer <key>` (`X-API-Key` is accepted as legacy), so
completions bill the user's own B4M credits ("user-pays") with no manual key paste.

Only a client whose registration carries a `federatedIdp` trust config may use the
exchange. Everything else about the endpoint (consent gate, per-client rate limit,
reuse-or-replace of the prior key, mint audit entry) is common to every client.

For the integrator-facing walkthrough (sign-in, registration, billing, worked example), see
[Building an app on Bike4Mind](../../docs-site/docs/developers/building-on-b4m.md).

## Requesting scopes

Send `client_id`, `client_secret`, and `id_token` in the POST body. The optional
`scope` field is a space-separated list; omitting it defaults to `ai:generate`.
This exchange supports only `ai:generate` and `me:read`, individually or together:

```json
{
  "client_id": "<registered client id>",
  "client_secret": "<client secret>",
  "id_token": "<user ID token>",
  "scope": "ai:generate me:read"
}
```

Every requested scope must also appear in the client's `allowedScopes`. OIDC
scopes (`openid`, `email`, `profile`) and other API-key scopes are not supported
here, even if registered. Empty or whitespace-only scope strings are rejected.
Scope validation runs before revoking the previous exchange key. A successful
exchange replaces the previous key for that user/client pair, including when the
requested scopes differ, and returns the minted scopes in the response's `scope`.

## Request quotas

A federated client registration can include an optional top-level `rateLimit`:

```json
{ "requestsPerMinute": 300, "requestsPerDay": 20000 }
```

The exchange copies the registered profile to each new key; it never accepts a
profile from the exchange request. Without a profile, keys keep the defaults of
60 requests/minute and 1,000/day. Profiles require positive whole numbers, capped
at 10,000/minute and 1,000,000/day. They do not change credit charging, balance
checks, or application run budgets.

Ordinary keys count per key. Federated exchange keys share both request counters
by the stored B4M user id and OAuth client id, across scopes, expiry, revocation,
and re-exchange. A window starts on the first request and resets 60 seconds or
24 hours later; minting another key does not restart it. Management requests
retain their separate per-key counter. Routes explicitly exempting cheap reads
from the daily quota still charge the minute quota. Admin usage reads and resets
of an exchange key address the shared user/client request counters.

API-key responses include `X-RateLimit-Limit-Minute`, `X-RateLimit-Remaining-Minute`,
`X-RateLimit-Reset-Minute`, and the corresponding `-Day` headers. Quota 429s also
include `Retry-After` in seconds; reset headers are Unix epoch seconds. Pause for
`Retry-After` rather than re-exchanging a key.

### API key access switch and the unpaid-accounts opt-out

An OAuth client can set `unpaidAccountsAllowed: false`. Its exchange keys then require
paid standing (or purchased credits), both at mint and on every use. This holds under
`all` and under `paid`. Unset means allowed. Admins, developer-tagged users and
admin-provisioned keys bypass it. `disabled` refuses everything.

The marker is the key's own `oauthExchangeClientId`, projected from trusted key
metadata. The exchange passes the client it just verified by secret. Mint and rotate of
personal keys never carry it, so personal keys and CLI login never see the opt-out.

The check order differs by mode, on purpose. Under `all`, the client lookup runs
first. The paid-standing check runs only when the client has opted out. Keys from
admitting clients, and keys with no client, do no subscription read. Under `paid`, the
client lookup runs only after the paid-standing check fails.

The lookup ignores `isActive` and is cached for 30 seconds. A missing client counts as
opted out. A lookup failure is a retryable 5xx rather than a refusal.

### Operator rollout

After deploying, use the existing audited admin OAuth-client PATCH API with the
exact registration id in each environment. Send `rateLimit` as above together
with `expectedUpdatedAt` from the admin client-list response. Preserve the trust
config, scopes, and secret. `rateLimit: null` removes the override for future
mints. Existing keys keep their stored profile until the next exchange.

For the requested higher profile, set 300/minute and 20,000/day separately on
staging and production, then read back each registration and verify a newly
exchanged key's quota headers. This document is a rollout procedure, not evidence
that either live environment has been changed. Do not identify registrations by
display name alone. Billing and limits changes remain human-merged.

## Grant enforcement and rollout

The SST `production` and `dev` stages, and preview stages, enforce grants
automatically. Other stages (e.g. self-host, local, personal stages) use grace mode unless
`OAUTH_AI_TOKEN_ENFORCE_GRANT=true`; in grace mode missing grants or scope gaps
produce warnings rather than rejection. Setting
`OAUTH_AI_TOKEN_ENFORCE_GRANT=false` (or any value other than `true`) overrides
the stage default and disables enforcement, including on `production`, `dev`
and previews.

In enforcement mode, relying-party clients need a durable OAuth grant for the
user/client pair, and the grant must cover every scope the exchange mints. An
identity-only grant (`openid/email/profile`) does not authorize any API-key scope.
First-party clients are exempt from the grant check;
client registration and policy acceptance checks still apply.

Before deployment, verify existing client registrations contain their requested
API-key scopes. Newly seeded federated clients include both supported scopes;
re-running the seed script does not update an existing registration. Check grace
warnings for relying parties that need re-authorization before enabling enforcement.

For `access_denied` due to missing grants or AI consent, send the user through the
OAuth authorization flow requesting the needed scope. Refreshing or re-exchanging
an ID token does not create a grant. A grant lookup failure returns 503 in
enforcement mode; retry after the underlying service recovers.

The self-asserted `'identities'` subject source (see below) stays accepted on every
stage, `production` and `dev` included, unless `OAUTH_AI_TOKEN_REQUIRE_SUB=true` is
set for that stage. Set it only once every live federated client uses `'sub'`.

## The two issuer shapes

The client's `federatedIdp.subjectSource` decides how the presented token is verified.

|                        | `'identities'` (default)                                     | `'sub'`                                     |
| ---------------------- | ------------------------------------------------------------ | ------------------------------------------- |
| Who signed the token   | the app's own AWS Cognito pool, which federates B4M upstream | B4M's OIDC provider                         |
| `issuer`               | `https://cognito-idp.<region>.amazonaws.com/<poolId>`        | B4M's `APP_URL`                             |
| `audience`             | the Cognito app-client id                                    | the B4M `client_id` the token was issued to |
| `jwksUri`              | optional; defaults to `${issuer}/.well-known/jwks.json`      | **required, stated explicitly**             |
| `providerName`         | required; names the `identities[]` entry to read             | unused                                      |
| `token_use`            | must be `id`                                                 | absent; not asserted                        |
| B4M user id comes from | `identities[].userId` of the matching provider               | `sub`                                       |

An app is on the `'sub'` row when it signs users in directly against B4M rather than
standing up a Cognito pool in front of it. `subjectSource` is absent (`'identities'`)
by default, which is what keeps every already-registered client on its existing code
path; the field is set explicitly at registration time, not inferred from the token.

Both shapes verify through `aws-jwt-verify`, which checks the RS256 signature against
the JWKS and asserts `iss`, `aud`, `exp` and `iat`. That is also what rejects a B4M
_access_ token presented in place of an ID token: access tokens are HS256 session JWTs
with no corresponding JWKS key.

Implementation: `apps/client/server/auth/verifyFederatedIdToken.ts`.

## JWKS URI

B4M's canonical JWKS endpoint is:

```
https://<b4m-app-url>/api/oauth/jwks
```

`/.well-known/jwks.json` is a rewrite alias for it, and the discovery document at
`/.well-known/openid-configuration` publishes the canonical form in `jwks_uri`. A
B4M-issued trust config must set `jwksUri` to that value rather than leave it to be
derived: the derivation rule belongs to Cognito's URL layout, and a config that relies
on it would break if the alias ever moved.

## Registering a client

Admins register clients from the admin console (Security > OAuth Clients), which takes the same trust config in its "Federated trust" section. Both it and `packages/scripts/src/seed-oauth-client.ts` go through `createOAuthClient` (`packages/database/src/models/auth/oauthClientAdmin.ts`), so the rules below apply to both. The script prints the `client_id` / `client_secret`; it is the fallback where no admin user exists. For a B4M-issued client:

```bash
MONGODB_URI=<uri> \
CLIENT_NAME=<name> \
REDIRECT_URIS="https://..." \
FEDERATED_SUBJECT_SOURCE=sub \
FEDERATED_ISSUER="https://<b4m-app-url>" \
FEDERATED_JWKS_URI="https://<b4m-app-url>/api/oauth/jwks" \
  pnpm --filter @bike4mind/scripts exec tsx src/seed-oauth-client.ts
```

This is a single pass: with `FEDERATED_SUBJECT_SOURCE=sub`, `FEDERATED_AUDIENCE` defaults
to the `client_id` the script generates. Register the trust config in the same run. To add it
later, edit the client in the admin console (`updateOAuthClient`), which also edits the scopes;
adding `federatedIdp` by hand in the database leaves `allowedScopes` without `ai:generate` /
`me:read`, and the exchange then returns 403 `invalid_scope`. For an external Cognito pool, omit
`FEDERATED_SUBJECT_SOURCE` (defaults to `'identities'`), and set
`FEDERATED_PROVIDER_NAME`, `FEDERATED_AUDIENCE` (the Cognito app client id) and the pool's
`FEDERATED_ISSUER` instead; leave `FEDERATED_JWKS_URI` unset.

## Failure modes

| Condition                                                                                                                                                                                                                         | Response                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| unknown client or bad `client_secret`                                                                                                                                                                                             | 401 `invalid_client`          |
| client has no `federatedIdp`                                                                                                                                                                                                      | 403 `access_denied`           |
| empty, whitespace-only, or non-string `scope`                                                                                                                                                                                     | 400 `invalid_request`         |
| scope unsupported by the exchange or absent from the client's registration                                                                                                                                                        | 403 `invalid_scope`           |
| relying-party grant missing, or requested `ai:generate` not consented (enforcement mode)                                                                                                                                          | 403 `access_denied`           |
| grant lookup fails (enforcement mode)                                                                                                                                                                                             | 503 `temporarily_unavailable` |
| per-client mint budget exhausted                                                                                                                                                                                                  | 429 `temporarily_unavailable` |
| wrong issuer, wrong audience, expired, bad signature, access token in place of an ID token, non-`id` `token_use` on an `'identities'` config, a `'sub'` config without `jwksUri`, an `'identities'` config without `providerName` | 401 `invalid_grant`           |
| subject resolves to no B4M user                                                                                                                                                                                                   | 401 `invalid_grant`           |
| user has not accepted the AUP/ToS                                                                                                                                                                                                 | 403 `access_denied`           |
