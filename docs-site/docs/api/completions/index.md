---
title: AI Completions API
description: Send a chat completion request to Bike4Mind and read the streamed response.
sidebar_position: 1
last_reviewed: 2026-12-16
---

# AI Completions API

`POST /api/ai/v1/completions` generates a model reply and streams it back as server-sent events (SSE).

## What you can do

- Stream a reply as it is generated.
- Choose from the models your account and deployment offer. `GET /api/v1/models` lists the ids.
- Pass `tools` and handle the model's tool calls in your own code. See [Tools & Function Calling](./tools.md).
- Ask a model to think before it answers. See [Extended Thinking](./extended-thinking.md).
- Set `temperature` and `max_tokens`. Omit `max_tokens` to let the server size the output limit for the model.

## Send a request

You need an API key with the `ai:chat` or `ai:generate` scope. See [Authentication](./authentication.md).

```bash
curl -X POST https://app.bike4mind.com/api/ai/v1/completions \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  --no-buffer \
  -d '{
    "model": "claude-sonnet-5",
    "messages": [
      {"role": "user", "content": "What is 2+2?"}
    ]
  }'
```

`--no-buffer` stops curl from holding the output back, so you see events as they arrive. `model` and `messages` are the only required fields. Each message has a `role` of `user`, `assistant` or `system`, and a `content` that is a string or an array of parts.

Model ids depend on which providers the deployment and your own provider keys enable. If this returns 400 `unknown_model` or 503 `provider_not_configured`, call `GET /api/v1/models` and use an id from that list.

## Read the response

A successful request is always answered with an SSE stream. Each event is a `data:` line holding JSON. The stream starts with a `: keep-alive` comment line, and the server sends more of them while the model is silent. Ignore any line that does not start with `data: `.

```text
: keep-alive

data: {"type":"meta","requestId":"..."}

data: {"type":"content","text":"2+2 equals 4."}

data: {"type":"content","text":"","usage":{"inputTokens":12,"outputTokens":7},"credits":{"used":1,"usdCost":0.0004},"stopReason":"end_turn"}

data: {"type":"settled","requestId":"...","creditsCharged":1,"usdCost":0.0004}

data: [DONE]
```

- `meta` carries the `requestId`. Quote it when you contact support.
- `content` carries the reply `text`. A long reply arrives as several `content` events. `usage` reports token counts. The final `content` event has empty `text` and carries `credits`, what the request cost, and `stopReason` when the provider reports one.
- `settled` reports what the ledger recorded. It arrives once the charge is committed, so a stream can end without it. See [Settled event](./streaming.md#settled-event).
- `data: [DONE]` ends a successful stream.

If a failure happens after the stream opens, the last event is `error` and no `[DONE]` follows. See [Error Handling](./errors.md).

## Next steps

- [Authentication](./authentication.md) - API keys, scopes and subscription access.
- [API Reference](./reference.md) - endpoint behavior, credits and limits, with a link to the generated reference.
- [SSE Streaming Guide](./streaming.md) - parse the stream in JavaScript and Python.
- [Error Handling](./errors.md) - which errors to retry.
- [Code Examples](./examples/javascript.md) - complete clients in [JavaScript](./examples/javascript.md), [Python](./examples/python.md) and [curl](./examples/curl.md).
- [Best Practices](./best-practices.md) - production guidance.
