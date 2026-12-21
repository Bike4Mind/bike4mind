# @bike4mind/sdk

A small, typed client for the Bike4Mind HTTP API. Its types are generated from the API's OpenAPI spec, so every operation in the spec is callable with typed path params, query, body and response, with no hand-written code per endpoint.

- Runs anywhere with a global `fetch`: Node 18+, Bun, Deno, browsers.
- One runtime dependency (`eventsource-parser`, for streaming).
- Responses are typed, not validated.

The full API reference, including scopes, rate limits and async jobs, is served by every deployment at `/api/v1/docs` (the raw spec is at `/api/v1/openapi.json`).

## Install

```sh
npm install @bike4mind/sdk
```

## Create a client

```ts
import { createClient } from '@bike4mind/sdk';

const b4m = createClient({
  baseUrl: 'https://app.example.com', // your deployment; there is no default
  apiKey: process.env.B4M_API_KEY, // sent as `Authorization: Bearer b4m_live_...`
});
```

Other options:

- `getAuthToken: () => string | undefined | Promise<...>` runs before every request, and its token wins over `apiKey`. Use it for JWTs you refresh yourself.
- `fetch` is a custom fetch for timeouts, retries, proxies or tests.
- `headers` are sent on every request.

## Call any operation

`call(operationId, args)` takes the spec's `operationId`. `params` (path), `query` and `body` are typed per operation, and `params`/`body` are required exactly when the operation requires them.

```ts
const me = await b4m.call('getMe');
const models = await b4m.call('listModels', { query: { limit: 20 } });
const project = await b4m.call('getProject', { params: { id: projectId } });
await b4m.call('deleteProject', { params: { id: projectId } }); // 204: resolves undefined
```

`call` returns the parsed JSON body. A non-JSON 2xx body (for example the default binary audio from `synthesizeSpeech`) throws; use `raw`, `completions`, `turns` or the `tts`/`music`/`soundEffects` helpers. For a binary or streamed body, `raw(operationId, args)` returns the 2xx `Response` itself. `operations` maps each id to its `{ method, path }`.

## Stream a completion

```ts
for await (const event of b4m.completions({
  model: 'claude-sonnet-5-5',
  messages: [{ role: 'user', content: 'Hi' }],
})) {
  if (event.type === 'content') process.stdout.write(event.text);
  if (event.type === 'error') throw new Error(event.message);
}
```

The endpoint opens the stream only when it calls the model, so an invalid body, a rejected key or a rate limit is a JSON error with a real HTTP status, and the SDK throws it as `B4mApiError`. A failure after the stream opens arrives as a yielded `{ type: 'error' }` event, not a thrown error. Pass `{ signal }` to cancel, or `{ url }` to stream from a different endpoint; a relative `url` is joined under `baseUrl`. An absolute `url` receives the same `Authorization` header, so pass only an origin you trust. A stream that ends without `[DONE]` and without an error event throws.

## Chat turns

Stream each turn with `turns`. The key needs `ai:chat` or `ai:generate`. Pass `session_id` to continue a notebook, or `new_session: true` to start one:

```ts
for await (const event of b4m.turns({ new_session: true, message: 'Hello', model: 'claude-sonnet-5-5' })) {
  if (event.type === 'turn') console.log(event.session_id, event.quest_id);
  if (event.type === 'delta') process.stdout.write(event.text);
  if (event.type === 'error') throw new Error(event.message);
}
```

