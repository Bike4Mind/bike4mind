---
title: Authentication & Authorization
description: Choose between an API key and a JWT, send your credential, give a key the right scopes, and replace or revoke a key.
sidebar_position: 13
last_reviewed: 2026-12-16
---

# Authentication & Authorization

Use an API key to call the API from your own code. This page covers how to send it, what scopes do, and when a JWT is needed instead.

## API key or JWT

| Credential | Use it for | What limits it |
| --- | --- | --- |
| API key (`b4m_live_...`) | Scripts, servers and integrations | The scopes and rate limits set on the key |
| JWT access token | Requests from a signed-in Bike4Mind app session | The signed-in user's own access. Scopes do not apply |

Both act as a user: a request sees what that user can see. Most endpoints accept either. Some accept only a JWT, such as briefs, assistant instructions and approving a held publish action. In the [OpenAPI document](https://app.bike4mind.com/api/v1/openapi.json), those list only `jwtAuth` under `security`. The few endpoints with an empty `security` list, such as `GET /api/v1/whats-new`, need no credential.

A session's JWT expires after 30 minutes, so it is a poor fit for a script.

To build an app where other people sign in with their Bike4Mind account, follow [Building on B4M](../developers/building-on-b4m.md). The OAuth access token your app gets there is not an API credential; that guide shows how to exchange the ID token for an API key.

## Send the credential

Create a key as described in [Call the API from a script](../tutorials/call-the-api-from-a-script.md#1-create-an-api-key), then send it as a bearer token:

```bash
curl https://app.bike4mind.com/api/v1/me \
  -H "Authorization: Bearer $B4M_API_KEY"
```

A JWT goes in the same header. A token that starts with `b4m_` is read as an API key, and anything else as a JWT. The older forms `x-api-key: <key>` and `Authorization: ApiKey <key>` also work for API keys.

Call the API from a server, not from a browser: the key is a secret.

## Scopes

A scope has the form `resource:action`, such as `agents:read`. When an endpoint lists several in `x-required-scopes`, the key needs any one of them. [API reference](./reference.md#what-to-look-up-there) shows where to find that list.

A key without a required scope gets `403`, and the body names what the endpoint accepts:

```json
{
  "error": "Insufficient API key permissions",
  "required_scopes": ["agents:write"],
  "request_id": "..."
}
```

If the body also has `also_required_scopes`, the key needs every scope in that list too.

On most endpoints, responses to a valid key, including this `403`, carry an `X-Api-Key-Scopes` header with the scopes the key holds. `GET /api/v1/me` is an easy place to read it.

When you create a key, the **Read-only** preset selects read scopes and **Read & write** adds write scopes. Neither includes `ai:chat` or `ai:generate`, so select those yourself, or use **Full access**, for a key that runs models.

## Replace or revoke a key

You manage keys on the **API Keys** tab where you created them:

- **Rotate key** issues a new secret and the old one stops working. The key keeps its scopes.
- **Revoke key** turns the key off.
- To use other scopes, create a new key and revoke the old one.

A key lasts until you revoke it unless you pick an **Expiration** under **Advanced settings** when you create it. An **MCP** key always expires.

## When a credential is refused

- `401`: the credential is missing, invalid, expired or revoked. Get a new token, or check the key.
- `403`: the credential is valid, but not for this request. The body says why: see [When access is refused](./errors.md#when-access-is-refused).

An administrator can limit API keys to accounts with a paid subscription or purchased credits. That is the default, except on a self-hosted instance. See [Completions authentication](./completions/authentication.md).

## Next steps

- [Error handling](./errors.md) - what to do with each kind of failure.
- [SDKs & Examples](./examples.md) - a small client you can copy.
- [Bike4Mind MCP Server](./mcp-server.md) - create an **MCP** key for an MCP client.
