---
title: SSE Streaming Guide
description: Parse the Completions API server-sent event stream, with the event types, a settled receipt and runs, and JavaScript and Python clients.
sidebar_position: 4
last_reviewed: 2026-12-16
---

# SSE Streaming Guide

`POST /api/ai/v1/completions` answers a successful request with a stream of server-sent events (SSE), whether or not you set `stream`. This page shows the stream's shape and how to parse it.

## Stream format

The response has `Content-Type: text/event-stream`. Each event is one line, `data: ` followed by a JSON object, then a blank line. Lines that start with `:` are comments: the stream opens with `: keep-alive`, and the server repeats it every 10 seconds so a quiet stretch (for example while a model thinks) does not close the connection. Ignore them.

```text
: keep-alive

data: {"type":"meta","requestId":"..."}

data: {"type":"content","text":"Hello"}

data: {"type":"content","text":" world!"}

data: {"type":"content","text":"","usage":{"inputTokens":10,"outputTokens":10},"credits":{"used":1,"usdCost":0.0004},"stopReason":"end_turn"}

data: {"type":"settled","requestId":"...","creditsCharged":1,"usdCost":0.0004}

data: [DONE]
```

The event `type` values are:

| `type` | Carries |
| --- | --- |
| `meta` | The `requestId`, first on the stream. |
| `content` | A piece of the reply in `text`, often with `usage`. The last one has empty `text` and carries `usage`, `credits` and, when the provider reports one, `stopReason`. |
| `tool_use` | The model's tool calls in `tools`. See [Tools & Function Calling](./tools.md). |
| `provider_block` | A provider-run block to echo back verbatim, used by tool search. See the [generated reference](https://app.bike4mind.com/api/v1/docs). |
| `settled` | The charge the ledger recorded, once it is committed. |
| `error` | A terminal failure after the stream opened. See [Error Handling](./errors.md). |

Ignore types you do not handle: the generated reference is the source for each event's fields.

### Settled event

When a charge is committed, one `settled` event arrives after the last content event and before `data: [DONE]`:

```text
data: {"type":"settled","requestId":"...","creditsCharged":12,"usdCost":0.0004,"runId":"..."}
```

- `creditsCharged` is what the ledger recorded. It can be 0, and it can be lower than `credits.used` on the last `content` event.
- `requestId` is the `X-Request-ID` you sent, or a generated one. Use letters, digits, `.`, `_` and `-`, up to 128 characters; anything else is removed. Use it to count a settled charge once if you replay a stream. Reusing an `X-Request-ID` does not deduplicate charges.
- `usdCost` is optional. `runId` appears when the request carried a `run`.
- It arrives only once the charge is committed, so a stream can end without it.

### Runs

To group requests, mint a run with `POST /api/v1/completion-runs`. The body is optional and can carry `rootSessionId`, `budgetCredits` and `organization_id`. If you send `organization_id`, send the same one with each completion in the run and when you read its usage. It returns `{ runId, rootSessionId?, budgetCredits?, createdAt }`. Then send `run` in the completion body:

```json
{ "run": { "runId": "...", "role": "worker", "purpose": "explore", "taskId": "...", "attemptId": "...", "parentSessionId": "..." } }
```

`runId` and `role` (`root` or `worker`) are required. `purpose` is one of `turn`, `title`, `compaction`, `suggestion`, `explore`, `review`, `tool` and `approval`, and is treated as `turn` when absent. The other fields are optional. A `runId` you did not create returns 404 `run_not_found`; see [Errors](./errors.md#runs).

To read what a run has cost so far, call `GET /api/v1/completion-runs/{runId}/usage` with the same credential. It returns the run's settled spend under `settled` (`creditsCharged`, `requests` and token counts), counted once per request, with breakdowns by role, purpose, model and task attempt (the largest 500 attempts; `byAttemptTruncated` says when there are more). Its `creditsCharged` is the sum of the `settled` events those requests sent. A request still running, or one sent without `run`, is not included.

## Handle the end of a stream

- `data: [DONE]` means the transport finished. Check `stopReason` on the final `content` event to tell a finished answer from an incomplete one.
- `max_tokens` means the reply was truncated even though `[DONE]` follows: raise `max_tokens` or reduce thinking. A missing `stopReason` means unknown, not truncated.
- `degenerate_repetition` means Bike4Mind stopped a repeating stream. Discard the unusable tail.
- `refusal` means the model declined the request.
- `pause_turn` means the conversation must continue with its provider blocks, as the [generated reference](https://app.bike4mind.com/api/v1/docs) describes. It is not a final answer.
- An `error` event is terminal and no `[DONE]` follows. A stream that ends with neither is incomplete.

## JavaScript

This client parses the stream, throws on an HTTP failure and on an `error` event, and rejects the incomplete stop reasons above. In a browser, send the request through your own backend instead of exposing the key (see [Authentication](./authentication.md#keep-your-key-safe)).

```javascript
async function streamCompletion(messages, onEvent, { signal } = {}) {
  const response = await fetch('https://app.bike4mind.com/api/ai/v1/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.B4M_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model: 'claude-sonnet-5', messages }),
    signal,
  });

  // A failure before the stream opens has a real HTTP status and a JSON body
  if (!response.ok) {
    throw Object.assign(new Error(`HTTP ${response.status}: ${await response.text()}`), {
      status: response.status,
      retryAfter: response.headers.get('Retry-After'),
    });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const incomplete = ['max_tokens', 'degenerate_repetition', 'refusal', 'pause_turn'];
  let buffer = '';
  let stopReason;
  let requestId;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? ''; // keep the partial last line for the next chunk

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue; // blank lines and ": keep-alive" comments
        const data = line.slice(6).trim();

        if (data === '[DONE]') {
          if (incomplete.includes(stopReason)) {
            throw Object.assign(new Error(`Reply did not finish: ${stopReason}`), { code: stopReason, requestId });
          }
          return;
        }

        const event = JSON.parse(data);
        if (event.requestId) requestId = event.requestId;
        if (typeof event.stopReason === 'string') stopReason = event.stopReason;

        // The HTTP status is already 200, so a failure arrives as an event
        if (event.type === 'error') {
          throw Object.assign(new Error(event.message), { code: event.code, requestId: event.requestId });
        }

        onEvent(event);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  throw new Error('Stream ended without [DONE] or an error event');
}

// Usage
try {
  await streamCompletion([{ role: 'user', content: 'What is 2+2?' }], (event) => {
    if (event.type === 'content') console.log(event.text);
  }, { signal: AbortSignal.timeout(120_000) });
} catch (err) {
  console.error(err.code ?? err.status, err.requestId, err.message);
}
```

- Buffer the partial last line: an event can be split across chunks, and `JSON.parse` on a half line fails.
- Treat malformed data as a failure instead of skipping it.
- Pass an `AbortSignal` so a stalled connection cannot hang.
- Retry only transient failures, and restart the whole request. See [Errors](./errors.md#retry-guidance).

## Python

This client uses the `requests` library (`pip install requests`).

```python
import json
import os

import requests


class StreamError(Exception):
    def __init__(self, message, code=None, request_id=None):
        super().__init__(message)
        self.code = code
        self.request_id = request_id


INCOMPLETE = {"max_tokens", "degenerate_repetition", "refusal", "pause_turn"}


def stream_completion(messages, on_event):
    with requests.post(
        "https://app.bike4mind.com/api/ai/v1/completions",
        headers={"Authorization": f"Bearer {os.environ['B4M_API_KEY']}"},
        json={"model": "claude-sonnet-5", "messages": messages},
        stream=True,
        timeout=(10, 60),  # connect, then max silence between chunks; keep-alives arrive every 10 s
    ) as response:
        # A failure before the stream opens has a real HTTP status and a JSON body
        if not response.ok:
            raise StreamError(response.text, response.status_code)

        stop_reason = None
        request_id = None
        for raw_line in response.iter_lines():
            line = raw_line.decode("utf-8")
            if not line.startswith("data: "):
                continue  # blank lines and ": keep-alive" comments
            data = line[6:].strip()

            if data == "[DONE]":
                if stop_reason in INCOMPLETE:
                    raise StreamError(f"Reply did not finish: {stop_reason}", stop_reason, request_id)
                return

            event = json.loads(data)
            request_id = event.get("requestId") or request_id
            stop_reason = event.get("stopReason") or stop_reason

            # The HTTP status is already 200, so a failure arrives as an event
            if event.get("type") == "error":
                raise StreamError(event["message"], event.get("code"), event.get("requestId"))

            on_event(event)

        raise StreamError("Stream ended without [DONE] or an error event")


if __name__ == "__main__":
    stream_completion([{"role": "user", "content": "What is 2+2?"}], print)
```

The `stream=True` argument makes `requests` read the body as you iterate instead of downloading it first, according to the [requests documentation](https://requests.readthedocs.io/en/latest/user/advanced/#body-content-workflow). The sample decodes each line itself: `decode_unicode=True` would also split a reply on characters such as U+2028 and break the JSON.

See the [JavaScript](./examples/javascript.md) and [Python](./examples/python.md) examples for complete clients.

## curl

```bash
curl -X POST https://app.bike4mind.com/api/ai/v1/completions \
  -H "Authorization: Bearer $B4M_API_KEY" \
  -H "Content-Type: application/json" \
  --no-buffer \
  -d '{
    "model": "claude-sonnet-5",
    "messages": [
      {"role": "user", "content": "Count to 5"}
    ]
  }'
```

`--no-buffer` (`-N`) disables buffering of curl's output stream. Add `-v` to see the response headers.

## If you proxy the stream

The response sets `Cache-Control: no-cache, no-transform` and does not set `X-Accel-Buffering`. If you proxy the stream yourself, make sure your proxy does not buffer the response, or you see the whole answer at once. If a stream never starts, check the HTTP status, the `Authorization` header and that the body is valid JSON. If it never ends, return on `[DONE]` and stop reading.

## Next steps

- [Error Handling](./errors.md) - the two places an error can appear, and which ones to retry.
- [Tools & Function Calling](./tools.md) - add function calling to streams.
- [Code Examples](./examples/javascript.md) - complete implementations.
- [Best Practices](./best-practices.md) - production streaming patterns.
