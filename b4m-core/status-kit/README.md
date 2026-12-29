# @bike4mind/status-kit

Health checks, aggregation and a two-tier status endpoint for a product that shows up on the Bike4Mind status page. No runtime dependencies; it runs anywhere with the fetch `Request` and `Response` globals (Node 18+, Next.js, edge runtimes).

The package is private to this monorepo for now: it is not on npm, so a product in another repository cannot install it yet.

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

## Point `status.<domain>` at the status page

Deploy this as the whole app behind `status.<domain>`, for example `app/[[...path]]/route.ts` in a Next.js project:

```ts
import { createStatusDomainHandler } from '@bike4mind/status-kit';

export const GET = createStatusDomainHandler({ product: 'example-app', statusPage: 'https://status.bike4mind.com' });
export const HEAD = GET;
```

Every request gets a `302` to the product's page on the status site, marked so the status hub reads the domain as verified. [STATUS_DOMAIN.md](./STATUS_DOMAIN.md) is the contract and the check (`probeStatusDomain`) for a redirect written another way.

## Show the status badge

```tsx
import { StatusBadge } from '@bike4mind/status-kit/react';

<StatusBadge product="example-app" name="Example App" statusPage="https://status.bike4mind.com" />;
```

It renders the live badge image from the status site, linked to the product page. Pass `link={false}` for the bare image.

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

## Conformance

[CONTRACT.md](./CONTRACT.md) is the full contract. Check an endpoint against it in two places.

In a unit test, against the handler itself:

```ts
import { runConformance } from '@bike4mind/status-kit';
import { expect, it } from 'vitest';
import { GET } from '@/app/api/status/route';

it('meets the status-kit contract', async () => {
  process.env.STATUS_DETAIL_TOKEN = 'test-token';
  const report = await runConformance({ target: GET, detailToken: 'test-token' });
  expect(report.failures).toEqual([]);
});
```

In CI after a deploy, against the deployed URL. The command ships with the package, so run it through the package manager of the product that depends on it, never through a bare `npx`, which would fetch whatever the registry serves under that name:

```bash
STATUS_DETAIL_TOKEN="$STAGING_STATUS_DETAIL_TOKEN" pnpm exec b4m-status-kit-conformance https://staging.example.com/api/status
```

It exits `0` when the endpoint conforms, `1` when a check fails and `2` on a usage error. Without the detail token the detailed-tier check is skipped; `--token-env <name>` reads the token from another variable, `--timeout <ms>` sets the per-request timeout and `--json` prints the report as JSON. The token is only sent over `https`, or `http` to a loopback host.
