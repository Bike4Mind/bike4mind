import type Stripe from 'stripe';
import { OverwatchAnalyticsEventSchema, type OverwatchAnalyticsEvent } from '@bike4mind/common';
import {
  buildBillingEvents,
  purchaseBillingEvent,
  type BillingEventInput,
  type PurchaseCreditUser,
} from '@bike4mind/server-utils/analytics/signupEvents';
import {
  creditPackPurchase,
  creditPaymentFailed,
  isReportableCreditPaymentFailure,
  subscriptionEnded,
  subscriptionInvoicePurchase,
  subscriptionPaymentFailed,
  subscriptionPurchaseUserId,
} from '@bike4mind/server-utils/analytics/billingEventTriggers';
import { readStripeSubscriptionMetadata } from '@bike4mind/server-utils/lib/subscriptions/schema';
import { TERMINAL_SUBSCRIPTION_STATUSES, type ISubscription } from '@bike4mind/server-utils/lib/subscriptions/types';

// Replays billing analytics events dropped in a window: rebuilds the Overwatch billing events the
// window's Stripe events produced, and sends the ones Overwatch never recorded straight to its
// analytics queue. The ingest route cannot take them: it refuses a timestamp older than 24h.
// Events are built through the builders the live trigger sites use (billingEventTriggers.ts,
// signupEvents.ts buildBillingEvents), so the eventId is the live one and the consumer's eventId
// dedupe makes a rerun, or an event that did arrive, a no-op. The timestamp is the Stripe event
// time; user-derived fields (copy set from acquisition, etc.) are read as of the replay.
// CLI: ./replay-overwatch-billing-events.ts.

const HOUR_MS = 60 * 60 * 1000;
/** How close ended_at may sit to a payment failure before the order is unknowable (ms). */
const ENDED_AT_UNCERTAIN_MS = 5 * 60 * 1000;
const MAX_WINDOW_MS = 24 * HOUR_MS;
/**
 * OverwatchSeenEvent rows expire after 7 days (its TTL index). Past that, an event that did arrive
 * would read as missing and be sent again, so a window must start well inside it.
 */
const SEEN_LEDGER_SAFE_AGE_MS = 6 * 24 * HOUR_MS;
const SEEN_LOOKUP_CHUNK = 500;
const MINUTE_MS = 60 * 1000;
export const DEFAULT_PAD_MINUTES = 15;
const NOT_CONFIGURED = 'not-configured';

export type ReplayWindow = { from: Date; to: Date };

/** The Stripe event types a lost billing event can come from. */
export const REPLAY_STRIPE_EVENT_TYPES = [
  'invoice.payment_succeeded',
  'payment_intent.succeeded',
  'invoice.payment_failed',
  'payment_intent.payment_failed',
  'customer.subscription.deleted',
  'customer.subscription.updated',
] as const;

export const REPLAY_TYPES = [
  'purchase (subscription)',
  'purchase (credits)',
  'payment_failed (subscription)',
  'payment_failed (credits)',
  'subscription_ended',
  'plan_changed / subscription_cancel_*',
] as const;
export type ReplayType = (typeof REPLAY_TYPES)[number];

const ACCOUNT_DELETED_NOTE =
  'account_deleted: not replayable. It is sent by the hard delete, not by Stripe, so no Stripe event ' +
  'records it, and the deleted account it describes is gone.';
const SUBSCRIPTION_CHANGE_REASON =
  "occurrence is keyed on the Subscription row's updatedAt before this update, which the update " +
  'overwrote; not reconstructable';

export type ReplayableEvent = OverwatchAnalyticsEvent;
/** A Subscription row as the repository returns it: schema timestamps included. */
export type SubscriptionRow = ISubscription & { createdAt?: Date | null };
export type SendResult = { eventId: string; ok: boolean; error?: string };

