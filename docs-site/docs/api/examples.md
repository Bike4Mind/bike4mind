---
title: SDKs & Examples
description: Small JavaScript and Python clients for the Bike4Mind API over plain HTTPS, with paging, job polling and audio transcription examples.
sidebar_position: 15
last_reviewed: 2026-12-16
---

# SDKs & Examples

The API is HTTPS and JSON, so any HTTP client works. This page has a small client for JavaScript and Python that you can copy. From TypeScript, the [TypeScript SDK](./sdk.md) saves you writing one.

To stream a chat completion, start from the completions examples for [curl](./completions/examples/curl.md), [JavaScript](./completions/examples/javascript.md) or [Python](./completions/examples/python.md) instead.

## Prerequisites

- An API key in `B4M_API_KEY`. [Create an API key](../tutorials/call-the-api-from-a-script.md#1-create-an-api-key) shows how. Each example names the scope it needs.
- Node.js 18 or later for JavaScript, or Python 3 with `pip install requests`.

On a self-hosted instance, use your own domain in place of `app.bike4mind.com`.

## JavaScript

Save this as `b4m.mjs`. It sends JSON, and turns an error response into an exception with the fields from [Error Handling](./errors.md):

```js
const BASE_URL = 'https://app.bike4mind.com';

export class ApiError extends Error {
  constructor(response, body) {
    super(body.error ?? `HTTP ${response.status}`);
    this.name = 'ApiError';
    this.status = response.status;
    this.errorCode = body.errorCode;
    this.requestId = body.request_id ?? response.headers.get('X-Request-ID');
    this.retryAfter = Number(response.headers.get('Retry-After')) || undefined;
  }
}

export async function api(method, path, { body, headers } = {}) {
  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.B4M_API_KEY}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (!response.ok) {
    // Fall back to an empty object if the body is not JSON
    throw new ApiError(response, await response.json().catch(() => ({})));
  }
  return response.status === 204 ? undefined : response.json();
}
```

Use it to read your account, which needs `me:read`:

```js
import { api } from './b4m.mjs';

const me = await api('GET', '/api/v1/me');
console.log(me.name, me.credits.balance);
```

## Python

Save this as `b4m.py`. It does the same as the JavaScript client:

```python
import os

import requests

BASE_URL = "https://app.bike4mind.com"


class ApiError(Exception):
    def __init__(self, response):
        try:
            body = response.json()
        except ValueError:  # The body is not JSON
            body = {}
        super().__init__(body.get("error") or f"HTTP {response.status_code}")
        self.status = response.status_code
        self.error_code = body.get("errorCode")
        self.request_id = body.get("request_id") or response.headers.get("X-Request-ID")
        self.retry_after = int(response.headers.get("Retry-After", 0)) or None


def api(method, path, body=None, params=None, headers=None):
    response = requests.request(
        method,
        f"{BASE_URL}{path}",
        headers={"Authorization": f"Bearer {os.environ['B4M_API_KEY']}", **(headers or {})},
        json=body,
        params=params,
        timeout=60,
    )
    if not response.ok:
        raise ApiError(response)
    return None if response.status_code == 204 else response.json()
```

Use it to read your account, which needs `me:read`:

```python
from b4m import api

me = api("GET", "/api/v1/me")
print(me["name"], me["credits"]["balance"])
```

## Read every page of a list

List endpoints that page return `data` and `next_cursor`. This reads every agent you own or that is shared with you, and needs `agents:read` or `agents:write`:

```python
from b4m import api


def list_all(path):
    cursor = None
    while True:
        page = api("GET", path, params={"limit": 100, "cursor": cursor})
        yield from page["data"]
        cursor = page["next_cursor"]
        if cursor is None:
            return


for agent in list_all("/api/v1/agents"):
    print(agent["id"], agent["name"])
```

`requests` leaves out a parameter whose value is `None`, so the first request sends no cursor. [API reference](./reference.md#pagination) has the paging rules.

## Start a job and wait for it

Slow work, such as making an image, returns `202` with a job to poll. This needs `ai:generate` and spends credits. Pick a `model` from `GET /api/v1/image-models`:

```js
import { randomUUID } from 'node:crypto';
import { api } from './b4m.mjs';

const { data } = await api('POST', '/api/v1/image-jobs', {
  // Send the same key again if you have to retry this request
  headers: { 'Idempotency-Key': randomUUID() },
  body: { model: '<image-model-id>', mode: 'generate', prompt: 'A watercolor lighthouse at dusk' },
});

const isSettled = (job) =>
  ['failed', 'blocked', 'cancelled'].includes(job.state) ||
  (job.state === 'succeeded' && job.output?.availability !== 'pending_scan');

let [job] = data;
while (!isSettled(job)) {
  await new Promise((resolve) => setTimeout(resolve, 3000));
  job = await api('GET', `/api/v1/image-jobs/${job.id}`);
}

if (job.output?.availability === 'ready') {
  console.log(job.output.url);
} else {
  console.error(job.state, job.error?.code, job.error?.message);
}
```

A finished image can still be waiting for a scan, which is why the loop also checks `output.availability`. The `url` works for 15 minutes; read the job again for a new one.

## Transcribe an audio file

You upload the audio first, then ask for the text. Both calls need `ai:generate`, and transcription spends credits:

```js
import { readFile } from 'node:fs/promises';
import { api } from './b4m.mjs';

const audio = await readFile('meeting.mp3');

// 1. Get an upload URL
const upload = await api('POST', '/api/v1/transcriptions/uploads', {
  body: { mime_type: 'audio/mpeg', file_size: audio.length },
});

// 2. Upload the audio. Send the fields first, the file last, and no Authorization header
const form = new FormData();
for (const [name, value] of Object.entries(upload.upload_fields)) form.append(name, value);
form.append('file', new Blob([audio], { type: 'audio/mpeg' }));
const uploaded = await fetch(upload.upload_url, { method: 'POST', body: form });
if (!uploaded.ok) throw new Error(`Upload failed: HTTP ${uploaded.status}`);

// 3. Get the text
const { text } = await api('POST', '/api/v1/transcriptions', { body: { file_key: upload.file_key } });
console.log(text);
```

A file can be at most 25 MiB. Ask for the text within 5 minutes of requesting the upload. The upload can be transcribed once, and is deleted afterwards. A long recording can end in a `504`: upload shorter audio instead of sending the same `file_key` again.

## Retry a failed request

Retry a `GET` on `429`, `500`, `502`, `503` and `504`. Wait for `Retry-After` when the response has it, and use a growing delay when it does not. The [JavaScript](./completions/examples/javascript.md#retry-helper) and [Python](./completions/examples/python.md#retry-helper) completions examples have a helper to start from.

Before you retry a request that creates something, read [Retry without repeating work](./errors.md#retry-without-repeating-work).

## Next steps

- [API reference](https://app.bike4mind.com/api/v1/docs) - every endpoint, most with sample requests.
- [Agents](./agents.md) - create an agent and run it on a task.
- [Error Handling](./errors.md) - what each status and error code means for your code.
