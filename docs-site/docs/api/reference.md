---
title: API reference
description: Where the generated API reference lives, how to find an endpoint's fields, status codes and scopes in it, and how list endpoints page.
sidebar_position: 2
last_reviewed: 2026-12-16
---

# API reference

**The API reference is [app.bike4mind.com/api/v1/docs](https://app.bike4mind.com/api/v1/docs).** It is generated from the contracts that define the public endpoints, so use it, not the guides here, for an endpoint's parameters, fields and status codes. An endpoint that is not in it is not part of the public API.

The same reference as an OpenAPI document is at [app.bike4mind.com/api/v1/openapi.json](https://app.bike4mind.com/api/v1/openapi.json). A self-hosted instance serves both at the same paths on its own domain.

## What to look up there

- **Authentication, scopes, rate limits, credits, errors and async jobs**: the introduction at the top of the reference covers what all endpoints share.
- **One endpoint**: pick its group in the sidebar, such as **AI** or **Functions**, then the endpoint.
- **The scopes an endpoint needs**: read `x-required-scopes` in the OpenAPI document. The `403` response on the endpoint's page usually names them too. When several are listed, a key needs any one of them.
- **The name to pass to the [TypeScript SDK](./sdk.md)**: `operationId` in the OpenAPI document.

## Pagination

List endpoints that page use a cursor. Pass `limit` (1 to 100, default 25), read the items from `data`, then send `next_cursor` back as `cursor` until it is `null`:

```bash
curl "https://app.bike4mind.com/api/v1/agents?limit=50&cursor=<next_cursor>" \
  -H "Authorization: Bearer $B4M_API_KEY"
```

A cursor is opaque and works only on the endpoint that issued it. A malformed cursor, or a `limit` out of range, answers `422`. When you change a filter, start again without a cursor.

To read the messages of a notebook, call `GET /api/v1/sessions/{id}/quests` and follow `next_cursor` until it is `null`.

## Query parameters

Percent-encode `[` and `]` in a query parameter name as `%5B` and `%5D`. A request whose query string has a literal bracket in a key is rejected with HTTP 400 before it reaches the API. Most HTTP clients encode the name for you when you pass parameters as a map instead of building the URL by hand.

## Bulk notebook actions

`/api/sessions/bulk` is a web app endpoint and is not in the generated reference. A request to it acts on at most 100 notebooks, whether you call it with a JWT or an API key. `DELETE` reads the ids from `sessionIds` and returns `400` with `At most 100 sessions can be deleted per request` above that. `POST` also returns `400` past 100 ids; for the `favorite` action the limit counts the distinct ids in `add` and `remove` together. To act on more notebooks, split the ids into batches of 100 and send one request per batch.

## Notebook chat history

`/api/sessions/{id}/chat` is a web app endpoint and is not in the generated reference. With no query parameters, a `GET` returns only the 10 oldest messages, and `hasMore` is `true` when the notebook has more. Pass `all=true` to get every message, or page with `pagination[page]` and `pagination[limit]` until `hasMore` is `false`. For an integration, use `GET /api/v1/sessions/{id}/quests` instead.

## Next steps

- [TypeScript SDK](./sdk.md) - call any endpoint in the reference with typed arguments.
- [API documentation](./index.md) - the guides for each feature.
