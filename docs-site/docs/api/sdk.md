---
title: TypeScript SDK
description: Install @bike4mind/sdk, authenticate with an API key, and call the Bike4Mind API from TypeScript or JavaScript with types generated from the API spec.
sidebar_position: 3
last_reviewed: 2026-12-16
---

# TypeScript SDK

`@bike4mind/sdk` is a typed client for the Bike4Mind API. Its types are generated from the same OpenAPI spec as the [API reference](https://app.bike4mind.com/api/v1/docs), so you can call every endpoint in the reference with typed arguments and responses.

## Prerequisites

- Node.js 18 or later. The SDK also runs on other runtimes with a global `fetch`. Run it on a server: an API key is a secret, and the API is not meant to be called from a browser.
- A Bike4Mind API key with the `me:read` and `ai:chat` scopes. [Create an API key](../tutorials/call-the-api-from-a-script.md#1-create-an-api-key) shows how to select them.

## 1. Install

```bash
npm install @bike4mind/sdk
```

## 2. Authenticate

Put the key in an environment variable, so it stays out of your code:

```bash
export B4M_API_KEY="<your-api-key>"
```

The client sends it as `Authorization: Bearer <key>` on every request. `baseUrl` is required: use `https://app.bike4mind.com`, or your own domain for a self-hosted instance.

## 3. Make a request

Save this as `ask.mjs`. It prints your credit balance, then streams an answer:

```js
import { B4mApiError, createClient } from '@bike4mind/sdk';

const b4m = createClient({
  baseUrl: 'https://app.bike4mind.com',
  apiKey: process.env.B4M_API_KEY,
});

try {
  const me = await b4m.call('getMe');
  console.log(`${me.name} has ${me.credits.balance} credits`);

  const stream = b4m.completions({
    model: 'claude-haiku-5-5',
    messages: [{ role: 'user', content: 'Give me three names for a bike shop.' }],
  });
  for await (const event of stream) {
    if (event.type === 'content') process.stdout.write(event.text);
    if (event.type === 'settled') console.log(`\nCredits charged: ${event.creditsCharged}`);
    if (event.type === 'error') throw new Error(event.message);
  }
} catch (error) {
  if (!(error instanceof B4mApiError)) throw error;
  console.error(`HTTP ${error.status} ${error.errorCode ?? ''}: ${error.message}`);
  process.exitCode = 1;
}
```

Run it:

```bash
node ask.mjs
```

The model ids you can use depend on your account. If this one answers `unknown_model`, pick an `id` from `await b4m.call('listModels')`.

## Call any other endpoint

`call` takes an endpoint's `operationId` from the [OpenAPI spec](https://app.bike4mind.com/api/v1/openapi.json). Path parameters go in `params`, and `query` and `body` are typed for each endpoint:

```ts
const page = await b4m.call('listAgents', { query: { limit: 50 } });
const agent = await b4m.call('getAgent', { params: { id: '<agent-id>' } });
```

`call` returns the parsed JSON body. For a binary or streamed body, use `raw`, which returns the `Response`.

## Handle errors

- A response outside the 2xx range throws `B4mApiError`, with `status`, `errorCode`, `requestId` and, when the server sends `Retry-After`, `retryAfterSeconds`. Branch on `status` and `errorCode`, not on the message.
- A completion that fails after the stream opened does not throw. It yields an event with `type: 'error'`, so check for it as the example does.

The SDK does not check responses against their types at run time. It does not retry either; pass your own `fetch` to `createClient` to add retries or timeouts.

## Next steps

- [API reference](https://app.bike4mind.com/api/v1/docs) - every endpoint you can call.
- [SDK README](https://github.com/bike4mind/bike4mind/blob/main/packages/sdk/README.md) - job polling, audio helpers and exported types.
- [Building on B4M](../developers/building-on-b4m.md#with-the-sdk) - bill your app's signed-in users with `exchangeIdToken`.
