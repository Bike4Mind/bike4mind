# @bike4mind/status-kit

Health checks, aggregation and a two-tier status endpoint for a product that shows up on the Bike4Mind status page. No runtime dependencies; it runs anywhere with the fetch `Request` and `Response` globals (Node 18+, Next.js, edge runtimes).

## Add it to a Next.js app

`app/api/status/route.ts`:

```ts
import { createStatusHandler, defineCheck, httpCheck } from '@bike4mind/status-kit';
import { db } from '@/lib/db';

export const dynamic = 'force-dynamic';

export const GET = createStatusHandler({
  checks: [
    defineCheck('database', async () => {
      await db.ping();
    }),
    httpCheck({ name: 'search', url: process.env.SEARCH_URL!, critical: false, degradedAfterMs: 1_500 }),
  ],
  detailToken: () => process.env.STATUS_DETAIL_TOKEN,
});

export const HEAD = GET;
```

## The two tiers

An anonymous `GET` returns exactly three keys:

```json
{ "status": "operational", "checkedAt": "2026-12-04T10:00:00.000Z", "schemaVersion": 1 }
```

A request with `Authorization: Bearer <detailToken>` also gets `checks`, one report per check:

```json
{
  "status": "partial_outage",
  "checkedAt": "2026-12-04T10:00:00.000Z",
  "schemaVersion": 1,
  "checks": [
    { "name": "database", "status": "ok", "critical": true, "latencyMs": 4 },
    { "name": "search", "status": "down", "critical": false, "latencyMs": 5001, "message": "timed out after 5000ms" }
  ]
}
```

A wrong token, or a token sent when none is configured, gets a `401` rather than a silent downgrade to the anonymous tier. A major outage answers `503` with the same body, so a plain uptime monitor sees it too. Other methods get a `405`.

## Checks and aggregation

- A check function returns nothing (ok), `'ok' | 'degraded' | 'down'`, or `{ status, message }`. A throw, a timeout (`timeoutMs`, default 5s) or any other value is `down`. The check gets an `AbortSignal` that fires on timeout.
- Messages are cut to 500 characters. Put the error, never a response body or a secret, in them: the detailed tier returns them.
- Overall status: any critical check `down` is `major_outage`, any other check `down` is `partial_outage`, any check `degraded` is `degraded`, otherwise `operational`. Checks are critical unless `critical: false`.
- Results are cached for `cacheMs` (default 10s) and concurrent requests share one run, so traffic to the endpoint does not multiply load on what it checks.

## Parsing a status endpoint

`parseStatusResponse(body)` reads either tier and reports which one it got, or an error. It drops unknown keys, so a newer kit stays readable.
