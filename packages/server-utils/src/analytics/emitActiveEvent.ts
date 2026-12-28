import crypto from 'crypto';
import { z } from 'zod';
import {
  OVERWATCH_ANALYTICS_SCHEMA_VERSION,
  OVERWATCH_ANONYMOUS_USER_ID,
  OVERWATCH_PAGE_VIEW_EVENT,
  OVERWATCH_UNKNOWN_SESSION_ID,
  OVERWATCH_VISIT_EVENT,
} from '@bike4mind/common';
import type { OverwatchAnalyticsEvent, OverwatchUtm } from '@bike4mind/common';
import { Config } from '../utils/config';
import { emitMetric } from '../utils/cloudwatch';
import { laneMetadata } from './lane';
import { pseudonymizeUserId } from './pseudonymize';
import { productIdSchema } from './productId';
import { Logger } from '@bike4mind/observability';

const NOT_CONFIGURED = 'not-configured';
const EMIT_TIMEOUT_MS = 2_000;

/**
 * Counted once per failed emit that asked for `reportFailure` (the billing events). A warning only
 * reaches someone already reading the logs; infra/alarms.ts alarms on this count, so an ingest
 * outage or a bad key does not drop billing events unnoticed. The namespace, name and Stage
 * dimension must match that alarm exactly.
 */
export const INGEST_FAILURE_METRIC = { namespace: 'Lumina5/Analytics', name: 'IngestEmitFailed' } as const;

/**
 * Counted when a failed reportFailure emit could not be dead-lettered either, so the event is gone.
 * infra/alarms.ts alarms on any; namespace, name and Stage dimension must match that alarm.
 */
export const INGEST_LOST_METRIC = { namespace: 'Lumina5/Analytics', name: 'IngestEmitLost' } as const;

/**
 * Retry budget for reportFailure emits, which the Stripe webhook awaits: at worst EMIT_MAX_ATTEMPTS
 * timeouts of EMIT_TIMEOUT_MS plus the delays and jitter, about 7.2s, then one SQS send.
 */
export const EMIT_MAX_ATTEMPTS = 3;
/** Delay before the 2nd and 3rd attempt, in ms; each gets up to EMIT_RETRY_JITTER_MS added. */
export const EMIT_RETRY_DELAYS_MS = [200, 800] as const;
export const EMIT_RETRY_JITTER_MS = 100;

/** The product this app reports as. Its key is OVERWATCH_INGEST_KEY. */
export const HOST_PRODUCT_ID = 'bike4mind';

function isSet(value: string | undefined): value is string {
  return !!value && value !== NOT_CONFIGURED;
}

/**
 * Other products served from this deployment (premium overlays) each post under their own
 * Overwatch product, and the ingest endpoint only accepts a key's own productId. Their keys live in
 * one JSON secret, OVERWATCH_PRODUCT_INGEST_KEYS: `{"<productId>": "<ingest key>"}`, so adding a
 * product is a secret change, not an infra change. Malformed JSON or a non-string value reads as
 * "no key", and that product's events are dropped - telemetry never throws.
 */
function productIngestKeys(): Record<string, string> {
  const raw = Config.OVERWATCH_PRODUCT_INGEST_KEYS;
  if (!isSet(raw)) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (e): e is [string, string] => typeof e[1] === 'string' && isSet(e[1])
      )
    );
  } catch {
    return {};
  }
}

/** The ingest key for a product, or undefined when it has none. For callers that post other Overwatch writes (such as a daily stats snapshot) with the same key. */
export function ingestKeyFor(productId: string): string | undefined {
  if (productId === HOST_PRODUCT_ID)
    return isSet(Config.OVERWATCH_INGEST_KEY) ? Config.OVERWATCH_INGEST_KEY : undefined;
  const keys = productIngestKeys();
  return Object.hasOwn(keys, productId) ? keys[productId] : undefined;
}

export function isAnalyticsConfigured(productId: string = HOST_PRODUCT_ID): boolean {
  return (
    Config.B4M_ANALYTICS_ENABLED?.toLowerCase() !== 'false' &&
    isSet(Config.OVERWATCH_INGEST_URL) &&
    isSet(Config.OVERWATCH_PSEUDONYM_SALT) &&
    !!ingestKeyFor(productId)
  );
}

