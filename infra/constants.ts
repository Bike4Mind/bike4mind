export const isPreviewStage = process.env.IS_PREVIEW === 'true' || isPreviewStageName($app.stage);
const isStagingStage = $app.stage === 'dev';

/**
 * Whether this stage creates its scheduled crons at all. Only production and dev do; every other
 * stage (PR previews, shared-dev, personal stages) skips them outright rather than deploying
 * them disabled: a disabled EventBridge rule still counts against the default bus's per-account
 * rule quota, which every preview in the account shares.
 * Crons that should also run on previews (infra/cron.ts) are created unconditionally, or gated on a
 * preview-aware flag such as `runsLoopScheduler`.
 */
export const runsScheduledJobs = SCHEDULED_JOB_STAGES.includes($app.stage);
/**
 * The loop scheduler also runs on PR previews so loops are testable there (it idles while `EnableLoops`
 * is off). Personal and shared-dev stages still skip it: one rule per open preview is the accepted quota cost.
 */
export const runsLoopScheduler = runsScheduledJobs || isPreviewStage;
/** Whether this deploy invokes the DatabaseMigrator (infra/database.ts); manual and `sst dev` deploys do not. */
export const migratorRunsOnDeploy = process.env.CI === 'true' && !$dev;
/** Stages that run at full production scale (reserved concurrency, full memory, etc.).
 * Declared in @bike4mind/infra so the admin System Secrets page reads the same roster. */
import { PRODUCTION_STAGES, SCHEDULED_JOB_STAGES, isPreviewStageName } from '@bike4mind/infra';
export { PRODUCTION_STAGES };

/** Stage default for log groups set in `infra/`; must match `resolveDefaultLogging` in b4m-core/infra. */
export const STAGE_LOG_RETENTION = $app.stage === 'production' ? '1 month' : '1 week';
/** STAGE_LOG_RETENTION in days, for a log group declared as a raw aws.cloudwatch.LogGroup. */
export const STAGE_LOG_RETENTION_DAYS = STAGE_LOG_RETENTION === '1 month' ? 30 : 7;

/**
 * Subscriber options for a single-record queue handler (one that reads only
 * `event.Records[0]` rather than iterating `event.Records`).
 *
 * SQS defaults an event-source mapping to a batch size of 10. A single-record handler
 * that returns success after reading record 0 causes SQS to delete the WHOLE batch as
 * processed, so records 1..N are silently dropped: nothing errors and nothing is
 * dead-lettered. Pinning size 1 makes each record its own invocation, so a failure can
 * only ever lose the record that actually failed (and that one goes to the DLQ).
 *
 * A handler that genuinely needs throughput must instead iterate `event.Records` and
 * report partial-batch failures (ReportBatchItemFailures) -- do NOT reach for this const.
 */
export const SINGLE_RECORD_BATCH = { batch: { size: 1 } } as const;

/**
 * Registers the fake video, music, image and audio (speech, sound effect) providers so the generation-job path can be
 * exercised end to end without a paid provider key. Never set on production-scale stages, which must only ever reach real providers.
 */
export const TEST_GENERATION_PROVIDER_ENVIRONMENT: Record<string, string> = PRODUCTION_STAGES.includes($app.stage)
  ? {}
  : {
      ENABLE_TEST_VIDEO_PROVIDER: 'true',
      ENABLE_TEST_MUSIC_PROVIDER: 'true',
      ENABLE_TEST_IMAGE_PROVIDER: 'true',
      ENABLE_TEST_AUDIO_PROVIDER: 'true',
    };

/**
 * Registers the free `test-decisions` model so POST /api/v1/decisions can be exercised end to end without a vendor
 * key. Never set on production-scale stages. Only the web function serves decisions.
 */
export const TEST_DECISION_PROVIDER_ENVIRONMENT: Record<string, string> = PRODUCTION_STAGES.includes($app.stage)
  ? {}
  : { ENABLE_TEST_DECISION_PROVIDER: 'true' };