/** Everything the replay reads or writes, injected so the core never reaches Stripe, Mongo or SQS. */
export type ReplayDeps = {
  /** This deployment's stage, as the live handlers compare Stripe metadata against it. */
  stage: string;
  listStripeEvents(window: ReplayWindow, types: readonly string[]): AsyncIterable<Stripe.Event>;
  retrieveSubscription(subscriptionId: string): Promise<Pick<Stripe.Subscription, 'id' | 'metadata'>>;
  findUserById(userId: string): Promise<PurchaseCreditUser | null>;
  /** creditBuyerForEvents: the Stripe customer's user, else the metadata user. */
  creditBuyer(customerId: string | undefined, metadataUserId: string | undefined): Promise<PurchaseCreditUser | null>;
  findSubscriptionRow(stripeSubscriptionId: string): Promise<SubscriptionRow | null>;
  /** subscriptionEventUser: the owner of a user-owned row, else null. */
  subscriptionUser(row: ISubscription): Promise<PurchaseCreditUser | null>;
  subscriptionCheckoutVisitId(subscriptionId: string): Promise<string | undefined>;
  creditPurchaseVisitId(paymentIntentId: string): Promise<string | undefined>;
  /** Whether grantCreditPurchase's ledger row for this payment intent exists. */
  creditGranted(paymentIntentId: string): Promise<boolean>;
  /** The eventIds among these that Overwatch has recorded (OverwatchSeenEvent). */
  isSeen(eventIds: string[]): Promise<ReadonlySet<string>>;
  /** Enqueue events on the Overwatch analytics queue, one message per event. */
  send(events: ReplayableEvent[]): Promise<SendResult[]>;
};

export type ReplayRow = {
  rebuilt: number;
  alreadySeen: number;
  missing: number;
  skipped: number;
  uncertain: number;
  notEmitted: number;
};
export type MissingEvent = { type: ReplayType; eventId: string; event: string; timestamp: string; productId: string };
export type SkippedEvent = { type: ReplayType; stripeEventId: string; reason: string };

export type ReplayReport = {
  runId: string;
  window: ReplayWindow;
  execute: boolean;
  rows: Record<ReplayType, ReplayRow>;
  missing: MissingEvent[];
  skipped: SkippedEvent[];
  /** Events live may or may not have sent; never sent by the replay. */
  uncertain: SkippedEvent[];
  padMinutes: number;
  sent: number;
  sendFailures: Array<{ eventId: string; error: string }>;
  /** Missing events that fail the ingest schema; execute refuses to send while any exist. */
  invalid: string[];
};

/** Parse and bound the window. Throws on a missing, non-ISO, reversed or over-24h window. */
export function parseReplayWindow(from: string | undefined, to: string | undefined): ReplayWindow {
  if (!from) throw new Error('--from is required (ISO 8601 UTC, e.g. 2030-01-01T06:00:00Z)');
  if (!to) throw new Error('--to is required (ISO 8601 UTC, e.g. 2030-01-01T12:00:00Z)');
  const parse = (name: string, value: string) => {
    const date = new Date(value);
    if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || Number.isNaN(date.getTime())) {
      throw new Error(`${name} must be an ISO 8601 UTC time, got '${value}'`);
    }
    // Without a zone, Date reads local time and the window shifts by the shell's offset.
    if (!/(Z|[+-]\d{2}:\d{2})$/.test(value)) {
      throw new Error(`${name} must end in Z or an explicit +hh:mm offset, got '${value}'`);
    }
    return date;
  };
  const window = { from: parse('--from', from), to: parse('--to', to) };
  if (window.to.getTime() <= window.from.getTime()) throw new Error('--to must be after --from');
  if (window.to.getTime() - window.from.getTime() > MAX_WINDOW_MS) {
    throw new Error('Refusing a window longer than 24h; replay it in parts');
  }
  return window;
}

type Outcome =
  | { kind: 'built'; input: BillingEventInput | undefined }
  | { kind: 'notEmitted' }
  | { kind: 'skipped'; reason: string }
  | { kind: 'uncertain'; reason: string };

