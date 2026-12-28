#!/usr/bin/env tsx

/**
 * Replay billing analytics events dropped in a window. Logic and the dedupe argument:
 * ./replayOverwatchBillingEvents.ts.
 *
 * Reads Stripe (events in the window, and the subscription behind a paid invoice) and Mongo (users,
 * Subscription rows, payment attempts, OverwatchSeenEvent); writes nothing to Mongo. Dry run by
 * default: prints what is missing and sends nothing. --execute sends only the missing events to the
 * Overwatch analytics queue, so a rerun is a no-op. Exits 1 when any send failed.
 *
 * Usage (inside an SST shell, so the Mongo URI, the Stripe key, the Overwatch keys and salt, and the
 * queue URL resolve; the AWS profile needs sqs:SendMessage on that queue for --execute):
 *   npx sst shell --stage <stage> -- pnpm --filter @bike4mind/scripts overwatch:replay-billing-events \
 *     --from <ISO 8601 start, ending Z or +hh:mm> --to <ISO 8601 end>
 *   ... the same with --execute
 *
 * Also set NEXT_PUBLIC_SEED_STAGE_NAME and the NEXT_PUBLIC_STRIPE_PRICE_* values the stage was deployed
 * with. The price decides a plan's name and whether its payments also go to the product it is sold for,
 * so without them those copies are missing or marked self-reported. The run prints the prices it uses.
 *
 * Options:
 *   --pad-minutes <n>      Also read Stripe events created up to n minutes before --from (default 15),
 *                          for a handler that emitted after Stripe created its event. Safe: dedupe
 *                          is by eventId, so a pre-window event that did arrive is never resent.
 *   --products <a,b>       Product ids the live emitter holds ingest keys for; fails if this shell
 *                          lacks a key for any of them.
 *   --expect-missing <n>   Optional cross-check: warn when the missing count differs from n.
 */

import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import { OverwatchSeenEvent, creditTransactionRepository, userRepository } from '@bike4mind/database';
import {
  creditBuyerForEvents,
  purchaseVisitId,
  subscriptionCheckoutVisitId,
  subscriptionEventUser,
} from '@bike4mind/server-utils/analytics/billingEventDetails';
import {
  HOST_PRODUCT_ID,
  ingestKeyFor,
  isAnalyticsConfigured,
} from '@bike4mind/server-utils/analytics/emitActiveEvent';
import { SUBSCRIPTION_PLANS } from '@bike4mind/server-utils/lib/userSubscriptions/constants';
import { subscriptionRepository } from '@bike4mind/server-utils/models/Subscription';
import { getSourceQueueUrl } from '@bike4mind/server-utils/utils/dlqRegistry';
import { sendBatchToQueue } from '@bike4mind/server-utils/utils/sqs';
import { Resource } from 'sst';
import Stripe from 'stripe';
import { Config } from '../utils/config';
import {
  DEFAULT_PAD_MINUTES,
  formatReplayReport,
  parseReplayWindow,
  productIngestKeyIds,
  replayOverwatchBillingEvents,
  type ReplayDeps,
} from './replayOverwatchBillingEvents';

const unixSeconds = (date: Date) => Math.floor(date.getTime() / 1000);

function nonNegativeInteger(flag: string, value: string): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed)) throw new Error(`${flag} must be a non-negative integer`);
  return parsed;
}

/** The secret as stored, read directly so an unlinked one fails here instead of degrading to "none". */
function rawProductIngestKeys(): string | undefined {
  try {
    return Resource.OVERWATCH_PRODUCT_INGEST_KEYS.value;
  } catch {
    return undefined;
  }
}

