---
title: JavaScript/TypeScript Examples
description: Stream a Bike4Mind completion from Node.js with the SDK or plain fetch, retry failures that happen before the stream opens, and run a tool-calling loop.
sidebar_position: 1
last_reviewed: 2026-12-16
---

# JavaScript/TypeScript Examples

Call `POST /api/ai/v1/completions` from Node.js 18 or later, with the typed SDK or with plain `fetch`.

Run these on a server. An API key is a secret, so do not put it in browser code.

## Prerequisites

- An API key with the `ai:chat` or `ai:generate` scope, in an environment variable: `export B4M_API_KEY="<your-api-key>"`. [Create an API key](../../../tutorials/call-the-api-from-a-script.md#1-create-an-api-key) shows how to select scopes.
- A model id your account can use. `claude-sonnet-5` is used below. If a request fails with `unknown_model`, pick an `id` from `GET /api/v1/models`.

## With the SDK

[`@bike4mind/sdk`](../../sdk.md) parses the stream for you. Install it with `npm install @bike4mind/sdk`, then save this as `ask.mjs`:

```javascript
import { B4mApiError, createClient } from '@bike4mind/sdk';

const b4m = createClient({
  baseUrl: 'https://app.bike4mind.com',
  apiKey: process.env.B4M_API_KEY,
});

async function ask(prompt) {
  let text = '';
  const stream = b4m.completions({
    model: 'claude-sonnet-5',
    messages: [{ role: 'user', content: prompt }],
  });
  for await (const event of stream) {
    if (event.type === 'content') text += event.text;
    if (event.type === 'error') throw new Error(`${event.code ?? 'error'}: ${event.message}`);
  }
  return text;
}

try {
  console.log(await ask('Write a haiku about coding'));
} catch (error) {
  if (!(error instanceof B4mApiError)) throw error;
  // The request failed before the stream opened
  console.error(error.status, error.errorCode, error.requestId, error.retryAfterSeconds);
  process.exitCode = 1;
}
```

Two kinds of failure reach you differently:

- A failure before the stream opens (a bad key, an invalid body, a rate limit) is a JSON response with a real HTTP status. The SDK throws `B4mApiError`, with `retryAfterSeconds` set when the server sent `Retry-After`.
- A failure after the stream opens keeps status `200` and arrives as an `error` event. The SDK yields it instead of throwing, so check for it as above and branch on `event.code`.

A stream that ends without `data: [DONE]` and without an `error` event throws `B4mStreamEndedError`.

## With fetch

Save this as `b4m-stream.mjs`. It is the one stream loop and the one error type that the later samples reuse:

```javascript
export class CompletionError extends Error {
  constructor(message, { status, code, requestId, retryAfter } = {}) {
    super(message);
    this.name = 'CompletionError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.retryAfter = retryAfter;
  }
}

/** Streams a completion and calls onEvent for each event before [DONE]. */
export async function streamCompletion(
  body,
  onEvent,
  { apiKey, baseUrl = 'https://app.bike4mind.com', signal } = {}
) {
  const response = await fetch(`${baseUrl}/api/ai/v1/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal,
  });

  // Before the stream opens, a failure is JSON with a real status
  if (!response.ok) {
    const parsed = await response.json().catch(() => ({}));
    throw new CompletionError(parsed.error ?? `HTTP ${response.status}`, {
      status: response.status,
      code: parsed.errorCode,
      requestId: parsed.request_id,
      retryAfter: Number(response.headers.get('Retry-After')) || undefined,
    });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue; // skips ": keep-alive" comments
        const data = line.slice('data: '.length);
        if (data === '[DONE]') return;

        const event = JSON.parse(data);
        // The status is already 200, so a failure arrives as an event
        if (event.type === 'error') {
          throw new CompletionError(event.message, { code: event.code, requestId: event.requestId });
        }
        onEvent(event);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  throw new CompletionError('Stream ended without [DONE]');
}
```

Use it:

```javascript
import { streamCompletion } from './b4m-stream.mjs';