export const DEFAULT_LAMBDA_ENVIRONMENT = {
  SEED_APP_NAME: $app.name,
  SEED_STAGE_NAME: $app.stage,
  NEXT_PUBLIC_SEED_STAGE_NAME: $app.stage,
  // Account-tied deployment domain, available to every lambda so server code can derive
  // hosts/URLs from it with no brand fallback (issue #9306). Empty when unset.
  // NOTE: APP_URL is NOT set here — it is injected per-construct (see infra/web.ts). Any
  // handler that calls requireEnv('APP_URL') must run in a lambda whose env includes APP_URL.
  SERVER_DOMAIN: process.env.SERVER_DOMAIN || '',
  // Brand identity, externalized for open-core (issue #9310). All three carry NO brand
  // fallback — empty when unset — so a fresh clone never ships the "Bike4Mind" literal.
  // APP_NAME: product/display name; WEBSITE_URL: marketing site URL; PLATFORM_EMAIL_DOMAIN:
  // inbound-email recipient domain (e.g. "@app.<domain>"). Operators set these per deploy.
  APP_NAME: process.env.APP_NAME || '',
  WEBSITE_URL: process.env.WEBSITE_URL || '',
  PLATFORM_EMAIL_DOMAIN: process.env.PLATFORM_EMAIL_DOMAIN || '',
  // Absolute https URL of the default link-card image (1200x630) for shared artifacts.
  // Empty means shared links unfurl without an image.
  PUBLISH_SHARE_IMAGE_URL: process.env.PUBLISH_SHARE_IMAGE_URL || '',
  // Account-tied Stripe price ids, externalized for open-core (issue #9306). `next build`
  // inlines the NEXT_PUBLIC_* values into the client bundle, but the Stripe fulfillment
  // handlers run as standalone event-bus Lambdas (infra/eventBus.ts) that read them from
  // process.env at runtime — without these rows the webhook plan lookup silently missed
  // and paid invoices granted no subscription/credits (issue #9971). No brand fallback —
  // empty when unset.
  NEXT_PUBLIC_STRIPE_PRICE_PRO_TEST: process.env.NEXT_PUBLIC_STRIPE_PRICE_PRO_TEST || '',
  NEXT_PUBLIC_STRIPE_PRICE_PRO_PROD: process.env.NEXT_PUBLIC_STRIPE_PRICE_PRO_PROD || '',
  NEXT_PUBLIC_STRIPE_PRICE_K2PLUS_MONTHLY_TEST: process.env.NEXT_PUBLIC_STRIPE_PRICE_K2PLUS_MONTHLY_TEST || '',
  NEXT_PUBLIC_STRIPE_PRICE_K2PLUS_MONTHLY_PROD: process.env.NEXT_PUBLIC_STRIPE_PRICE_K2PLUS_MONTHLY_PROD || '',
  NEXT_PUBLIC_STRIPE_PRICE_K2PLUS_YEARLY_TEST: process.env.NEXT_PUBLIC_STRIPE_PRICE_K2PLUS_YEARLY_TEST || '',
  NEXT_PUBLIC_STRIPE_PRICE_K2PLUS_YEARLY_PROD: process.env.NEXT_PUBLIC_STRIPE_PRICE_K2PLUS_YEARLY_PROD || '',
  NEXT_PUBLIC_STRIPE_PRICE_LIBONC_TEST: process.env.NEXT_PUBLIC_STRIPE_PRICE_LIBONC_TEST || '',
  NEXT_PUBLIC_STRIPE_PRICE_LIBONC_PROD: process.env.NEXT_PUBLIC_STRIPE_PRICE_LIBONC_PROD || '',
  NEXT_PUBLIC_STRIPE_PRICE_ORG_SUB_TEST: process.env.NEXT_PUBLIC_STRIPE_PRICE_ORG_SUB_TEST || '',
  NEXT_PUBLIC_STRIPE_PRICE_ORG_SUB_PROD: process.env.NEXT_PUBLIC_STRIPE_PRICE_ORG_SUB_PROD || '',
  // Credit-valuation knobs (b4m-core/common/src/pricing.ts). Same dual nature as
  // the Stripe ids above: build-time inlined and runtime-read. Empty == in-source defaults.
  NEXT_PUBLIC_PRICE_MARGIN: process.env.NEXT_PUBLIC_PRICE_MARGIN || '',
  NEXT_PUBLIC_USD_TO_CREDITS_RATE: process.env.NEXT_PUBLIC_USD_TO_CREDITS_RATE || '',
  // Internal-staff domains for the analytics internal-user count (#172). Runtime-read in
  // @bike4mind/database (not inlined by next build), so the report cron + web lambdas need
  // it here — else it reads undefined and internalUsers=0. No brand fallback.
  NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS: process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS || '',
  // Curated domain->display-name map for internal-org analytics grouping (#350). Runtime-read by
  // inferOrganizationFromEmail in the report cron. No brand fallback; empty == title-cased domain.
  NEXT_PUBLIC_INTERNAL_ORG_DISPLAY_NAMES: process.env.NEXT_PUBLIC_INTERNAL_ORG_DISPLAY_NAMES || '',
  // Enable E2E test endpoints (/api/test/*) on preview and staging deployments
  E2E_ENDPOINTS_ENABLED: isPreviewStage || isStagingStage ? 'true' : '',
  // Suppress punycode deprecation warning (DEP0040) from SST's transitive aws-sdk v2 dependency
  NODE_OPTIONS: '--disable-warning=DEP0040',
};
