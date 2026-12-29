---
title: Error Handling
description: Read a Bike4Mind API error, decide whether to retry it, and catch failures that arrive later on an async job or an open stream.
sidebar_position: 14
last_reviewed: 2026-12-16
---

# Error Handling

This page shows how to read an API error, decide whether to retry, and find failures that do not arrive as an HTTP error. The statuses each endpoint can return are in the [API reference](https://app.bike4mind.com/api/v1/docs).

## The error body

An error response is JSON with a message in `error`:

```json
{
  "error": "Rate limit exceeded: 60 requests per minute. Try again in 12 seconds.",
  "errorCode": "api_key_rate_limit_exceeded",
  "limit": 60,
  "windowSeconds": 60,
  "request_id": "..."
}
```

- `error` is a sentence for people and can change. Show it or log it, but do not match on it.
- `errorCode` is present on failures your code may want to tell apart. Treat it as optional.
- `request_id` is the same id as the `X-Request-ID` response header. If you send your own `X-Request-ID`, the API uses it, so you can match a failure to your logs. Use letters, digits, `.`, `_` and `-`, up to 128 characters; anything else is removed.

Some errors add fields, such as `limit` above or `required_scopes` on a `403`.

## Decide what to do

Branch on the HTTP status first, then on `errorCode`:

| Status | What to do |
| --- | --- |
| `400`, `422` | Fix the request. `422` is a body that failed validation, or too few credits: see [Out of credits](#out-of-credits). |
| `401` | Replace the credential. One exception: `errorCode: "provider_rejected"` means the AI provider refused the provider key used for the request. Your Bike4Mind key is fine. |
| `403` | Do not retry. See [When access is refused](#when-access-is-refused). |
| `404` | Check the id. Something that exists but is not yours can also answer `404`. |
| `405` | Use a method named in the `Allow` header. |
| `409` | The request conflicts with the current state, such as too many agent runs in progress. Read `error` before you try again. |
| `413` | Send less: the request body, or on an audio endpoint the output, is too large. |
| `426` | Do not retry. Upgrade the client named in `X-Client-Name` to `minimum_version` or later. The body has `errorCode: "upgrade_required"` and `client_name`. |
| `429` | Wait, then retry. See [Rate limits](#rate-limits). |
| `500`, `502`, `503`, `504` | Retry with a growing delay, if repeating the request is safe: see [Retry without repeating work](#retry-without-repeating-work). Honor `Retry-After` if it is there. Read `error` first, because some of these fail the same way again, such as a `502` from a function that raised an error. |
| `504` with `errorCode: "request_timeout"` | Do not repeat the request: the work already started, and a repeat starts it again and times out the same way. See [Retry without repeating work](#retry-without-repeating-work). |

Completions have their own codes and stream behavior, covered in [Completions errors](./completions/errors.md).

## When access is refused

| The body has | What it means |
| --- | --- |
| `required_scopes` | The API key lacks a scope. See [Scopes](./auth.md#scopes). |
| `upgrade_url` | The account needs a paid subscription or purchased credits to use an API key this way. |
| `errorCode: "account_suspended"` | An administrator suspended the account. See [Account suspended](#account-suspended). |
| `errorCode: "spend_frozen"` | An administrator paused spending. `frozenScope` is `user`, `organization` or `api_key`. |
| `mfaEnrollmentRequired` or `policyAcceptanceRequired` | JWT requests only. The user has to finish setup in the web app. |

Other `403` responses explain themselves in `error`.

### Account suspended

When an administrator suspends the account that owns your API key, requests with that key return `403`:

```json
{
  "error": "This account is suspended for automated or scripted misuse of the service, which our Usage Policy does not allow. If you believe this is a mistake, you can appeal at https://example.com/support.",
  "errorCode": "account_suspended",
  "suspension": {
    "reason_category": "automated_misuse",
    "terms_url": "https://example.com/usage-policy",
    "appeal_url": "https://example.com/support"
  },
  "request_id": "..."
}
```

Suspension also disables the account's keys. They can stay disabled after the account is reinstated. If a key still fails then, create a new one. `terms_url` and `appeal_url` can be absent on a self-hosted instance, and new `reason_category` values can appear.

`reason_category` is `multiple_accounts`, `automated_misuse`, `payment_fraud`, `prohibited_content` or `terms_violation`. Treat a value you do not know as `terms_violation`. Retrying or making a new key does not lift a suspension.

## Rate limits

An API key has a per-minute and a per-day request limit, 60 and 1000 unless you set others when you create the key or change them later on the **API Keys** tab. **MCP** keys start at 240 and 5000. Some accounts have a lower limit; the `X-RateLimit-Limit-*` headers show the one in force. Going over returns `429` with `Retry-After`, the number of seconds to wait:

- `errorCode: "api_key_rate_limit_exceeded"` is the per-minute limit, so the wait is at most a minute.
- `errorCode: "api_key_daily_limit_exceeded"` is the per-day limit, so the wait can be hours. Stop or reschedule the work instead of sleeping.

Accounts that haven't paid can have a lower per-day limit. When that lower limit refuses a request, the body can also carry `upgradeUrl`, a link to the page where the account owner can buy credits or subscribe, and `error` explains how to get the key's full limit. The status, `errorCode` and headers are the same either way.

Most responses to an API key show where you stand, in `X-RateLimit-Limit-Minute`, `X-RateLimit-Remaining-Minute` and `X-RateLimit-Reset-Minute`, and the same three ending in `-Day`. The reset values are Unix times in seconds. The streaming completions endpoint sends them only on a key's `429`.

Some endpoints have further limits. Those `429` responses can have another `errorCode` or none, so use `Retry-After` when it is there and a growing delay when it is not.

## Out of credits

When you cannot pay for a request, it returns `422` with `errorCode: "insufficient_credits"`. The API does not use `402` for this. Read your balance with `GET /api/v1/credits`, and add credits before you retry.

Work that already started reports the same code later, on the job or in the stream.

## Failures on async jobs

A `202` means the job was accepted, not that it worked. Polling a failed job still answers `200`, so check the job's own fields:

| Job | It failed when | Reason |
| --- | --- | --- |
| Images, video, music, scenes | `state` is `failed` or `blocked` | `error.code` and `error.message` |
| Agent runs | `status` is `failed` | `error` |
| Async function calls | `status` is `finished` and `outcome` is not `ok` | `outcome` and `error` |
| Data lake research runs | `data.status` is `failed` | `data.failure_reason` |
| Quests, from `POST /api/chat` and the older image routes | `type` is `error`, or `status` is `stopped` | `errorCode` if present, and `reply` |

A quest can fail with `status: "done"`, so check `type` before you read `reply` as an answer. Jobs can also end because someone stopped them: `state` is then `cancelled`, and an agent run's `status` is `aborted`.

Wait a few seconds between polls. Each poll counts against the per-minute limit. [SDKs & Examples](./examples.md#start-a-job-and-wait-for-it) has a polling loop.

## Retry without repeating work

After a `5xx` or a dropped connection, a request that creates something may already have taken effect.

- **Image, video, music and scene jobs** accept an `Idempotency-Key` header of 1 to 255 printable ASCII characters. Send the same key and body again and you get the original job back, not a second one. The same key with a different body returns `422` with `errorCode: "idempotency_key_reused"`. For image jobs, changing `count` or `organization_id` starts new jobs, which are charged.
- **Agent runs**: after a `502` from `POST /api/v1/agent-executions`, read `error`. If it names an execution whose dispatch could not be confirmed, which can happen on a self-hosted instance, check that run first. Otherwise the run did not start, so you can send it again.
- **Chat turns**: a `504` with `errorCode: "request_timeout"` from `POST /api/chat` with `wait=true` means the turn ran past the deadline and was ended. Sending it again starts a new turn. Read `quest_id`, and send long turns without `wait`.
- **Speech and sound effects**: a `504` with `errorCode: "request_timeout"` may still produce the clip, and a retry generates a new one. The endpoint's `504` description in the API reference says which case applies.
- **Transcriptions**: after a `504`, do not retry with the same `file_key`. Upload again, with shorter audio.

For other endpoints, check whether the first request worked before you send a second.

## Get help

Include the `request_id`, the status and the `errorCode` when you [ask in GitHub Discussions](https://github.com/bike4mind/bike4mind/discussions) or contact support. Leave out your API key.

## Next steps

- [Authentication & Authorization](./auth.md) - keys, JWTs and scopes.
- [Completions errors](./completions/errors.md) - stream errors and completion-specific codes.
- [TypeScript SDK](./sdk.md#handle-errors) - the same fields as properties of `B4mApiError`.