let stopReason;
try {
  await streamCompletion(
    { model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'Write a haiku about coding' }] },
    (event) => {
      if (event.type === 'content') process.stdout.write(event.text);
      stopReason = event.stopReason ?? stopReason;
    },
    { apiKey: process.env.B4M_API_KEY }
  );
  console.log(stopReason === 'max_tokens' ? '\n[truncated: raise max_tokens]' : '\nDone');
} catch (error) {
  console.error('Error:', error.code ?? error.status, error.requestId, error.message);
  process.exitCode = 1;
}
```

`[DONE]` only ends the stream. The final `content` event carries `stopReason`, and `max_tokens` means the reply was cut off. The server also sends a `: keep-alive` comment every 10 seconds, so a long wait for the first token is not a dead connection.

The other event types are described in [Streaming](../streaming.md).

---

## Retry Helper

Add this to `b4m-stream.mjs`. A `429`, `500` or `503` arrives before the stream opens, so no partial output exists and a retry is safe. The [retry table](../errors.md#retry-guidance) lists which failures are worth retrying:

```javascript
export async function withRetry(fn, maxAttempts = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const retryable = error instanceof CompletionError && [429, 500, 503].includes(error.status);
      if (!retryable || attempt >= maxAttempts) throw error;

      // Wait Retry-After when the server sent it, otherwise back off 2s, 4s, ...
      const seconds = error.retryAfter ?? 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
  }
}
```

```javascript
import { streamCompletion, withRetry } from './b4m-stream.mjs';

const text = await withRetry(async () => {
  let text = '';
  await streamCompletion(
    { model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'Hello!' }] },
    (event) => {
      if (event.type === 'content') text += event.text;
    },
    { apiKey: process.env.B4M_API_KEY }
  );
  return text;
});
console.log(text);
```

Keep the accumulator inside the function you retry. A failure after the stream opens, such as an in-band `error` event, has no status, so `withRetry` does not retry it.

---

## Tool Calling Example

A complete loop. The API never runs your tools: a `tool_use` event carries each call as `id`, `name` and `arguments`, a JSON string. You run the tool, echo the assistant turn, and send the result in the next request. See [Tools](../tools.md) for the format.

```javascript
import { streamCompletion } from './b4m-stream.mjs';

const tools = [
  {
    toolSchema: {
      name: 'get_weather',
      description: 'Get current weather for a location',
      parameters: {
        type: 'object',
        properties: { location: { type: 'string', description: 'City name' } },
        required: ['location'],
      },
    },
  },
];

async function runTool(name, input) {
  if (name === 'get_weather') return { location: input.location, temperature: 72, condition: 'Sunny' };
  throw new Error(`Unknown tool: ${name}`);
}

const messages = [{ role: 'user', content: 'What is the weather in San Francisco?' }];

while (true) {
  let text = '';
  let toolCalls = [];
  let thinking = [];

  await streamCompletion({ model: 'claude-sonnet-5', messages, tools }, (event) => {
    if (event.type === 'content' || event.type === 'tool_use') text += event.text;
    if (event.type === 'tool_use') toolCalls = event.tools ?? [];
    if (event.thinking) thinking = event.thinking;
  }, { apiKey: process.env.B4M_API_KEY });

  if (toolCalls.length === 0) {
    console.log(text);
    break;
  }

  const calls = toolCalls.map((call) => ({ ...call, input: JSON.parse(call.arguments ?? '{}') }));
  messages.push({
    role: 'assistant',
    content: [
      // Thinking blocks go back unchanged; some providers send bare strings, which are not blocks
      ...thinking.filter((block) => typeof block === 'object' && block !== null && 'type' in block),
      ...(text ? [{ type: 'text', text }] : []),
      ...calls.map((call) => ({
        type: 'tool_use',
        id: call.id,
        name: call.name,
        input: call.input,
        ...(call.thought_signature ? { thought_signature: call.thought_signature } : {}),
      })),
    ],
  });
  messages.push({
    role: 'user',
    content: await Promise.all(
      calls.map(async (call) => ({
        type: 'tool_result',
        tool_use_id: call.id,
        content: JSON.stringify(await runTool(call.name, call.input)),
      }))
    ),
  });
}
```

---

## Next Steps

- **[TypeScript SDK](../../sdk.md)** - Install the SDK and call any other endpoint
- **[Python Examples](./python.md)** - The same samples in Python
- **[curl Examples](./curl.md)** - Try the endpoint from a shell
- **[Streaming](../streaming.md)** - Every event type in the stream
- **[Error Handling](../errors.md)** - Statuses, error codes and retry guidance