// Strip query string and fragment - never forward URL params from the Referer header.
export function sanitizeReferrer(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    const cleaned = `${url.protocol}//${url.host}${url.pathname}`;
    return cleaned;
  } catch {
    return undefined;
  }
}

export interface EmitOptions {
  // Pre-pseudonymized userId (caller computes via pseudonymizeUserId for the throttle key,
  // then passes it here to avoid computing HMAC twice).
  pseudoUserId: string;
  sessionId: string;
  userType: 'subscriber' | 'free';
  /** A test persona or test-domain account: its event is stamped with the synthetic lane (lane.ts). */
  isSynthetic?: boolean;
  /** `User.isInternal`: the team's own account, stamped `internal: true` unless synthetic (lane.ts). */
  isInternal?: boolean;
  /** An admin, which lane.ts also reads as internal. */
  isAdmin?: boolean;
  referrer?: string;
  utm?: OverwatchUtm;
}

export interface VisitEmitOptions {
  /** The visit's own identifier - see visitSession.ts for what one visit means. */
  sessionId: string;
  /** The site the visitor came from, as an origin (visitLanding.ts). */
  referrer?: string;
  utm?: OverwatchUtm;
  /** The path the visit landed on, already cleaned (visitLanding.ts). */
  landingPath?: string;
}

export interface PageViewEmitOptions {
  /** The visit the page belongs to (visitSession.ts); the page is never the start of one. */
  sessionId: string;
  /** The page's path, already cleaned (visitLanding.ts cleanLandingPath). */
  path: string;
}

/**
 * The signal DAU is counted from: once per active user per day (per visit for a marked user, see
 * analyticsMiddleware). A synthetic user's is marked with the synthetic lane and an internal
 * account's with `internal: true` rather than dropped, so persona and staff activity can be told
 * apart from customers' instead of being counted as theirs.
 */
export async function emitActiveEvent(opts: EmitOptions): Promise<void> {
  return postEvent({
    userId: opts.pseudoUserId,
    sessionId: opts.sessionId,
    event: 'active',
    ...(opts.referrer !== undefined && { referrer: opts.referrer }),
    ...(opts.utm !== undefined && { utm: opts.utm }),
    metadata: { userType: opts.userType, ...laneMetadata(opts) },
  });
}

/**
 * One event per visit, carrying no user identity at all.
 *
 * Deliberately anonymous even when the visitor is signed in. A visit count needs an
 * identifier per visit, not a person per visit, and the person is already reported by
 * emitActiveEvent above; sending one here would mean a signed-in visit and an anonymous
 * visit were stored as different kinds of record, and the funnel's first stage would go
 * back to counting two different things. It also means the acquisition stage carries the
 * least data that can answer it: an id this server minted, the referrer's origin, the landing
 * path and the campaign cookie - no user, no user type, and no lane (lane.ts): nothing on this
 * request says whose visit it is, so a lane would have to come from what the visitor sends. A
 * marked user's visit is set apart downstream through their marked `active` under the same id.
 */
export async function emitVisitEvent(opts: VisitEmitOptions): Promise<void> {
  return postEvent({
    userId: OVERWATCH_ANONYMOUS_USER_ID,
    sessionId: opts.sessionId,
    event: OVERWATCH_VISIT_EVENT,
    ...(opts.referrer !== undefined && { referrer: opts.referrer }),
    ...(opts.utm !== undefined && { utm: opts.utm }),
    ...(opts.landingPath !== undefined && { metadata: { landingPath: opts.landingPath } }),
  });
}

/**
 * One event per page of a visit after its landing, so those pages, and the page the visit ended
 * on, are known: a page the app moves to (pages/api/analytics/page.ts) or a later page load
 * (pages/api/analytics/visit.ts). Anonymous for the same reason as the visit event above, and on
 * the same visit id, so it joins that visit and never adds one.
 */
export async function emitPageViewEvent(opts: PageViewEmitOptions): Promise<void> {
  return postEvent({
    userId: OVERWATCH_ANONYMOUS_USER_ID,
    sessionId: opts.sessionId,
    event: OVERWATCH_PAGE_VIEW_EVENT,
    metadata: { path: opts.path },
  });
}