const built = (input: BillingEventInput | undefined): Outcome => ({ kind: 'built', input });
const NOT_EMITTED: Outcome = { kind: 'notEmitted' };

type PreBasilInvoice = Stripe.Invoice & { subscription?: string | { id: string } | null };

function invoiceSubscriptionId(invoice: PreBasilInvoice): string | undefined {
  // Same read as the webhook: Basil moved the reference from invoice.subscription to
  // parent.subscription_details, and an event keeps the API version it was created under.
  const ref = invoice.parent?.subscription_details?.subscription ?? invoice.subscription;
  return typeof ref === 'string' ? ref : ref?.id;
}

type InvoicePurchaseSource = Parameters<typeof subscriptionInvoicePurchase>[0]['invoice'];

const customerIdOf = (intent: Stripe.PaymentIntent) =>
  typeof intent.customer === 'string' ? intent.customer : intent.customer?.id;

/**
 * Whether the live handler would have found the row open: markPastDue skips a terminal row.
 * `endedAt` is the termination time. `canceledAt` is when the cancel was requested, which for a
 * period-end cancel precedes the end, so it proves the row open only when it is after `at`.
 * undefined: cannot be told.
 */
function rowOpenAt(row: SubscriptionRow, at: Date): boolean | undefined {
  if (!TERMINAL_SUBSCRIPTION_STATUSES.has(row.status)) return true;
  if (row.endedAt) {
    const endedMs = new Date(row.endedAt).getTime();
    // The final dunning failure and the cancellation land moments apart; webhook delivery order,
    // not ended_at, decided whether live saw the row open.
    if (Math.abs(endedMs - at.getTime()) <= ENDED_AT_UNCERTAIN_MS) return undefined;
    return endedMs > at.getTime();
  }
  if (row.canceledAt && new Date(row.canceledAt).getTime() > at.getTime()) return true;
  return undefined;
}

/** The row did not exist yet: invoice.payment_succeeded creates it, so a failed first invoice found none. */
function rowCreatedAfter(row: SubscriptionRow, at: Date): boolean {
  return !row.createdAt || new Date(row.createdAt).getTime() > at.getTime();
}

/**
 * What the live code emitted for one Stripe event, mirroring each handler's own guards:
 * stripe/webhook.ts (apps/client) and invoicePaymentSucceeded.ts (apps/workers).
 */
