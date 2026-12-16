---
title: curl Examples
description: Call the Bike4Mind completions endpoint from a shell with curl, read the event stream, send tools, and see what a failed request returns.
sidebar_position: 3
last_reviewed: 2026-12-16
---

# curl Examples

Try `POST /api/ai/v1/completions` from a shell.

## Prerequisites

- An API key with the `ai:chat` or `ai:generate` scope, in an environment variable. [Create an API key](../../../tutorials/call-the-api-from-a-script.md#1-create-an-api-key) shows how to select scopes:

  ```bash
  export B4M_API_KEY="<your-api-key>"
  ```

- A model id your account can use. `claude-sonnet-5` is used below. List your ids with `curl https://app.bike4mind.com/api/v1/models -H "Authorization: Bearer $B4M_API_KEY"`. If a request fails with `unknown_model`, pick an `id` from that list.

A successful request is always answered with a `text/event-stream`, whatever the `stream` field says. Pass `--no-buffer` so curl prints each event as it arrives. On a self-hosted instance, use your own domain in place of `app.bike4mind.com`.

## Basic Request

```bash
curl -sS -X POST https://app.bike4mind.com/api/ai/v1/completions \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  --no-buffer \
  -w "\nHTTP %{http_code}\n" \
  -d '{
    "model": "claude-sonnet-5",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'
```

The stream starts with a `: keep-alive` comment, then a `meta` event, one `content` event per chunk of text, a `settled` event once the credits are committed, and `data: [DONE]`. The values below are illustrative:

```text
: keep-alive

data: {"type":"meta","requestId":"<request-id>"}

data: {"type":"content","text":"Hello! How can I"}

data: {"type":"content","text":" help you today?"}

data: {"type":"content","text":"","usage":{"inputTokens":10,"outputTokens":9},"credits":{"used":1,"usdCost":0.00037},"stopReason":"end_turn"}

data: {"type":"settled","requestId":"<request-id>","creditsCharged":1,"usdCost":0.00037}

data: [DONE]

HTTP 200
```

`-w` prints the HTTP status after the stream. See [Streaming](../streaming.md) for every event type.

## Options, System Message and History

`temperature` and `max_tokens` go at the top level of the body. A `system` message sets instructions, and earlier turns go in `messages` in order:

```bash
curl -X POST https://app.bike4mind.com/api/ai/v1/completions \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  --no-buffer \
  -d '{
    "model": "claude-sonnet-5",
    "temperature": 0.8,
    "max_tokens": 200,
    "messages": [
      {"role": "system", "content": "You answer in one short sentence."},
      {"role": "user", "content": "What is the capital of France?"},
      {"role": "assistant", "content": "The capital of France is Paris."},
      {"role": "user", "content": "What is its population?"}
    ]
  }'
```

If the final `content` event has `"stopReason":"max_tokens"`, the reply was cut off: raise `max_tokens` or omit it.

## With Tools

Define each tool under `toolSchema`:

```bash
curl -X POST https://app.bike4mind.com/api/ai/v1/completions \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  --no-buffer \
  -d '{
    "model": "claude-sonnet-5",
    "messages": [{"role": "user", "content": "What is the weather in London?"}],
    "tools": [
      {
        "toolSchema": {
          "name": "get_weather",
          "description": "Get weather for a location",
          "parameters": {
            "type": "object",
            "properties": {"location": {"type": "string", "description": "City name"}},
            "required": ["location"]
          }
        }
      }
    ]
  }'
```

When the model calls the tool, the stream carries a `tool_use` event. `arguments` is a JSON string:

```text
data: {"type":"tool_use","text":"","tools":[{"name":"get_weather","arguments":"{\"location\":\"London\"}","id":"<tool-call-id>"}]}
```

The API does not run the tool. See [Tools](../tools.md) for sending the result back, and the [JavaScript](./javascript.md#tool-calling-example) or [Python](./python.md#tool-calling-example) loop.

## Read the Stream in a Script

Save this as `stream.sh`. It prints the text, exits non-zero on an `error` event or a failure before the stream opens, and exits non-zero when the stream ends without `[DONE]`. It needs `jq`:

```bash
#!/usr/bin/env bash
done_seen=0
while IFS= read -r line || [[ -n $line ]]; do
  # A failure before the stream opens is one line of JSON, with no newline after it
  if [[ $line == "{"* ]]; then echo "$line" >&2; exit 1; fi
  [[ $line == data:* ]] || continue
  data="${line#data: }"
  if [[ $data == "[DONE]" ]]; then done_seen=1; break; fi
  case "$(jq -r .type <<<"$data")" in
    content) jq -j .text <<<"$data" ;;
    error)
      echo >&2
      echo "Stream error: $(jq -r '"\(.code // "no code"): \(.message)"' <<<"$data")" >&2
      exit 1
      ;;
  esac
done < <(curl -sS --no-buffer -X POST https://app.bike4mind.com/api/ai/v1/completions \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "claude-sonnet-5", "messages": [{"role": "user", "content": "Hello!"}]}')

echo
if [[ $done_seen -ne 1 ]]; then
  echo "Stream ended without [DONE]" >&2
  exit 1
fi
```

## When a Request Fails

A failure found before the stream opens is a JSON body with a real HTTP status. The body is `{"error": ..., "request_id": ..., "errorCode": ...}`, and `errorCode` is present when you can branch on it. A bad key, with a valid body:

```bash
curl -sS -X POST https://app.bike4mind.com/api/ai/v1/completions \
  -H "Authorization: Bearer b4m_live_invalid" \
  -H "Content-Type: application/json" \
  -w "\nHTTP %{http_code}\n" \
  -d '{"model": "claude-sonnet-5", "messages": [{"role": "user", "content": "Hello!"}]}'
```

Expected: a JSON error body, then `HTTP 401`. A body without `messages` is validated first and answers `HTTP 422`. An empty `messages` array answers `HTTP 400`. A model id that is not available to you answers `HTTP 400` with `"errorCode":"unknown_model"`. A rate limit answers `HTTP 429` with a `Retry-After` header; add `-i` to see response headers.

A failure after the stream opens keeps `HTTP 200` and arrives as one `error` event with an optional `code`; no `[DONE]` follows. The `stream.sh` script above exits non-zero on it. [Error Handling](../errors.md) lists the statuses and codes.

## Next Steps

- **[JavaScript Examples](./javascript.md)** - The same calls from Node.js, with the typed SDK
- **[Python Examples](./python.md)** - The same calls from Python
- **[Streaming](../streaming.md)** - Every event type in the stream
- **[Authentication](../authentication.md)** - Key formats and scopes