// These marks have the same meaning for every product. A product-owned schema cannot redefine them.
const sharedProductMetadataFields = {
  userType: z.enum(['subscriber', 'free']).optional(),
  lane: z.literal('synthetic').optional(),
  internal: z.literal(true).optional(),
  userAction: z.literal(false).optional(),
};

/** Field validators owned by a product. Each validator must return a flat metadata value. */
export type ProductEventMetadataFields = Readonly<Record<string, z.ZodType<string | number | boolean | undefined>>>;

const productMetadataSchema = z.object({
  ...sharedProductMetadataFields,
  method: z.enum(['otc', 'google', 'facebook', 'github', 'apple', 'okta', 'saml', 'admin', 'link']).optional(),
  hopId: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
  srcProductId: productIdSchema.optional(),
  src: productIdSchema.optional(),
  dest: productIdSchema.optional(),
  verified: z.literal(true).optional(),
  touch: z.enum(['first', 'last', 'both']).optional(),
  attribution: z.literal('self-reported').optional(),
  amount: z.number().finite().nonnegative().optional(),
  source: z.literal('signup').optional(),
  feature: z.literal('chat').optional(),
  secondsSinceSignup: z.number().int().nonnegative().optional(),
  kind: z.enum(['subscription', 'credits']).optional(),
  value: z.number().finite().nonnegative().optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  billingReason: z
    .enum([
      'subscription_create',
      'subscription_cycle',
      'subscription_update',
      'subscription',
      'manual',
      'upcoming',
      'subscription_threshold',
      'quote_accept',
      'automatic_pending_invoice_item_invoice',
    ])
    .optional(),
  periodEnd: z.iso.datetime({ offset: false }).optional(),
  reason: z.enum(['cancellation_requested', 'payment_disputed', 'payment_failed', 'unknown']).optional(),
  plan: z.enum(['Professional', 'Team', 'LibreOncology', 'K2 Plus', 'unknown']).optional(),
  interval: z.enum(['monthly', 'yearly']).optional(),
  daysSubscribed: z.number().int().nonnegative().optional(),
  attempt: z.number().int().nonnegative().optional(),
  initiatedBy: z.enum(['admin', 'self']).optional(),
  wasSubscriber: z.boolean().optional(),
  daysSinceSignup: z.number().int().nonnegative().optional(),
  fromPlan: z.enum(['Professional', 'Team', 'LibreOncology', 'K2 Plus', 'unknown']).optional(),
  toPlan: z.enum(['Professional', 'Team', 'LibreOncology', 'K2 Plus', 'unknown']).optional(),
  fromInterval: z.enum(['monthly', 'yearly']).optional(),
  toInterval: z.enum(['monthly', 'yearly']).optional(),
  direction: z.enum(['upgrade', 'downgrade', 'same_tier', 'unknown']).optional(),
});

export interface ProductEventOptions {
  /** The Overwatch product the event is counted under. Needs a key in OVERWATCH_PRODUCT_INGEST_KEYS. */
  productId: string;
  event: string;
  /**
   * The raw user id. Pseudonymized here with the same salt as every other emit, so the raw id never
   * leaves this module and one person is one user across products. Omit for an anonymous event.
   */
  userId?: string;
  /** The visit id (see visitSession.ts). Omitted means there was no visit to name. */
  sessionId?: string;
  userType?: 'subscriber' | 'free';
  referrer?: string;
  utm?: OverwatchUtm;
  /** Known categorical and numeric fields only; unknown or invalid fields are not emitted. */
  metadata?: Record<string, string | number | boolean>;
  /**
   * Product-owned Zod field validators, defined beside that product's event builders. When supplied,
   * these replace the host's field vocabulary; shared user/lane marks remain host-validated.
   * Unknown and invalid fields are omitted individually, so one bad value never drops valid fields.
   * Field validators are synchronous and return flat values; object-level refinements do not apply.
   */
  metadataFields?: ProductEventMetadataFields;
  /**
   * A caller-chosen UUID for an event that may be sent more than once for one occurrence (a
   * retried webhook). The receiver de-duplicates on eventId. Random when omitted.
   */
  eventId?: string;
  /** Log failed delivery for events that need an observable best-effort attempt. */
  reportFailure?: boolean;
}