async function rebuild(
  event: Stripe.Event,
  at: Date,
  deps: ReplayDeps
): Promise<{ type: ReplayType; outcome: Outcome } | undefined> {
  switch (event.type) {
    case 'invoice.payment_succeeded': {
      const type = 'purchase (subscription)';
      const invoice = event.data.object;
      const subscriptionId = invoiceSubscriptionId(invoice);
      if (!subscriptionId) return { type, outcome: NOT_EMITTED };
      const subscription = await deps.retrieveSubscription(subscriptionId);
      const { metadata } = readStripeSubscriptionMetadata(subscription);
      if (metadata.stage && metadata.stage !== deps.stage) return { type, outcome: NOT_EMITTED };
      const userId = subscriptionPurchaseUserId(metadata, subscription);
      if (!userId) return { type, outcome: NOT_EMITTED };
      if (!(await deps.findSubscriptionRow(subscriptionId))) {
        return {
          type,
          outcome: { kind: 'uncertain', reason: 'no subscription row; the live handler emits only after writing it' },
        };
      }
      const payer = await deps.findUserById(userId);
      const visitId =
        invoice.billing_reason === 'subscription_create'
          ? await deps.subscriptionCheckoutVisitId(subscription.id)
          : undefined;
      // This package resolves its own copy of the stripe types (a different @types/node peer), whose
      // invoice line list does not unify with server-utils' copy; the runtime object is the same.
      const purchaseInvoice = invoice as unknown as InvoicePurchaseSource;
      return {
        type,
        outcome: built(purchaseBillingEvent(subscriptionInvoicePurchase({ invoice: purchaseInvoice, payer, visitId }))),
      };
    }
    case 'payment_intent.succeeded': {
      const type = 'purchase (credits)';
      const intent = event.data.object;
      if (intent.object !== 'payment_intent') return undefined;
      if (!intent.metadata?.credits || Number(intent.metadata.credits) < 1) return { type, outcome: NOT_EMITTED };
      if (intent.metadata?.environment !== deps.stage) return { type, outcome: NOT_EMITTED };
      const buyer = await deps.creditBuyer(customerIdOf(intent), intent.metadata?.userId);
      if (!buyer) return { type, outcome: NOT_EMITTED };
      if (!(await deps.creditGranted(intent.id))) {
        return {
          type,
          outcome: {
            kind: 'uncertain',
            reason: 'no credit grant recorded for this payment intent; the live handler emits only after the grant',
          },
        };
      }
      const visitId = await deps.creditPurchaseVisitId(intent.id);
      return { type, outcome: built(purchaseBillingEvent(creditPackPurchase({ intent, buyer, visitId }))) };
    }
    case 'invoice.payment_failed': {
      const type = 'payment_failed (subscription)';
      const invoice = event.data.object;
      const subscriptionId = invoiceSubscriptionId(invoice);
      if (!subscriptionId) return { type, outcome: NOT_EMITTED };
      const row = await deps.findSubscriptionRow(subscriptionId);
      if (!row || rowCreatedAfter(row, at)) return { type, outcome: NOT_EMITTED };
      const open = rowOpenAt(row, at);
      if (open === false) return { type, outcome: NOT_EMITTED };
      if (open === undefined) {
        const reason = 'subscription row is closed with no end time, and no cancel request after this failure';
        return { type, outcome: { kind: 'uncertain', reason } };
      }
      return { type, outcome: built(subscriptionPaymentFailed({ invoice, user: await deps.subscriptionUser(row) })) };
    }
    case 'payment_intent.payment_failed': {
      const type = 'payment_failed (credits)';
      const intent = event.data.object;
      if (!isReportableCreditPaymentFailure(intent, deps.stage)) return { type, outcome: NOT_EMITTED };
      const buyer = await deps.creditBuyer(customerIdOf(intent), intent.metadata?.userId);
      return { type, outcome: built(creditPaymentFailed({ stripeEventId: event.id, intent, buyer })) };
    }
    case 'customer.subscription.deleted': {
      const type = 'subscription_ended';
      const subscription = event.data.object;
      const row = await deps.findSubscriptionRow(subscription.id);
      if (!row) return { type, outcome: NOT_EMITTED };
      const user = await deps.subscriptionUser(row);
      return { type, outcome: built(subscriptionEnded({ subscription, row, user, deliveredAt: at })) };
    }
    case 'customer.subscription.updated': {
      const type = 'plan_changed / subscription_cancel_*';
      const changed = Object.keys(event.data.previous_attributes ?? {});
      const mayHaveEmitted = changed.some(key => ['items', 'cancel_at_period_end', 'cancel_at'].includes(key));
      return { type, outcome: mayHaveEmitted ? { kind: 'skipped', reason: SUBSCRIPTION_CHANGE_REASON } : NOT_EMITTED };
    }
    default:
      return undefined;
  }
}

async function seenAmong(eventIds: string[], deps: ReplayDeps): Promise<Set<string>> {
  const seen = new Set<string>();
  for (let i = 0; i < eventIds.length; i += SEEN_LOOKUP_CHUNK) {
    for (const id of await deps.isSeen(eventIds.slice(i, i + SEEN_LOOKUP_CHUNK))) seen.add(id);
  }
  return seen;
}

/**
 * Rebuild every billing event the window's Stripe events produced, find the ones Overwatch never
 * recorded, and with `execute` send those. Stripe events from `padMinutes` before the window are
 * included too, since a handler can emit some time after Stripe created the event; that is safe
 * because only events missing from the seen ledger are sent. Throws before sending anything if one
 * fails the ingest schema, and refuses a window whose dedupe records may already have expired.
 */
