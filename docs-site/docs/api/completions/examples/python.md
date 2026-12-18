---
title: Python Examples
description: Stream a Bike4Mind completion from Python with requests, retry failures that happen before the stream opens, and run a tool-calling loop.
sidebar_position: 2
last_reviewed: 2026-12-16
---

# Python Examples

Call `POST /api/ai/v1/completions` from Python 3.9 or later with `requests`.

Run these on a server. An API key is a secret, so do not put it in client-side code.

## Prerequisites

- An API key with the `ai:chat` or `ai:generate` scope, in an environment variable: `export B4M_API_KEY="<your-api-key>"`. [Create an API key](../../../tutorials/call-the-api-from-a-script.md#1-create-an-api-key) shows how to select scopes.
- A model id your account can use. `claude-sonnet-5` is used below. If a request fails with `unknown_model`, pick an `id` from `GET /api/v1/models`.
- The `requests` package: `pip install requests`.

## Basic Streaming Example

Save this as `b4m_stream.py`. It is the one stream loop and the one error type that the later samples reuse:

```python
import json
import time

import requests

BASE_URL = "https://app.bike4mind.com"


class CompletionError(Exception):
    """A failed request: HTTP status, error code, request id and Retry-After seconds."""

    def __init__(self, message, status=None, code=None, request_id=None, retry_after=None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.request_id = request_id
        self.retry_after = retry_after


def stream_completion(api_key, payload, on_event, base_url=BASE_URL):
    """Stream a completion and call on_event for each event before [DONE]."""
    # The server sends a ": keep-alive" comment every 10 seconds, so a read timeout of
    # 60 seconds only fires on a dead connection.
    with requests.post(
        f"{base_url}/api/ai/v1/completions",
        headers={"Authorization": f"Bearer {api_key}"},
        json=payload,
        stream=True,
        timeout=(10, 60),
    ) as response:
        # Before the stream opens, a failure is JSON with a real status
        if not response.ok:
            try:
                body = response.json()
            except ValueError:
                body = {}
            retry_after = response.headers.get("Retry-After")
            raise CompletionError(
                body.get("error") or f"HTTP {response.status_code}",
                status=response.status_code,
                code=body.get("errorCode"),
                request_id=body.get("request_id"),
                retry_after=int(retry_after) if retry_after and retry_after.isdigit() else None,
            )

        # chunk_size=None yields data as it arrives. Decode as UTF-8 yourself: requests
        # assumes ISO-8859-1 for a text/* response without a charset.
        for raw_line in response.iter_lines(chunk_size=None):
            line = raw_line.decode("utf-8")
            if not line.startswith("data: "):
                continue  # skips ": keep-alive" comments
            data = line[len("data: "):]
            if data == "[DONE]":
                return

            event = json.loads(data)
            # The status is already 200, so a failure arrives as an event
            if event["type"] == "error":
                raise CompletionError(event["message"], code=event.get("code"), request_id=event.get("requestId"))
            on_event(event)

    raise CompletionError("Stream ended without [DONE]")
```

Use it:

```python
import os
import sys

from b4m_stream import CompletionError, stream_completion

stop_reason = None


def on_event(event):
    global stop_reason
    if event["type"] == "content":
        print(event["text"], end="", flush=True)
    stop_reason = event.get("stopReason") or stop_reason


try:
    stream_completion(
        os.environ["B4M_API_KEY"],
        {"model": "claude-sonnet-5", "messages": [{"role": "user", "content": "Write a haiku about Python"}]},
        on_event,
    )
    print("\n[truncated: raise max_tokens]" if stop_reason == "max_tokens" else "\nDone")
except CompletionError as error:
    sys.exit(f"Error: {error.code or error.status} {error.request_id} {error}")
```

`[DONE]` only ends the stream. The final `content` event carries `stopReason`, and `max_tokens` means the reply was cut off. The other event types are described in [Streaming](../streaming.md).

---

## Retry Helper

Add this to `b4m_stream.py`. A `429`, `500` or `503` arrives before the stream opens, so no partial output exists and a retry is safe. The [retry table](../errors.md#retry-guidance) lists which failures are worth retrying:

```python
def with_retry(fn, max_attempts=3):
    for attempt in range(1, max_attempts + 1):
        try:
            return fn()
        except CompletionError as error:
            if error.status not in (429, 500, 503) or attempt == max_attempts:
                raise
            # Wait Retry-After when the server sent it, otherwise back off 2s, 4s, ...
            time.sleep(error.retry_after if error.retry_after is not None else 2**attempt)
```

```python
import os

from b4m_stream import stream_completion, with_retry


def ask():
    parts = []
    stream_completion(
        os.environ["B4M_API_KEY"],
        {"model": "claude-sonnet-5", "messages": [{"role": "user", "content": "Hello!"}]},
        lambda event: parts.append(event["text"]) if event["type"] == "content" else None,
    )
    return "".join(parts)


print(with_retry(ask))
```

Keep the accumulator inside the function you retry. A failure after the stream opens, such as an in-band `error` event, has no status, so `with_retry` does not retry it.

---

## Tool Calling Example

A complete loop. The API never runs your tools: a `tool_use` event carries each call as `id`, `name` and `arguments`, a JSON string. You run the tool, echo the assistant turn, and send the result in the next request. See [Tools](../tools.md) for the format.

```python
import json
import os

from b4m_stream import stream_completion

TOOLS = [
    {
        "toolSchema": {
            "name": "get_weather",
            "description": "Get current weather for a location",
            "parameters": {
                "type": "object",
                "properties": {"location": {"type": "string", "description": "City name"}},
                "required": ["location"],
            },
        }
    }
]


def run_tool(name, tool_input):
    if name == "get_weather":
        return {"location": tool_input["location"], "temperature": 72, "condition": "Sunny"}
    raise ValueError(f"Unknown tool: {name}")


messages = [{"role": "user", "content": "What is the weather in San Francisco?"}]

while True:
    state = {"text": "", "tool_calls": [], "thinking": []}

    def on_event(event):
        if event["type"] in ("content", "tool_use"):
            state["text"] += event["text"]
        if event["type"] == "tool_use":
            state["tool_calls"] = event.get("tools", [])
        if event.get("thinking"):
            state["thinking"] = event["thinking"]

    stream_completion(
        os.environ["B4M_API_KEY"],
        {"model": "claude-sonnet-5", "messages": messages, "tools": TOOLS},
        on_event,
    )

    if not state["tool_calls"]:
        print(state["text"])
        break

    calls = [(call, json.loads(call.get("arguments") or "{}")) for call in state["tool_calls"]]
    messages.append({
        "role": "assistant",
        "content": [
            # Thinking blocks go back unchanged; some providers send bare strings, which are not blocks
            *[block for block in state["thinking"] if isinstance(block, dict) and "type" in block],
            *([{"type": "text", "text": state["text"]}] if state["text"] else []),
            *[
                {
                    "type": "tool_use",
                    "id": call["id"],
                    "name": call["name"],
                    "input": args,
                    **({"thought_signature": call["thought_signature"]} if call.get("thought_signature") else {}),
                }
                for call, args in calls
            ],
        ],
    })
    messages.append({
        "role": "user",
        "content": [
            {"type": "tool_result", "tool_use_id": call["id"], "content": json.dumps(run_tool(call["name"], args))}
            for call, args in calls
        ],
    })
```

---

## Next Steps

- **[JavaScript Examples](./javascript.md)** - The same samples in JavaScript, with the typed SDK
- **[curl Examples](./curl.md)** - Try the endpoint from a shell
- **[Streaming](../streaming.md)** - Every event type in the stream
- **[Error Handling](../errors.md)** - Statuses, error codes and retry guidance