/**
 * One event under any product this deployment serves. Fire-and-forget like the emits above: no-op
 * when that product has no key, never throws, and bounded by the same 2s timeout, plus one metric
 * write when a `reportFailure` emit fails.
 */
export async function emitProductEvent(opts: ProductEventOptions): Promise<void> {
  const event = buildProductEvent(opts, new Date());
  if (!event) return;
  return sendEvent(event, opts.reportFailure);
}

/**
 * The event emitProductEvent posts for `opts`, stamped `at`, or undefined when that product is not
 * configured. Split out so a replay of a lost event (packages/scripts
 * replayOverwatchBillingEvents.ts) rebuilds it through the same code, with its original time.
 */
export function buildProductEvent(opts: ProductEventOptions, at: Date): OverwatchAnalyticsEvent | undefined {
  if (!isAnalyticsConfigured(opts.productId)) return undefined;
  const candidateMetadata = { ...opts.metadata, ...(opts.userType !== undefined && { userType: opts.userType }) };
  const entries: [string, string | number | boolean][] = [];
  const shape: ProductEventMetadataFields = opts.metadataFields
    ? { ...opts.metadataFields, ...sharedProductMetadataFields }
    : productMetadataSchema.shape;
  const dropped = Object.keys(candidateMetadata).filter(key => !Object.hasOwn(shape, key));
  for (const [key, schema] of Object.entries(shape)) {
    const value = candidateMetadata[key as keyof typeof candidateMetadata];
    if (value === undefined) continue;
    try {
      const parsed = schema.safeParse(value);
      if (parsed.success && parsed.data !== undefined) entries.push([key, parsed.data]);
      else dropped.push(key);
    } catch {
      // Product refinements can throw (including an accidental async refinement). Keep telemetry
      // best-effort and diagnose the rejected field through the same value-free warning below.
      dropped.push(key);
    }
  }
  if (dropped.length > 0) {
    Logger.warn('[b4m-analytics] product event metadata fields dropped', {
      event: opts.event,
      productId: opts.productId,
      keys: dropped,
    });
  }
  const metadata = Object.fromEntries(entries);
  return assembleEvent(
    {
      userId: opts.userId ? pseudonymizeUserId(opts.userId) : OVERWATCH_ANONYMOUS_USER_ID,
      sessionId: opts.sessionId ?? OVERWATCH_UNKNOWN_SESSION_ID,
      event: opts.event,
      ...(opts.referrer !== undefined && { referrer: opts.referrer }),
      ...(opts.utm !== undefined && { utm: opts.utm }),
      ...(Object.keys(metadata).length > 0 && { metadata }),
    },
    opts.productId,
    opts.eventId ?? crypto.randomUUID(),
    at
  );
}

interface EventFields {
  userId: string;
  sessionId: string;
  event: string;
  referrer?: string;
  utm?: OverwatchUtm;
  metadata?: Record<string, string | number | boolean>;
}

function assembleEvent(fields: EventFields, productId: string, eventId: string, at: Date): OverwatchAnalyticsEvent {
  return {
    eventId,
    schemaVersion: OVERWATCH_ANALYTICS_SCHEMA_VERSION,
    productId,
    timestamp: at.toISOString(),
    ...fields,
  };
}

async function postEvent(fields: EventFields, productId: string = HOST_PRODUCT_ID): Promise<void> {
  if (!isAnalyticsConfigured(productId)) return;
  return sendEvent(assembleEvent(fields, productId, crypto.randomUUID(), new Date()));
}

type AttemptOutcome =
  | { kind: 'delivered' }
  /** Worth another attempt: a network failure or timeout (no status), a 5xx, 408 or 429. */
  | { kind: 'transient'; status?: number }
  /** Another attempt would get the same answer: a redirect or any other 4xx. */
  | { kind: 'permanent'; status: number; redirect: boolean };

function classify(res: Response): AttemptOutcome {
  // redirect: 'manual' surfaces a 3xx as an opaque-redirect response (status 0).
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    return { kind: 'permanent', status: res.status, redirect: true };
  }
  if (res.status >= 200 && res.status < 300) return { kind: 'delivered' };
  if (res.status >= 500 || res.status === 408 || res.status === 429) return { kind: 'transient', status: res.status };
  return { kind: 'permanent', status: res.status, redirect: false };
}

