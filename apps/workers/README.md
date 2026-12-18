# @bike4mind/workers

Background work that used to live under `apps/client/server`, moved here one category at a time.

| Path | What | Runs as |
|---|---|---|
| `src/events/` | EventBridge event handlers (session naming, summarization, tagging, spider, Slack alarm forwarders, Stripe events) | Lambdas declared in `infra/*.ts` by handler path |
| `src/cron/` | Scheduled handlers (sweeps, reconcilers, reports) | Lambdas declared in `infra/cron.ts`; some sweeps also run as self-host scheduled tasks |
| `src/jobs/` | DataSyncer: seeds a preview stage with staging config on its first deploy | Lambda declared in `infra/dataSyncer.ts` |
| `src/emailIngestion/` | Inbound email parser and analyzer SQS consumers | Lambdas declared in `infra/emailIngestion.ts` |
| `src/queueHandlers/` | SQS queue handlers: comms/ops, data-lake pipeline, What's New, image generation, quest export, lake ingest, the agent executor, and the Slack quest processor | Lambdas declared in `infra/*.ts` by handler path; the agent executor also runs self-host through `src/agentExecutor/` |
| `src/s3/` | S3 upload-complete handlers for app files and FabFiles (moderation, storage charge, chunk enqueue) | Bucket notification subscribers in `infra/buckets.ts` and `infra/queues.ts` |
| `src/database/` | Database migrator, seeder and preview cleaner | Lambdas declared in `infra/database.ts`, invoked on deploy and preview teardown |
| `src/media/` | Image processor (PNG conversion and resizing with jimp) | Lambda declared in `infra/imageProcessor.ts` |
| `src/cli/` | CLI tools endpoint (the Lambda transport of the tools contract) | Lambda declared in `infra/cliToolHandler.ts` |
| `src/security/` | Security alert processor and Active Defense attack-simulation runner | Lambdas declared in `infra/securityAlerts.ts` and `infra/cron.ts` |
| `src/selfhost/` | Self-host worker runner: SQS long-poll loop, scheduler, and event dispatch | The `worker` service in `compose.selfhost.yaml` |
| `src/agentExecutor/` | Self-host agent executor: HTTP + SQS consumer that runs agent starts and resumes | The `agentexecutor` service in `compose.selfhost.yaml` |

## Interim bridge into apps/client

Handlers no longer import `apps/client/server` through the `@server/*` alias; shared server code lives in `packages/server-utils`. `tsconfig.json` and `vitest.config.mts` still map some client aliases into `../client`. The dependency is one-way:

- `apps/workers` may import `apps/client/server` code through those aliases.
- The self-host `worker` and `agentexecutor` services run under `tsconfig.selfhost.json`, which extends `tsconfig.json` and also includes `../client/**/*.ts`. tsx applies compilerOptions only to included files, so without it the bridged client files would transpile outside strict mode. It is runtime-only; `tsc` never reads it.
- `apps/client` must never import `apps/workers` (`@workers/*`). ESLint enforces this, and also stops workers from importing UI code (`@client/app/*`, React, Next, MUI).

Code that both a client route and a worker need belongs in `packages/server-utils` (for example `packages/server-utils/src/utils/eventBus.ts` and `packages/server-utils/src/utils/sqsDelivery.ts`), not here. Code that only workers reach lives here, even when it is a helper rather than a handler (for example `src/utils/eventContext.ts` and `src/s3/chunkScan.ts`).

## Tests

```bash
pnpm --filter @bike4mind/workers test              # unit suites
pnpm --filter @bike4mind/workers test:integration  # real-Mongo *.e2e.test.ts suites
pnpm --filter @bike4mind/workers typecheck
```

Tests reuse `apps/client/vitest.setup.ts`. CI runs the unit lane in the `cli-workers` test shard and the integration lane in the `workers-integration` leg.

### Release-note generation recovery

Release-note jobs retain one accounting receipt per `generationId`. Optional repair and omitted-triage calls may retain an already validated draft when their exact provider attempt is durably unresolved. The fallback is authorized before dispatch and recorded in the owned receipt; retries reuse that decision without another provider call. Unknown spend remains unresolved, not zero-cost usage.

A primary call without trustworthy usage remains fenced. Each failed delivery emits a `Failure` metric with its accounting reason and logs operator-recovery guidance. Inspect the unresolved attempt and reconcile the provider outcome before deliberately enqueueing a new job with a fresh `generationId`. A fresh identifier represents a new paid generation; do not automatically replace it on retry or infer zero usage from an HTTP or network error. Ledger and receipt-storage failures continue to fail the job, including when a usable draft exists.
