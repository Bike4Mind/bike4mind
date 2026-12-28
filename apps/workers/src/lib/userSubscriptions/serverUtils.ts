import {
  creditLotRepository,
  creditTransactionRepository,
  organizationRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';

import {
  SubscriptionMetadata,
  SubscriptionOwnerType,
  SubscriptionSource,
} from '@bike4mind/server-utils/lib/subscriptions/types';
import { stripeMirrorFields } from '@bike4mind/server-utils/lib/subscriptions/stripeMirror';
import { acquisitionFromStripeMetadata } from '@bike4mind/server-utils/analytics/acquisition';

import { Logger } from '@bike4mind/observability';
import Stripe from 'stripe';
import { subscriptionRepository } from '@bike4mind/server-utils/models/Subscription';
import { resolveSubscriptionSource } from '@bike4mind/server-utils/services/organizationService';
import { sendToClient } from '@bike4mind/server-utils/websocket/utils';
import { emitMetric } from '@bike4mind/server-utils/utils/cloudwatch';
import { findSubscriptionPlan } from '@bike4mind/server-utils/lib/userSubscriptions/constants';
import { resolveSubscriptionCycleCredits } from '@bike4mind/server-utils/lib/userSubscriptions/cycleCredits';
import { organizationService, creditService } from '@bike4mind/services';
import { getTeamPlanSettings } from '@bike4mind/server-utils/services/teamPlanSettings';
import { CreditHolderType, IOrganizationDocument, dayjs } from '@bike4mind/common';
import { Resource } from 'sst';
import type { BillingMismatchFinding } from '@bike4mind/database';
import { applyPlanStorageLimit } from './applyPlanStorageLimit';
import { subscriptionInvoiceBalanceCap } from './invoiceBalanceCap';
import {
  duplicateLiveFinding,
  findLiveStripeDuplicate,
  isSamePlanFamily,
  reportDuplicateLiveSubscription,
  reportRenewalWithoutRow,
} from './billingBackstop';

/** What a paid invoice could not match to exactly one row, reported once the transaction has committed. */
type InvoiceBackstop = {
  duplicate: BillingMismatchFinding | null;
  /** Entitlement skips raised inside the transaction, emitted once it commits so a retry cannot double-count. */
  skipped: { reason: string; message: string }[];
  /** Organization path: a renewal got past its idempotency check, so the row lookup after the commit applies. */
  renewalProcessed: boolean;
  /** User path: a renewal granted with no row for its subscription. */
  renewalWithoutRow: boolean;
};

const emptyBackstop = (): InvoiceBackstop => ({
  duplicate: null,
  skipped: [],
  renewalProcessed: false,
  renewalWithoutRow: false,
});

/** A paid invoice that grants nothing must never be a silent no-op. */
const reportEntitlementSkipped = async (logger: Logger, reason: string, message: string) => {
  logger.error(message);
  await emitMetric('Lumina5/Entitlements', 'EntitlementSkipped', 1, { reason });
};

/**
 * The user's other live Stripe row in the same plan family. Only for when Stripe cannot be read: a row carries no
 * subscription creation time, so it cannot tell the older of a pair from the newer.
 */
const findLiveDuplicateRow = async (userId: string, subscriptionId: string, priceId: string) => {
  const liveRows = await subscriptionRepository.findNonTerminalSubscriptionsByOwner(SubscriptionOwnerType.User, userId);
  const duplicated = liveRows.find(
    row =>
      resolveSubscriptionSource(row) === SubscriptionSource.Stripe &&
      row.subscriptionId &&
      row.subscriptionId !== subscriptionId &&
      isSamePlanFamily(row.priceId, priceId)
  );
  return duplicated?.subscriptionId ?? null;
};

/**
 * Add credits to an organization and record a credit transaction.
 */
const addOrganizationCredits = async ({
  organization,
  creditsToAdd,
  userId,
  paymentIntentId,
  invoice,
  metadata,
}: {
  organization: Awaited<ReturnType<typeof organizationRepository.findById>>;
  creditsToAdd: number;
  userId: string;
  paymentIntentId: string;
  invoice: Stripe.Invoice;
  metadata: {
    type: 'subscription_initial_seats' | 'subscription_seat_increase' | 'subscription_renewal';
    [key: string]: any;
  };
}) => {
  if (!organization || creditsToAdd <= 0) return;

  // Use atomic increment operation instead of direct update
  try {
    await creditService.addCredits(
      {
        ownerId: organization.id,
        ownerType: CreditHolderType.Organization,
        credits: creditsToAdd,
        type: 'subscription',
        metadata,
        stripePaymentIntentId: paymentIntentId || invoice.id || undefined,
      },
      {
        db: {
          creditTransactions: creditTransactionRepository,
          creditLots: creditLotRepository,
        },
        creditHolderMethods: organizationRepository,
        // Paid seats and renewals are exempt; a comped ($0) invoice is not.
        balanceCap: subscriptionInvoiceBalanceCap(invoice),
      }
    );
  } catch (err: unknown) {
    // E11000: concurrent webhook retry already committed this transaction - treat as success
    if (typeof err === 'object' && err !== null && 'code' in err && (err as { code: unknown }).code === 11000) {
      return creditsToAdd;
    }
    throw err;
  }

  return creditsToAdd;
};

/**
 * Seat counts before and after a mid-period quantity change, read from the proration invoice.
 *
 * A seat raise billed with `always_invoice` (organizations/subscriptions/update-seats.ts) carries
 * an "unused time" credit line (negative amount, old quantity) and a "remaining time" charge line
 * (positive amount, new quantity). Stripe does not promise their order, so picking `lines[0]` could
 * read the new quantity as the old one and grant nothing. The live subscription quantity is only a
 * fallback: it is fetched when the event is processed and may already reflect a later change.
 */
export const resolveSeatChangeFromInvoice = (
  invoice: Stripe.Invoice,
  subscriptionQuantity: number
): { previousQuantity: number; currentQuantity: number } => {
  const lines = invoice.lines?.data ?? [];
  const creditLine = lines.find(line => line.amount < 0 && line.quantity != null);
  const chargeLine = lines.find(line => line.amount > 0 && line.quantity != null);

  if (creditLine && chargeLine) {
    return { previousQuantity: creditLine.quantity ?? 0, currentQuantity: chargeLine.quantity ?? 0 };
  }

  return {
    previousQuantity: creditLine?.quantity ?? lines[0]?.quantity ?? 0,
    currentQuantity: subscriptionQuantity,
  };
};

/**
 * Handle organization subscription invoice payment
 * This includes:
 * - Initial subscription creation
 * - Organization creation for new organizations
 * - Subscription renewals
 * - Seat quantity updates (with proration)
 */
export const handleOrganizationSubscriptionInvoice = async (
  invoice: Stripe.Invoice,
  subscription: Stripe.Subscription,
  metadata: SubscriptionMetadata,
  logger: Logger
) => {
  if (metadata.ownerType !== SubscriptionOwnerType.Organization) {
    logger.debug(`Ignoring non-organization subscription: ${subscription.id}`);
    return;
  }

  if (!invoice.customer) {
    await reportEntitlementSkipped(logger, 'invoice_without_customer', `Invoice without customer: ${invoice.id}`);
    return;
  }

  const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer.id;

  const [item] = subscription.items.data;
  const subscriptionQuantity = item.quantity ?? 1;
  const periodStart = item.current_period_start;
  const periodEnd = item.current_period_end;

  // In v22+, invoice.payment_intent was removed; extract from invoice.payments
  const paymentIntentId =
    (invoice.payments?.data[0]?.payment?.type === 'payment_intent'
      ? typeof invoice.payments.data[0].payment.payment_intent === 'string'
        ? invoice.payments.data[0].payment.payment_intent
        : invoice.payments.data[0].payment.payment_intent?.id
      : undefined) ?? '';

  // Use invoice.id as fallback when paymentIntentId is empty (e.g. non-card payment methods).
  // An empty paymentIntentId bypasses BOTH the application pre-check and the DB sparse unique
  // index, allowing unlimited credit duplication on Stripe retries (up to ~15 over 3 days).
  const idempotencyKey = paymentIntentId || invoice.id;
  // Read before the transaction: a Stripe call has no place inside one.
  const stripeCheck =
    invoice.billing_reason === 'subscription_create' &&
    !(await subscriptionRepository.findByStripeSubscriptionId(subscription.id))
      ? await findLiveStripeDuplicate(subscription, customerId, logger)
      : null;
  const stripeDuplicateOf = stripeCheck?.kind === 'checked' ? stripeCheck.duplicateOf : null;

  let organization: IOrganizationDocument | null = null;
  const promises: Promise<void>[] = [];
  let backstop = emptyBackstop();

  await withTransaction(async () => {
    // A retried transaction starts over, so it must not inherit the aborted attempt's findings.
    backstop = emptyBackstop();
    // Handle different billing scenarios
    switch (invoice.billing_reason) {
      case 'subscription_create': {
        let liveSubs: Awaited<ReturnType<typeof subscriptionRepository.findNonTerminalSubscriptionsByOwner>> = [];

        // For new subscriptions, handle organization creation or use existing one
        if (metadata.organizationId) {
          organization = await organizationRepository.findById(metadata.organizationId);
          if (!organization) {
            backstop.skipped.push({
              reason: 'organization_not_found',
              message: `Unknown organization ${metadata.organizationId} on paid invoice ${invoice.id}: subscription ${subscription.id} and credits NOT applied`,
            });
            return;
          }

          liveSubs = await subscriptionRepository.findNonTerminalSubscriptionsByOwner(
            SubscriptionOwnerType.Organization,
            organization.id
          );

          // Sync seats to the billed quantity (the new-org branch sets this at
          // creation). Written directly, not via setSeats, so a paid quantity can
          // never be rejected, and placed above the idempotency break so a webhook
          // resend re-heals seats. Skipped when a DIFFERENT live (non-terminal) Stripe
          // sub exists: that sub is about to be refused below, so adopting its quantity
          // would desync seats from what is actually billed.
          const strayStripeSub = liveSubs.find(
            s =>
              resolveSubscriptionSource(s) === SubscriptionSource.Stripe &&
              s.subscriptionId &&
              s.subscriptionId !== subscription.id
          );
          if (!strayStripeSub && organization.seats !== subscriptionQuantity) {
            organization.seats = subscriptionQuantity;
            await organizationRepository.update({ id: organization.id, seats: subscriptionQuantity });
            logger.info(
              `Synced org ${organization.id} seats to ${subscriptionQuantity} from subscription ${subscription.id}`
            );
          }
        } else if (metadata.newOrganizationName) {
          // Event redelivery re-runs this branch. Checkout mints a fresh Stripe customer for a
          // new team (organizations/subscriptions/subscribe.ts), so an org already carrying it
          // means a prior delivery created it: reuse it instead of creating a duplicate org.
          const existingOrganization = await organizationRepository.findByStripeCustomerId(customerId);
          if (existingOrganization) {
            organization = existingOrganization;
            logger.info(
              `Organization for customer ${customerId} already exists (${existingOrganization.id}); not creating another`
            );
          } else {
            // Only a new team needs the purchaser: metadata.userId is the owner at checkout time and can
            // name a user who no longer owns (or exists after) an ownership transfer.
            const user = await userRepository.findById(metadata.userId);
            if (!user) {
              backstop.skipped.push({
                reason: 'purchaser_not_found',
                message: `No purchaser ${metadata.userId} for a new team on paid invoice ${invoice.id}: subscription ${subscription.id} and credits NOT applied`,
              });
              return;
            }
            organization = await organizationService.create(
              user,
              {
                name: metadata.newOrganizationName,
                seats: subscriptionQuantity,
                personal: false,
                stripeCustomerId: customerId,
              },
              {
                db: {
                  organizations: organizationRepository,
                  users: userRepository,
                },
                logger,
              }
            );

            if (!organization) {
              logger.error(`Failed to create organization: ${metadata.newOrganizationName}`);
              return;
            }

            logger.info(`Organization created: ${organization.name} (${organization.id})`);
          }
        } else {
          backstop.skipped.push({
            reason: 'missing_organization_details',
            message: `Paid invoice ${invoice.id} for subscription ${subscription.id} names no organization: subscription and credits NOT applied`,
          });
          return;
        }

        // Do not create a new subscription record if it already exists
        const existingSubscription = await subscriptionRepository.findByStripeSubscriptionId(subscription.id);
        if (existingSubscription) {
          logger.debug(`Subscription with stripe ID ${subscription.id} already exists`);
          break;
        }

        // TS narrowing is lost across the await above; all branches that reach here
        // have assigned `organization` to a non-null value (other branches returned).
        if (!organization) return;
        // Capture to a const so narrowing persists across the awaits below.
        const org = organization;

        // Conversion flip: if an admin_grant sub already exists for this org,
        // upgrade it to Stripe in place rather than inserting a duplicate row.
        // Keeps a single Subscription row across the grant->paid lifecycle.
        // The existing-org branch already loaded liveSubs above; a freshly
        // created org has none yet, so only the new-org path looks them up.
        if (!metadata.organizationId) {
          liveSubs = await subscriptionRepository.findNonTerminalSubscriptionsByOwner(
            SubscriptionOwnerType.Organization,
            org.id
          );
        }
        const adminGrant = liveSubs.find(s => resolveSubscriptionSource(s) === SubscriptionSource.AdminGrant);
        let subscriptionRowId: string | null = null;

        if (adminGrant) {
          // Atomic flip: findOneAndUpdate with `source: 'admin_grant'` in the
          // filter means concurrent webhooks (or a retry hitting in parallel
          // with the original) can't both flip the same row - the loser sees
          // a null result. Without this, a race could double-grant credits.
          const flipped = await subscriptionRepository.flipAdminGrantToStripe(adminGrant.id, {
            source: SubscriptionSource.Stripe,
            subscriptionId: subscription.id,
            priceId: item.price.id,
            status: subscription.status,
            periodStartsAt: dayjs.unix(periodStart).toDate(),
            periodEndsAt: dayjs.unix(periodEnd).toDate(),
            canceledAt: null,
            quantity: subscriptionQuantity,
            ...stripeMirrorFields(subscription),
          });
          if (!flipped) {
            logger.warn(
              `admin_grant ${adminGrant.id} for org ${org.id} was already flipped by a concurrent writer — skipping duplicate credit grant for ${subscription.id}`
            );
            break;
          }
          logger.info(`Flipped admin_grant subscription ${adminGrant.id} → stripe for org ${org.id}`);
          subscriptionRowId = adminGrant.id;
        } else {
          // Defense against double-Convert-to-paid races: if another live
          // (non-terminal) Stripe subscription already exists for this org, do NOT
          // create a second one - that would result in the customer being billed
          // twice. Non-terminal, not active-only: a past_due row is exactly the
          // subscription this must not duplicate. Stripe already bills both, so it is
          // reported as a duplicate after the commit; the admin reconciles it in Stripe.
          const existingStripeSub = liveSubs.find(s => resolveSubscriptionSource(s) === SubscriptionSource.Stripe);
          if (existingStripeSub) {
            backstop.duplicate = duplicateLiveFinding({
              subscription,
              customerId,
              ownerType: SubscriptionOwnerType.Organization,
              ownerId: org.id,
              subscriptionRowId: null,
              duplicateOf: existingStripeSub.subscriptionId ?? stripeDuplicateOf ?? `row ${existingStripeSub.id}`,
            });
            break;
          }

          const acquisition = acquisitionFromStripeMetadata(subscription.metadata);
          const created = await subscriptionRepository.create({
            ownerType: SubscriptionOwnerType.Organization,
            ownerId: org.id,
            subscriptionId: subscription.id,
            priceId: item.price.id,
            status: subscription.status,
            source: SubscriptionSource.Stripe,
            periodStartsAt: dayjs.unix(periodStart).toDate(),
            periodEndsAt: dayjs.unix(periodEnd).toDate(),
            canceledAt: null,
            quantity: subscriptionQuantity,
            ...stripeMirrorFields(subscription),
            // Recorded at checkout (pages/api/organizations/subscriptions/subscribe.ts).
            ...(acquisition && { acquisition }),
          });
          subscriptionRowId = created ? String(created._id) : null;
        }

        // A second live Stripe subscription with no row of its own got past the row check above. This one
        // keeps its row and credits (it is paid for); the admin decides which subscription to cancel.
        if (stripeDuplicateOf) {
          backstop.duplicate = duplicateLiveFinding({
            subscription,
            customerId,
            ownerType: SubscriptionOwnerType.Organization,
            ownerId: org.id,
            subscriptionRowId,
            duplicateOf: stripeDuplicateOf,
          });
        }

        // Add initial credits based on number of seats
        const creditsToAdd = subscriptionQuantity * (await getTeamPlanSettings()).creditsPerSeat;
        const addedCredits = await addOrganizationCredits({
          organization: org,
          creditsToAdd,
          userId: metadata.userId,
          paymentIntentId,
          invoice,
          metadata: {
            type: 'subscription_initial_seats',
            seats: subscriptionQuantity,
          },
        });

        if (addedCredits) {
          logger.info(
            `Added ${addedCredits} initial credits to organization ${org.id} for ${subscriptionQuantity} seats`
          );
        }
        break;
      }

      case 'subscription_update': {
        // For updates and renewals, always use existing organization by customer ID
        organization = await organizationRepository.findByStripeCustomerId(customerId);
        if (!organization) {
          backstop.skipped.push({
            reason: 'organization_not_found',
            message: `No organization for Stripe customer ${customerId} on paid invoice ${invoice.id}: credits NOT applied`,
          });
          return;
        }

        // Idempotency: a redelivered seat-increase invoice must not reach addCredits, whose duplicate-key
        // rejection would abort this transaction and fail every retry instead of skipping cleanly.
        const existingSeatGrant = await creditTransactionRepository.findByPaymentIntentId(idempotencyKey);
        if (existingSeatGrant) {
          logger.info(`subscription_update already processed for idempotencyKey ${idempotencyKey}, skipping`);
          break;
        }
        backstop.renewalProcessed = true;

        const { previousQuantity, currentQuantity } = resolveSeatChangeFromInvoice(invoice, subscriptionQuantity);
        const seatIncrease = currentQuantity - previousQuantity;

        // Calculate prorated credits based on remaining days in billing period
        const currentPeriodEnd = dayjs.unix(periodEnd);
        const currentPeriodStart = dayjs.unix(periodStart);
        const invoiceCreateTimestamp = dayjs.unix(invoice.created);
        const daysInPeriod = currentPeriodEnd.diff(currentPeriodStart, 'days');
        const daysRemaining = currentPeriodEnd.diff(invoiceCreateTimestamp, 'days');
        const prorationFactor = daysRemaining / daysInPeriod;

        // Detailed logging of proration calculation
        logger.info('Proration calculation details:', {
          timing: {
            currentPeriodStart: currentPeriodStart.format(),
            currentPeriodEnd: currentPeriodEnd.format(),
            invoiceCreateTimestamp: invoiceCreateTimestamp.format(),
            daysInPeriod,
            daysRemaining,
          },
          seats: {
            previousQuantity,
            currentQuantity,
            seatIncrease,
          },
          credits: {
            fullCreditsPerSeat: (await getTeamPlanSettings()).creditsPerSeat,
            prorationFactor: Number(prorationFactor.toFixed(4)),
          },
        });

        // Calculate prorated credits
        const fullCreditsPerSeat = (await getTeamPlanSettings()).creditsPerSeat;
        const proratedCreditsPerSeat = Math.floor(fullCreditsPerSeat * prorationFactor);
        const creditsToAdd = seatIncrease * proratedCreditsPerSeat;

        if (creditsToAdd > 0) {
          const addedCredits = await addOrganizationCredits({
            organization,
            creditsToAdd,
            userId: metadata.userId,
            paymentIntentId,
            invoice,
            metadata: {
              type: 'subscription_seat_increase',
              seatIncrease,
              previousQuantity,
              currentQuantity,
              prorationFactor,
              proratedCreditsPerSeat,
              fullCreditsPerSeat,
              daysRemaining,
              daysInPeriod,
            },
          });

          if (addedCredits) {
            logger.info(
              `Added ${addedCredits} prorated credits to organization ${organization.id} for ${seatIncrease} new seats (${prorationFactor.toFixed(2)} proration factor)`
            );
          }
        }
        break;
      }

      case 'subscription_cycle': {
        // For updates and renewals, always use existing organization by customer ID
        organization = await organizationRepository.findByStripeCustomerId(customerId);
        if (!organization) {
          backstop.skipped.push({
            reason: 'organization_not_found',
            message: `No organization for Stripe customer ${customerId} on paid invoice ${invoice.id}: credits NOT applied`,
          });
          return;
        }

        // Idempotency: skip if already processed this invoice
        const existing = await creditTransactionRepository.findByPaymentIntentId(idempotencyKey);
        if (existing) {
          logger.info(`subscription_cycle already processed for idempotencyKey ${idempotencyKey}, skipping`);
          break;
        }
        backstop.renewalProcessed = true;

        const creditsToAdd = subscriptionQuantity * (await getTeamPlanSettings()).creditsPerSeat;
        const addedCredits = await addOrganizationCredits({
          organization,
          creditsToAdd,
          userId: metadata.userId,
          paymentIntentId,
          invoice,
          metadata: {
            type: 'subscription_renewal',
            seats: subscriptionQuantity,
            billingPeriodStart: periodStart,
            billingPeriodEnd: periodEnd,
          },
        });

        if (addedCredits) {
          logger.info(
            `Added ${addedCredits} renewal credits to organization ${organization.id} for ${subscriptionQuantity} seats`
          );
        }
        break;
      }
    }
  });

  // Notify clients OUTSIDE the transaction to avoid "Transaction already committed" errors.
  // sendToClient calls Connection.find() which, with transactionAsyncLocalStorage enabled,
  // would pick up the transaction session if called inside withTransaction.
  const org = organization as IOrganizationDocument | null;
  if (backstop.duplicate) await reportDuplicateLiveSubscription(backstop.duplicate, logger);
  for (const { reason, message } of backstop.skipped) await reportEntitlementSkipped(logger, reason, message);
  // Only the persisted owner may receive storage, including after a duplicate checkout was refused.
  try {
    const storedSubscription = await subscriptionRepository.findByStripeSubscriptionId(subscription.id);
    if (backstop.renewalProcessed && !storedSubscription) {
      await reportRenewalWithoutRow(subscription, invoice.id, logger);
    }
    if (storedSubscription?.ownerType === SubscriptionOwnerType.Organization) {
      await applyPlanStorageLimit(subscription, storedSubscription.ownerId, logger, SubscriptionOwnerType.Organization);
    }
  } catch (error) {
    logger.error(`Failed to resolve storage owner for subscription ${subscription.id}`, { error });
    try {
      await emitMetric('Lumina5/Entitlements', 'PlanStorageLimitFailed', 1, { reason: 'owner_lookup_failed' });
    } catch (metricError) {
      logger.warn(`Failed to emit storage owner lookup metric for subscription ${subscription.id}`, { metricError });
    }
  }
  if (org?.users?.length) {
    promises.push(
      ...org.users.map(user =>
        sendToClient(user.userId, Resource.websocket.managementEndpoint, {
          action: 'invalidate_query',
          queryKey: ['subscriptions'],
        })
      )
    );
  }

  promises.push(
    sendToClient(metadata.userId, Resource.websocket.managementEndpoint, {
      action: 'invalidate_query',
      queryKey: ['subscriptions'],
    }),
    sendToClient(metadata.userId, Resource.websocket.managementEndpoint, {
      action: 'invalidate_query',
      queryKey: ['organizations'],
    })
  );

  if (org?.userId && String(org.userId) !== String(metadata.userId)) {
    promises.push(
      sendToClient(org.userId, Resource.websocket.managementEndpoint, {
        action: 'invalidate_query',
        queryKey: ['subscriptions'],
      }),
      sendToClient(org.userId, Resource.websocket.managementEndpoint, {
        action: 'invalidate_query',
        queryKey: ['organizations'],
      })
    );
  }

  await Promise.all(promises);
};

/**
 * Handle invoice payment for user subscriptions
 * Creates subscription records and adds credits for individual user subscriptions
 */
export const handleUserSubscriptionInvoice = async (
  invoice: Stripe.Invoice,
  subscription: Stripe.Subscription,
  metadata: SubscriptionMetadata,
  logger: Logger
) => {
  if (metadata.ownerType !== undefined && metadata.ownerType !== SubscriptionOwnerType.User) {
    logger.debug(`Ignoring non-user subscription: ${subscription.id}`);
    return;
  }

  if (!invoice.customer) {
    await reportEntitlementSkipped(logger, 'invoice_without_customer', `Invoice without customer: ${invoice.id}`);
    return;
  }

  const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer.id;
  const user = await userRepository.findByStripeCustomerId(customerId);

  if (!user) {
    // A first payment throws so the event retries and, if the user never resolves, lands in the alarmed
    // billingEventsDLQ. Safe to retry: nothing has been written yet, here or in invoicePaymentSucceeded.
    if (invoice.billing_reason === 'subscription_create') {
      throw new Error(
        `No user with Stripe customer ${customerId} for paid invoice ${invoice.id}: subscription ${subscription.id} not recorded`
      );
    }
    await reportEntitlementSkipped(
      logger,
      'user_not_found',
      `No user with Stripe customer ${customerId} for paid invoice ${invoice.id} (${invoice.billing_reason}): credits NOT applied`
    );
    return;
  }

  const [item] = subscription.items.data;
  const planDetail = findSubscriptionPlan(item.price.id);

  if (!planDetail) {
    // A miss here means a PAID invoice grants no subscription and no credits, so it must
    // never be a silent debug no-op. Historical root cause: the NEXT_PUBLIC_STRIPE_PRICE_*
    // env vars were missing from the event-bus Lambda env, so every configured priceId
    // evaluated to '' and nothing matched.
    logger.error(
      `Unknown plan for paid invoice ${invoice.id}: price ${item.price.id} matched no SUBSCRIPTION_PLANS entry — subscription/credits NOT applied`
    );
    await emitMetric('Lumina5/Entitlements', 'EntitlementSkipped', 1, { reason: 'unknown_plan' });
    return;
  }

  let credits = 0;

  // In v22+, invoice.payment_intent was removed; extract from invoice.payments
  const paymentIntentId =
    (invoice.payments?.data[0]?.payment?.type === 'payment_intent'
      ? typeof invoice.payments.data[0].payment.payment_intent === 'string'
        ? invoice.payments.data[0].payment.payment_intent
        : invoice.payments.data[0].payment.payment_intent?.id
      : undefined) ?? '';

  // Use invoice.id as fallback when paymentIntentId is empty (e.g. non-card payment methods).
  // An empty paymentIntentId bypasses BOTH the application pre-check and the DB sparse unique
  // index, allowing unlimited credit duplication on Stripe retries (up to ~15 over 3 days).
  const idempotencyKey = paymentIntentId || invoice.id;
  // Read before the transaction: a Stripe call has no place inside one.
  const stripeCheck =
    invoice.billing_reason === 'subscription_create' &&
    !(await subscriptionRepository.findByStripeSubscriptionId(subscription.id))
      ? await findLiveStripeDuplicate(subscription, customerId, logger)
      : null;
  let backstop = emptyBackstop();

  await withTransaction(async () => {
    // A retried transaction starts over, so it must not inherit the aborted attempt's findings.
    backstop = emptyBackstop();
    switch (invoice.billing_reason) {
      case 'subscription_create': {
        const acquisition = acquisitionFromStripeMetadata(subscription.metadata);
        // Do not create a new subscription record if it already exists
        const existingSubscription = await subscriptionRepository.findByStripeSubscriptionId(subscription.id);
        if (existingSubscription) {
          logger.debug(`Subscription already exists for user ${user.id}: ${subscription.id}`);
          break;
        }

        // A duplicate still gets its row and credits below: the customer paid, and the row keeps the
        // duplicate visible and cancelable from admin. Stripe's answer wins when it has one: it alone knows
        // which subscription is older, so a late first payment for the older one does not flag the keeper.
        const duplicateOf =
          stripeCheck?.kind === 'checked'
            ? stripeCheck.duplicateOf
            : await findLiveDuplicateRow(user.id, subscription.id, item.price.id);

        const created = await subscriptionRepository.create({
          ownerType: SubscriptionOwnerType.User,
          ownerId: user.id,
          subscriptionId: subscription.id,
          priceId: item.price.id,
          status: subscription.status,
          source: SubscriptionSource.Stripe,
          periodStartsAt: dayjs.unix(item.current_period_start).toDate(),
          periodEndsAt: dayjs.unix(item.current_period_end).toDate(),
          canceledAt: null,
          quantity: 1, // Always 1 for user subscriptions
          ...stripeMirrorFields(subscription),
          // Recorded at checkout (pages/api/subscriptions/subscribe.ts); absent when the browser
          // carried no campaign touch.
          ...(acquisition && { acquisition }),
        });
        if (duplicateOf) {
          backstop.duplicate = duplicateLiveFinding({
            subscription,
            customerId,
            ownerType: SubscriptionOwnerType.User,
            ownerId: user.id,
            subscriptionRowId: created ? String(created._id) : null,
            duplicateOf,
          });
        }

        // Cooldown: prevent credit farming via cancel + re-subscribe within 72h
        const COOLDOWN_HOURS = 72;
        const cooldownMs = COOLDOWN_HOURS * 60 * 60 * 1000;
        if (
          !planDetail.skipsCreditCooldown &&
          user.lastCreditGrantAt &&
          Date.now() - new Date(user.lastCreditGrantAt).getTime() < cooldownMs
        ) {
          logger.warn(
            `Credit grant cooldown active for user ${user.id}, skipping credit grant (lastCreditGrantAt: ${user.lastCreditGrantAt})`
          );
          break; // Subscription still activates - only credit grant is skipped
        }

        credits = planDetail.credits;
        try {
          await creditService.addCredits(
            {
              ownerId: user.id,
              ownerType: CreditHolderType.User,
              credits: credits,
              type: 'subscription',
              metadata: {},
              stripePaymentIntentId: idempotencyKey,
            },
            {
              db: {
                creditTransactions: creditTransactionRepository,
                creditLots: creditLotRepository,
              },
              creditHolderMethods: userRepository,
              // Paid plan credits are exempt; a comped ($0) invoice is not.
              balanceCap: subscriptionInvoiceBalanceCap(invoice),
            }
          );
        } catch (err: unknown) {
          // Idempotency: E11000 = duplicate idempotencyKey - already processed, skip silently
          if (typeof err === 'object' && err !== null && 'code' in err && (err as { code: number }).code === 11000) {
            logger.info(`Duplicate subscription_create webhook for user ${user.id}, skipping credit grant`);
            break;
          }
          throw err;
        }

        // Record grant timestamp for cooldown enforcement on future re-subscribes
        if (!planDetail.skipsCreditCooldown) {
          await userRepository.update({ id: user.id, lastCreditGrantAt: new Date() });
        }

        logger.info(`Created user subscription and added ${credits} credits for user ${user.email}`);
        break;
      }

      case 'subscription_update':
      case 'subscription_cycle': {
        // Idempotency: skip if already processed this invoice
        const existing = await creditTransactionRepository.findByPaymentIntentId(idempotencyKey);
        if (existing) {
          logger.info(`subscription_cycle already processed for idempotencyKey ${idempotencyKey}, skipping`);
          break;
        }

        const persistedSubscription = await subscriptionRepository.findByStripeSubscriptionId(subscription.id);
        const cycleCredits = resolveSubscriptionCycleCredits(
          planDetail.credits,
          persistedSubscription?.customCreditsPerCycle
        );
        if (cycleCredits === null) {
          throw new Error(`Invalid cycle credits for subscription ${subscription.id}`);
        }
        credits = cycleCredits;
        try {
          await creditService.addCredits(
            {
              ownerId: user.id,
              ownerType: CreditHolderType.User,
              credits: credits,
              type: 'subscription',
              metadata: {},
              stripePaymentIntentId: idempotencyKey,
            },
            {
              db: {
                creditTransactions: creditTransactionRepository,
                creditLots: creditLotRepository,
              },
              creditHolderMethods: userRepository,
              // Paid plan credits are exempt; a comped ($0) invoice is not.
              balanceCap: subscriptionInvoiceBalanceCap(invoice),
            }
          );
        } catch (err: unknown) {
          // E11000: concurrent webhook retry already committed this transaction - treat as success
          if (typeof err === 'object' && err !== null && 'code' in err && (err as { code: unknown }).code === 11000) {
            logger.info(
              `subscription_cycle duplicate key (E11000) for idempotencyKey ${idempotencyKey} — idempotent no-op`
            );
            break;
          }
          throw err;
        }

        // Set only once this invoice granted, so a replay that hit the idempotency key does not report twice.
        backstop.renewalWithoutRow = !persistedSubscription;
        logger.info(`Added ${credits} credits to user ${user.email}`);
        break;
      }
    }
  });

  if (backstop.duplicate) await reportDuplicateLiveSubscription(backstop.duplicate, logger);
  if (backstop.renewalWithoutRow) await reportRenewalWithoutRow(subscription, invoice.id, logger);

  // The row created above is what customerSubscriptionUpdated checks ownership against, so its
  // checkout-time update event can arrive first and skip the limit.
  if (invoice.billing_reason === 'subscription_create') {
    await applyPlanStorageLimit(subscription, user.id, logger);
  }

  await sendToClient(metadata.userId, Resource.websocket.managementEndpoint, {
    action: 'invalidate_query',
    queryKey: ['subscriptions'],
  });
};
