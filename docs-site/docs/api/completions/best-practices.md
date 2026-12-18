---
title: Best Practices
description: What to build around the Completions API in production, from key handling and event parsing to credits, rate limits and retries.
sidebar_position: 8
last_reviewed: 2026-12-16
---

# Best Practices

Practices that follow from how `POST /api/ai/v1/completions` behaves. Each section links to the page that has the details.

## Keep the key on your server

An API key (`b4m_live_...`) needs the `ai:chat` or `ai:generate` scope to call this endpoint. Anyone who holds the key can spend your credits, so do not ship it in browser or mobile code. Call the API from your backend and pass the stream through to your users. Create a separate key for each environment so you can revoke one without touching the others. See [Authentication](./authentication.md).

## Read every event type

A successful request is always answered with an SSE stream, whatever the `stream` flag says. Parse these events and ignore any `type` you do not know:

| `type` | What it carries |
| --- | --- |
| `meta` | The `requestId`, first. |
| `content` | A piece of the answer in `text`, with `usage` once the provider reports it. The last one has empty `text` and carries `credits`, and `stopReason` when the provider reports one. |
| `tool_use` | The tool calls the model wants. See [Tools](./tools.md). |
| `provider_block` | A provider block to echo back unchanged. See [Tools](./tools.md#tool-search). |
| `settled` | What the ledger charged, once, before `[DONE]`. |
| `error` | The stream failed. It is the last event and is not followed by `[DONE]`. |

Lines that start with `:` are keep-alive comments. Skip them. The stream shapes are in [Streaming](./streaming.md).

Check `stopReason` on the last event: `max_tokens` means the reply was truncated, not finished.

## Handle both kinds of error

A failure found before the model is called is a JSON body with a real HTTP status, and no stream opens. A failure after the stream opens is an `error` event on a `200` response. Branch on the status and `errorCode`, or on the event's `code`, never on the prose `error` or `message`. The retry table is in [Errors](./errors.md#retry-guidance).

A `usage_recording_unconfirmed` code means accounting needs recovery. Do not retry that completion.

## Respect the rate limits

A key allows 60 requests per minute and 1000 per day by default, unless it was minted with its own ceilings. The `X-RateLimit-*` headers are sent on this endpoint only with an API-key `429`, so you cannot track your remaining quota from successful responses. On a `429`, wait the `Retry-After` seconds if the response has them. See [Account-level limits](./errors.md#account-level-limits) for the `errorCode` values.

## Control cost

- Credits are held before the call, from an estimate of the input (including your tool definitions) and the output, and the request is charged for actual usage when it settles.
- For reasoning models, leave `max_tokens` unset or generous. Reasoning is spent inside that ceiling. See [Extended Thinking](./extended-thinking.md#leave-room-for-reasoning).
- `credits.used` arrives on the last `content` event. The `settled` event's `creditsCharged` is what the ledger recorded, and it can be lower when your balance capped the charge. Use `settled` for your own accounting.
- Counts in `usage` are running totals for the completion. Use the last value; do not add events together.
- Send a fresh `X-Request-ID` with each request. Reusing one does not deduplicate charges.
- Choose the model by cost: `GET /api/v1/models` reports `credits_per_1m_tokens` for each one.
- On Claude models, `options.cacheTtl` sets the prompt-cache lifetime: `5m` (default) or `1h`. A `1h` write costs 2x the input rate and a `5m` write costs 1.25x. Reads cost the same either way. Models without 1-hour caching stay at `5m`.
- To group the spend of a multi-request job, mint a run and send it as `run`. See [Streaming](./streaming.md#runs).

## Next steps

- [Errors](./errors.md) - Status codes, stream error codes and retries
- [Streaming](./streaming.md) - Event shapes and the settled event
- [API reference](./reference.md) - Request fields and limits