A non-2xx before the stream is a thrown `B4mApiError`. A failure after it opens arrives as a yielded `{ type: 'error' }` event. A stream that ends without `[DONE]` and without an error event throws `B4mStreamEndedError`; the turn may already be running, so check the notebook before sending the message again. Breaking out of the loop cancels the body, which the server treats as a detach: the turn keeps running and its reply is read from the quest. For the raw `Response`, use `b4m.raw('createSessionTurn', { body })`. [Reading the stream](https://docs.bike4mind.com/api/migrate-chat-to-turns#reading-the-stream) describes its events.

`chat` (the quest-based `POST /api/chat`) is deprecated, with a sunset date of 2027-06-30. It returns a handle whose `poll()` waits for the turn to finish. The [migration guide](https://docs.bike4mind.com/api/migrate-chat-to-turns) maps its fields onto turns and lists the ones with no equivalent.

`poll` backs off from `intervalMs` (default 1000 ms) up to `maxIntervalMs` (default 5000 ms). It throws `B4mQuestError` when the job ends with `type: "error"` (`reason: 'error'`), ends `stopped` (`'stopped'`), or outlives `timeoutMs` (`'timeout'`). `error.quest` holds the last state. To resume polling a known quest id, use `pollQuest(id)`.

## Image, video and music jobs

Image, video and music generations, agent executions and file uploads are plain `call`s: start the job, then poll its `get*` operation until `state` is terminal.

```ts
const { data: [job] } = await b4m.call('createImageJob', {
  body: { model: 'gpt-image-1', mode: 'generate', prompt: 'a red bicycle' },
  headers: { 'Idempotency-Key': crypto.randomUUID() },
});
let current = job;
while (current.state === 'pending' || current.state === 'running' || current.state === 'storing') {
  await new Promise(resolve => setTimeout(resolve, 2000));
  current = await b4m.call('getImageJob', { params: { id: job.id } });
}
console.log(current.output?.url);
```

`generateImage` and `editImage` (the quest-based `POST /api/v1/image-generations` and `/api/v1/image-edits`) are deprecated and stop working on 2027-02-17.

## Audio

`tts`, `music` and `soundEffects` always request `encoding: 'base64'`, so a result too large for the response comes back as the `delivery: 'url'` variant instead of a redirect. A server that predates `encoding` streams raw bytes; the SDK rebuilds the same inline shape from those bytes and the `X-B4M-Audio-*` headers.

```ts
const result = await b4m.tts({ text: 'Hello', voice: 'alloy' });
if (result.kind === 'audio' && result.data.delivery === 'inline') {
  const bytes = Buffer.from(result.data.audio, 'base64');
}
```

`tts` also returns `{ kind: 'saved-too-large', data }` when an older server rejects oversized audio with a 413 but kept a saved copy (`data.fabFileId`). To get binary audio directly, use `raw('synthesizeSpeech', { body: { text, encoding: 'binary' } })`.

## Bill the signed-in user

`exchangeIdToken` trades a user's B4M ID token for a short-lived API key that bills that user's credits. It is **server only**: it sends your client secret.

```ts
import { createClient, exchangeIdToken } from '@bike4mind/sdk';

const baseUrl = 'https://your-b4m-host';
const { apiKey, expiresAt } = await exchangeIdToken({
  baseUrl,
  clientId,
  clientSecret,
  idToken,
  signal: AbortSignal.timeout(10_000),
});
const b4m = createClient({ baseUrl, apiKey });
```

A failure throws `B4mApiError` with `errorCode` set to the OAuth `error` (`invalid_request`, `invalid_client`, `invalid_grant`, `access_denied`, `invalid_scope`, `subscription_required`, `temporarily_unavailable`) and `message` set to its `error_description`. On a 429, wait `retryAfterSeconds`.

Caching is yours: there is one live key per user and app (each exchange revokes the previous one), so keep the key per user and re-mint shortly before `expiresAt`. See [Bill the user, not yourself](https://docs.bike4mind.com/developers/building-on-b4m#5-bill-the-user-not-yourself) for the full contract.

## Errors

Any non-2xx response throws `B4mApiError`. An OAuth-style body (a snake_case `error` code and `error_description`) maps `error` to `errorCode` and `error_description` to `message`:

```ts
import { B4mApiError } from '@bike4mind/sdk';

try {
  await b4m.call('getMe');
} catch (error) {
  if (error instanceof B4mApiError) {
    error.status; // HTTP status
    error.errorCode; // e.g. 'insufficient_credits'; branch on this, not on the message
    error.requestId; // body request_id or the X-Request-ID header
    error.retryAfterSeconds; // from Retry-After on a 429
    error.body; // the parsed body
  }
}
```

## Types

Generated types are exported for your own code: `paths`, `components`, `Operations`, and the shortcut `Schemas` (for example `Schemas['ErrorResponse']`). Per-operation helpers are `JsonBody<'createProject'>`, `JsonResponse<'getQuest'>`, `PathParams<...>` and `QueryParams<...>`.

These names come straight from the spec (operationIds, schema names such as `getQuestResponse200`, status codes), so they are part of this package's public API: renaming one in the spec is a breaking change for code that imports it.

## Regenerating the types (contributors)

`src/generated/` is generated from `apps/client/public/openapi.json` and checked in. From the repo root:

```sh
pnpm turbo:openapi:generate   # regenerates the spec, then the SDK types
```

`pnpm --filter @bike4mind/sdk generate` regenerates only the SDK types from the current spec. CI fails when either is stale.

## Publishing

Released to npm from CI through npm trusted publishing (OIDC); no npm token is stored.