export async function replayOverwatchBillingEvents(opts: {
  window: ReplayWindow;
  execute: boolean;
  runId: string;
  deps: ReplayDeps;
  now?: Date;
  padMinutes?: number;
}): Promise<ReplayReport> {
  const { window, deps } = opts;
  const now = opts.now ?? new Date();
  const padMinutes = opts.padMinutes ?? DEFAULT_PAD_MINUTES;
  if (!Number.isInteger(padMinutes) || padMinutes < 0) throw new Error('padMinutes must be a non-negative integer');
  const listWindow = { from: new Date(window.from.getTime() - padMinutes * MINUTE_MS), to: window.to };
  if (now.getTime() - listWindow.from.getTime() > SEEN_LEDGER_SAFE_AGE_MS) {
    throw new Error('Refusing a window over 6 days old: OverwatchSeenEvent keeps eventIds for 7 days only');
  }

  const rows = Object.fromEntries(
    REPLAY_TYPES.map(type => [
      type,
      { rebuilt: 0, alreadySeen: 0, missing: 0, skipped: 0, uncertain: 0, notEmitted: 0 },
    ])
  ) as Record<ReplayType, ReplayRow>;
  const skipped: SkippedEvent[] = [];
  const uncertain: SkippedEvent[] = [];
  const rebuilt = new Map<string, { type: ReplayType; event: ReplayableEvent }>();

  for await (const stripeEvent of deps.listStripeEvents(listWindow, REPLAY_STRIPE_EVENT_TYPES)) {
    const at = new Date(stripeEvent.created * 1000);
    if (at < listWindow.from || at > listWindow.to) continue;
    const result = await rebuild(stripeEvent, at, deps);
    if (!result) continue;
    const { type, outcome } = result;
    if (outcome.kind === 'skipped') {
      rows[type].skipped += 1;
      skipped.push({ type, stripeEventId: stripeEvent.id, reason: outcome.reason });
      continue;
    }
    if (outcome.kind === 'uncertain') {
      rows[type].uncertain += 1;
      uncertain.push({ type, stripeEventId: stripeEvent.id, reason: outcome.reason });
      continue;
    }
    const events = outcome.kind === 'built' && outcome.input ? buildBillingEvents(outcome.input, at) : [];
    if (events.length === 0) {
      rows[type].notEmitted += 1;
      continue;
    }
    for (const event of events) {
      if (rebuilt.has(event.eventId)) continue;
      rebuilt.set(event.eventId, { type, event });
      rows[type].rebuilt += 1;
    }
  }

  const seen = await seenAmong([...rebuilt.keys()], deps);
  const toSend: ReplayableEvent[] = [];
  const missing: MissingEvent[] = [];
  for (const { type, event } of rebuilt.values()) {
    if (seen.has(event.eventId)) {
      rows[type].alreadySeen += 1;
      continue;
    }
    rows[type].missing += 1;
    toSend.push(event);
    missing.push({
      type,
      eventId: event.eventId,
      event: event.event,
      timestamp: event.timestamp,
      productId: event.productId,
    });
  }

  const report: ReplayReport = {
    runId: opts.runId,
    window,
    execute: opts.execute,
    rows,
    missing,
    skipped,
    uncertain,
    padMinutes,
    sent: 0,
    sendFailures: [],
    invalid: toSend.filter(event => !OverwatchAnalyticsEventSchema.safeParse(event).success).map(e => e.eventId),
  };
  if (!opts.execute || toSend.length === 0) return report;

  if (report.invalid.length > 0) {
    throw new Error(
      `Refusing to send: ${report.invalid.length} event(s) fail the ingest schema: ${report.invalid.join(', ')}`
    );
  }
  const results = await deps.send(toSend);
  report.sent = results.filter(r => r.ok).length;
  report.sendFailures = results
    .filter(r => !r.ok)
    .map(r => ({ eventId: r.eventId, error: r.error ?? 'unknown error' }));
  return report;
}