async function attemptSend(event: OverwatchAnalyticsEvent, url: string, key: string): Promise<AttemptOutcome> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), EMIT_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // x-api-key per apiKeyAuth.ts - NOT Bearer (Bearer falls through to JWT auth -> 401)
        'x-api-key': key,
      },
      body: JSON.stringify({ event }),
      signal: ac.signal,
      // Do not follow 30x redirects: unlike Authorization (auto-stripped on cross-origin redirects
      // per the Fetch spec), x-api-key is a custom header that Node/undici does NOT auto-strip -
      // refusing to follow redirects is the only thing preventing key replay to another host.
      redirect: 'manual',
    });
    return classify(res);
  } catch {
    return { kind: 'transient' };
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** One warning per final outcome, status only, never the key or body. */
function warnFailure(
  outcome: Exclude<AttemptOutcome, { kind: 'delivered' }>,
  productId: string,
  reportFailure: boolean
) {
  if (outcome.kind === 'permanent' && outcome.redirect) {
    // Almost always a misconfigured OVERWATCH_INGEST_URL (scheme, host, or trailing-slash redirect);
    // logged so the misconfig is diagnosable instead of every emit silently dropping.
    Logger.warn('[b4m-analytics] ingest URL returned a redirect \u2014 check OVERWATCH_INGEST_URL', {
      status: outcome.status,
      productId,
    });
  } else if (outcome.kind === 'permanent') {
    Logger.warn('[b4m-analytics] permanent ingest error', { status: outcome.status, productId });
  } else if (reportFailure && outcome.status !== undefined) {
    Logger.warn('[b4m-analytics] ingest server error', { status: outcome.status, productId });
  } else if (reportFailure) {
    Logger.warn('[b4m-analytics] ingest request failed', { productId });
  }
}

/**
 * Posts one event. Without reportFailure it is one best-effort attempt: a failure is at most a
 * warning, and OverwatchUserDay's upsert dedups across instances but does not recover a user-day
 * whose every emit failed. With reportFailure (billing events) a transient failure is retried
 * (EMIT_MAX_ATTEMPTS, EMIT_RETRY_DELAYS_MS), and an event that still fails is counted on
 * INGEST_FAILURE_METRIC and parked on overwatchAnalyticsEmitDLQ for replay. Never throws.
 */
async function sendEvent(event: OverwatchAnalyticsEvent, reportFailure = false): Promise<void> {
  const { productId } = event;
  const url = Config.OVERWATCH_INGEST_URL;
  const key = ingestKeyFor(productId);
  // Every caller checked isAnalyticsConfigured() first, so both are set; narrows the type here.
  if (!url || !key) return;

  const maxAttempts = reportFailure ? EMIT_MAX_ATTEMPTS : 1;
  let outcome = await attemptSend(event, url, key);
  for (let attempt = 1; outcome.kind === 'transient' && attempt < maxAttempts; attempt++) {
    await sleep(EMIT_RETRY_DELAYS_MS[attempt - 1] + Math.random() * EMIT_RETRY_JITTER_MS);
    outcome = await attemptSend(event, url, key);
  }
  if (outcome.kind === 'delivered') return;

  warnFailure(outcome, productId, reportFailure);
  if (!reportFailure) return;

  // emitMetric swallows its own failures; the catches keep this emit's never-throws contract from
  // resting on that.
  await emitMetric(INGEST_FAILURE_METRIC.namespace, INGEST_FAILURE_METRIC.name, 1, { Stage: Config.STAGE }).catch(
    () => {}
  );
  try {
    // Lazy: the SQS client stays off the cold-start path of every API route that emits analytics
    // (apps/client/server/middlewares/baseApi.importGraph.repo.test.ts).
    const { deadLetterEvent } = await import('./emitDeadLetter');
    await deadLetterEvent(event);
  } catch {
    Logger.warn('[b4m-analytics] failed ingest event could not be dead-lettered; it is lost', {
      ...(outcome.status !== undefined && { status: outcome.status }),
      productId,
      eventId: event.eventId,
    });
    await emitMetric(INGEST_LOST_METRIC.namespace, INGEST_LOST_METRIC.name, 1, { Stage: Config.STAGE }).catch(() => {});
  }
}