async function main() {
  // Strict: an unknown or malformed flag fails instead of running as something else.
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      execute: { type: 'boolean', default: false },
      'pad-minutes': { type: 'string', default: String(DEFAULT_PAD_MINUTES) },
      products: { type: 'string' },
      'expect-missing': { type: 'string' },
    },
    strict: true,
  });
  const window = parseReplayWindow(values.from, values.to);
  const padMinutes = nonNegativeInteger('--pad-minutes', values['pad-minutes']);
  const expectedMissing =
    values['expect-missing'] === undefined
      ? undefined
      : nonNegativeInteger('--expect-missing', values['expect-missing']);
  // Without the keys and salt every event would build as nothing and the run would report no loss.
  if (!isAnalyticsConfigured(HOST_PRODUCT_ID)) {
    throw new Error('Overwatch analytics is not configured in this shell (ingest URL, key or salt missing)');
  }
  const requiredProducts =
    values.products
      ?.split(',')
      .map(id => id.trim())
      .filter(Boolean) ?? [];
  const productIds = productIngestKeyIds(rawProductIngestKeys(), ingestKeyFor, requiredProducts);
  console.log(`Product ingest keys: ${productIds.length > 0 ? productIds.join(', ') : '(none)'}`);

  for (const plan of SUBSCRIPTION_PLANS.filter(plan => plan.overwatchProductId)) {
    console.log(
      `${plan.name} ${plan.interval} price, also reported to ${plan.overwatchProductId}: ${plan.priceId || '(unset)'}`
    );
  }

  // The db-core connectDB, not the @bike4mind/database one, which seeds catalog rows on connect;
  // autoIndex and autoCreate off so a checkout ahead of the stage builds no indexes.
  const { connectDB } = await import('@bike4mind/db-core');
  const mongoURI = (process.env.MONGODB_URI ?? Config.MONGODB_URI).replace('%STAGE%', Resource.App.stage);
  await connectDB(mongoURI, undefined, { autoIndex: false, autoCreate: false });
  const stripe = new Stripe(Config.STRIPE_SECRET_KEY);
  const runId = `overwatch-billing-replay-${crypto.randomUUID()}`;
  console.log(`Run id: ${runId}`);

  const deps: ReplayDeps = {
    stage: Resource.App.stage,
    listStripeEvents: (range, types) =>
      stripe.events.list({
        created: { gte: unixSeconds(range.from), lte: unixSeconds(range.to) },
        types: [...types],
        limit: 100,
      }),
    retrieveSubscription: subscriptionId => stripe.subscriptions.retrieve(subscriptionId),
    findUserById: userId => userRepository.findById(userId),
    creditBuyer: creditBuyerForEvents,
    findSubscriptionRow: stripeSubscriptionId =>
      subscriptionRepository.findByStripeSubscriptionId(stripeSubscriptionId),
    subscriptionUser: subscriptionEventUser,
    subscriptionCheckoutVisitId,
    creditPurchaseVisitId: purchaseVisitId,
    creditGranted: async paymentIntentId =>
      !!(await creditTransactionRepository.findByPaymentIntentId(paymentIntentId)),
    isSeen: async eventIds => {
      const rows = await OverwatchSeenEvent.find({ eventId: { $in: eventIds } }, { eventId: 1 }).lean();
      return new Set(rows.map(row => row.eventId));
    },
    // The message shape the ingest route enqueues: the bare event, one message each.
    send: async events => {
      const results = await sendBatchToQueue(getSourceQueueUrl('overwatchAnalyticsQueue'), events);
      return results.map(result => ({
        eventId: events[result.index].eventId,
        ok: result.success,
        ...(result.error && { error: result.error }),
      }));
    },
  };

  const report = await replayOverwatchBillingEvents({ window, execute: values.execute, runId, deps, padMinutes });
  for (const line of formatReplayReport(report, expectedMissing)) console.log(line);
  if (!values.execute) console.log('Dry run only. Re-run with --execute to send the missing events.');
  console.log(`Run id: ${runId}`);
  process.exit(report.sendFailures.length > 0 ? 1 : 0);
}

main().catch(error => {
  console.error('[replay-overwatch-billing-events] failed:', error);
  process.exit(1);
});
