/**
 * Payment Review Sync
 *
 * Keeps the PaymentReview records (the admin Payment reviews page, badge and "Needs attention" strip)
 * in step with Stripe, and reminds LiveOps once about each review left open for over a day. Mongo
 * otherwise only follows Stripe when a review webhook arrives.
 *
 * Every Stripe read happens before the first write, so a failed read throws with nothing changed. A
 * listing cut off at the page cap adds what it saw and closes nothing. A stored open review missing
 * from the listing is retrieved and closed only when Stripe itself says it is closed.
 *
 * Read-only against Stripe (reviews.list, reviews.retrieve and charges.retrieve only).
 *
 * Schedule: hourly
 */

import { Context } from 'aws-lambda';
import { randomUUID } from 'crypto';
import type Stripe from 'stripe';
import { Logger } from '@bike4mind/observability';
import {
  ADMIN_PAYMENT_REVIEWS_TAB_SLUG,
  PAYMENT_REVIEW_OVERDUE_MS,
  escapeSlackText,
  toAbsoluteUrl,
} from '@bike4mind/common';
import { connectDB, paymentReviewRepository, type PaymentReviewFacts } from '@bike4mind/database';
import { resolvePaymentReviewFacts } from '@bike4mind/server-utils/billing/paymentReviews';
import { isStripeConfigured, stripe } from '@bike4mind/server-utils/integrations/stripe/stripe';
import { postMessageToSlackWithOutcome } from '@bike4mind/server-utils/integrations/slack/slack';
import { Config } from '@bike4mind/server-utils/utils/config';
import { Resource } from 'sst';

const PAGE_SIZE = 100;
const MAX_PAGES = 20;

export type PaymentReviewSyncResult = {
  skipped: boolean;
  added: number;
  closed: number;
  reminded: number;
  /** True when Stripe has more open reviews than one run reads. */
  truncated: boolean;
};

async function listOpenReviews(): Promise<{ reviews: Stripe.Review[]; truncated: boolean }> {
  const reviews: Stripe.Review[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const batch = await stripe.reviews.list({
      limit: PAGE_SIZE,
      expand: ['data.charge'],
      ...(startingAfter && { starting_after: startingAfter }),
    });
    reviews.push(...batch.data);
    if (!batch.has_more) return { reviews, truncated: false };
    startingAfter = batch.data.at(-1)?.id;
    if (!startingAfter) break;
  }
  return { reviews, truncated: true };
}

async function resolveMissing(openReviews: Stripe.Review[]): Promise<PaymentReviewFacts[]> {
  const stored = await paymentReviewRepository.findStoredStripeIds(openReviews.map(review => review.id));
  const missing: PaymentReviewFacts[] = [];
  for (const review of openReviews) {
    if (stored.has(review.id)) continue;
    const facts = await resolvePaymentReviewFacts(review);
    if (facts) missing.push(facts);
  }
  return missing;
}

const isStripeResourceMissing = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'resource_missing';

/**
 * The stored open reviews Stripe reports closed. The list only says a review left it, not why. One
 * Stripe does not know stays open and is logged, so it cannot stop every later run.
 */
async function findClosed(openReviews: Stripe.Review[], logger: Logger): Promise<Stripe.Review[]> {
  const stillOpen = new Set(openReviews.map(review => review.id));
  const closed: Stripe.Review[] = [];
  for (const id of await paymentReviewRepository.listOpenStripeIds()) {
    if (stillOpen.has(id)) continue;
    try {
      const review = await stripe.reviews.retrieve(id);
      if (!review.open) closed.push(review);
    } catch (error) {
      if (!isStripeResourceMissing(error)) throw error;
      logger.error('[PaymentReviewSync] Stripe has no such review; leaving it open', { stripeReviewId: id });
    }
  }
  return closed;
}

export function formatReminder(count: number, appUrl: string | null = process.env.APP_URL?.trim() || null): string {
  const text =
    count === 1
      ? '1 Stripe payment review has been open for more than a day'
      : `${count} Stripe payment reviews have been open for more than a day`;
  if (!appUrl) return `${text}. Approve or refund in Stripe.`;
  const url = toAbsoluteUrl(appUrl, `/admin?tab=${ADMIN_PAYMENT_REVIEWS_TAB_SLUG}`);
  return `${text}: <${escapeSlackText(url)}|Open Payment reviews>`;
}

/**
 * Claims before posting, so no crash, retry or overlapping run can remind about a review twice. The
 * claim is undone only when Slack is not configured; any failed post counts as possibly sent.
 */
async function remindOverdue(now: Date, logger: Logger): Promise<number> {
  const claimed = await paymentReviewRepository.claimReminders({
    openedBefore: new Date(now.getTime() - PAYMENT_REVIEW_OVERDUE_MS),
    remindedAt: now,
  });
  if (claimed === 0) return 0;
  const outcome = await postMessageToSlackWithOutcome(formatReminder(claimed));
  if (outcome === 'sent') return claimed;
  if (outcome === 'unconfigured') await paymentReviewRepository.releaseReminders(now);
  else logger.error('[PaymentReviewSync] Reminder may not have reached Slack; not repeating it', { claimed });
  return 0;
}

export async function runPaymentReviewSync(
  logger: Logger = new Logger(),
  now: Date = new Date()
): Promise<PaymentReviewSyncResult> {
  if (!isStripeConfigured()) {
    logger.log('[PaymentReviewSync] Stripe not configured, skipping');
    return { skipped: true, added: 0, closed: 0, reminded: 0, truncated: false };
  }

  const { reviews, truncated } = await listOpenReviews();
  const missing = await resolveMissing(reviews);
  const closedAtStripe = truncated ? [] : await findClosed(reviews, logger);
  if (truncated) logger.warn('[PaymentReviewSync] Open review list hit the page cap; closing nothing this run');

  let added = 0;
  for (const facts of missing) if (await paymentReviewRepository.recordOpened(facts)) added++;
  let closed = 0;
  for (const review of closedAtStripe) {
    // Stripe gives no close time, so this is when the close was noticed.
    const close = { closedAt: now, closedReason: review.closed_reason };
    if (await paymentReviewRepository.closeStored(review.id, close)) closed++;
  }
  const reminded = await remindOverdue(now, logger);

  logger.log(
    `[PaymentReviewSync] ${reviews.length} open at Stripe: ${added} added, ${closed} closed, ${reminded} reminded`
  );
  return { skipped: false, added, closed, reminded, truncated };
}

const contextToLogs = (context: Context) => ({
  requestId: context.awsRequestId ?? randomUUID(),
  functionName: context.functionName,
  functionVersion: context.functionVersion,
  stage: Resource.App.stage,
});

export async function handler(_event: unknown, context: Context) {
  const logger = new Logger().withMetadata(contextToLogs(context));
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage), logger);
  const result = await runPaymentReviewSync(logger);
  return { statusCode: 200, body: JSON.stringify(result) };
}