/**
 * The report as printable lines: counts, then each missing event by id. Never an amount, email or
 * Stripe customer id. `expectedMissing`, when given, only warns: it is a cross-check, not a gate.
 */
export function formatReplayReport(report: ReplayReport, expectedMissing?: number): string[] {
  const lines = [
    `Run ${report.runId}: ${report.execute ? 'EXECUTE' : 'DRY RUN'} for ${report.window.from.toISOString()} .. ${report.window.to.toISOString()} (Stripe events from ${report.padMinutes} min earlier included)`,
    '',
    'type | rebuilt | already seen | missing | skipped | uncertain | not emitted live',
  ];
  for (const type of REPLAY_TYPES) {
    const row = report.rows[type];
    lines.push(
      `${type} | ${row.rebuilt} | ${row.alreadySeen} | ${row.missing} | ${row.skipped} | ${row.uncertain} | ${row.notEmitted}`
    );
  }
  lines.push(ACCOUNT_DELETED_NOTE, '');

  lines.push(`Missing (${report.missing.length}):`);
  for (const m of report.missing) lines.push(`  ${m.eventId} ${m.event} ${m.timestamp} ${m.productId}`);
  if (report.skipped.length > 0) {
    lines.push(`Skipped (${report.skipped.length}):`);
    for (const s of report.skipped) lines.push(`  ${s.stripeEventId} ${s.type}: ${s.reason}`);
  }
  if (report.uncertain.length > 0) {
    lines.push(`Uncertain (${report.uncertain.length}), not sent; check each by hand:`);
    for (const u of report.uncertain) lines.push(`  ${u.stripeEventId} ${u.type}: ${u.reason}`);
  }
  if (report.invalid.length > 0) {
    lines.push(`${report.invalid.length} missing event(s) fail the ingest schema; --execute will refuse:`);
    for (const eventId of report.invalid) lines.push(`  ${eventId}`);
  }
  if (expectedMissing !== undefined && report.missing.length !== expectedMissing) {
    lines.push(
      `WARNING: ${report.missing.length} missing billing events, expected ${expectedMissing}. Check before sending.`
    );
  }
  if (report.execute) {
    lines.push(`Sent ${report.sent} of ${report.missing.length}.`);
    for (const f of report.sendFailures) lines.push(`  FAILED ${f.eventId}: ${f.error}`);
  }
  return lines;
}

/**
 * The product ids OVERWATCH_PRODUCT_INGEST_KEYS (the same secret the live emitter reads) holds keys
 * for, checked usable in this shell. The emitter reads a missing, malformed or unusable entry as "no
 * product" and builds nothing for it, so the replay would report no loss there; fail instead.
 * `required` are products the operator expects, each of which must be present.
 */
export function productIngestKeyIds(
  raw: string | undefined,
  ingestKeyFor: (productId: string) => string | undefined,
  required: readonly string[] = []
): string[] {
  if (raw === undefined) throw new Error('OVERWATCH_PRODUCT_INGEST_KEYS is not readable in this shell');
  const productIds = raw === NOT_CONFIGURED ? [] : parseKeyedProductIds(raw);
  const unusable = productIds.filter(productId => !ingestKeyFor(productId));
  if (unusable.length > 0) {
    throw new Error(`OVERWATCH_PRODUCT_INGEST_KEYS has entries the emitter would drop: ${unusable.join(', ')}`);
  }
  const absent = required.filter(productId => !productIds.includes(productId));
  if (absent.length > 0) throw new Error(`No product ingest key in this shell for: ${absent.join(', ')}`);
  return productIds;
}

function parseKeyedProductIds(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('OVERWATCH_PRODUCT_INGEST_KEYS is not a JSON object');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('OVERWATCH_PRODUCT_INGEST_KEYS is not a JSON object');
  }
  return Object.keys(parsed);
}
