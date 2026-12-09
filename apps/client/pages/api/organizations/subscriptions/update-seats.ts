import { BadRequestError } from '@bike4mind/utils';
import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { baseApi } from '@server/middlewares/baseApi';
import { refuseBlockedAccount } from '@server/middlewares/refuseBlockedAccount';
import { stripe } from '@bike4mind/server-utils/integrations/stripe/stripe';
import Stripe from 'stripe';
import { z } from 'zod';
import { TEAM_PLAN_SEATS_HARD_LIMIT } from '@bike4mind/common';
import { verifyOrgPermission } from '@bike4mind/server-utils/utils/orgAccess';
import { SubscriptionOwnerType, SubscriptionSource } from '@bike4mind/server-utils/lib/subscriptions/types';
import { subscriptionRepository } from '@bike4mind/server-utils/models/Subscription';
import dayjs from 'dayjs';
import { requireStripeWebhook } from '@server/middlewares/requireStripeWebhook';
import {
  countPendingOrganizationInvites,
  validateSeatChange,
  resolveSubscriptionSource,
} from '@bike4mind/server-utils/services/organizationService';
import { assertSeatsWithinPlan, getTeamPlanSettings } from '@bike4mind/server-utils/services/teamPlanSettings';

const UpdateSeatsSchema = z.object({
  organizationId: z.string(),
  // Whole seats only. The admin-configured floor/ceiling are checked in the handler (they are
  // settings, not static bounds); the hard rail here still rejects a fractional or absurd value
  // before anything else runs.
  seats: z.number().int().min(1).max(TEAM_PLAN_SEATS_HARD_LIMIT),
});

const handler = baseApi()
  .use(requireStripeWebhook())
  .use(refuseBlockedAccount())
  .post(async (req, res) => {
    const { organizationId, seats } = UpdateSeatsSchema.parse(req.body);
    const teamPlan = await getTeamPlanSettings();
    assertSeatsWithinPlan(seats, teamPlan);

    // Only a manageBilling holder (owner, billing manager, platform admin) may change seats; a missing
    // org and one the caller may not bill both answer 404.
    const organization = await verifyOrgPermission(req.user, organizationId, 'manageBilling');

    // Admin-granted orgs do not flow through this endpoint - convert-to-paid
    // is the only sanctioned path to enable Stripe billing for them.
    const activeSubs = await subscriptionRepository.findActiveSubscriptionsByOwner(
      SubscriptionOwnerType.Organization,
      organization.id
    );
    if (activeSubs.some(s => resolveSubscriptionSource(s) === SubscriptionSource.AdminGrant)) {
      throw new ForbiddenError('Contact support to enable billing for this organization.');
    }

    if (!organization.stripeCustomerId) {
      throw new BadRequestError('Organization has no associated Stripe customer');
    }

    // Validate against current team size and platform min/max. The actual DB
    // write happens in the Stripe webhook (customer.subscription.updated) once
    // Stripe accepts the change. Pending invites must count toward the floor -
    // without this, a customer can shrink below accepted+pending and pending
    // acceptances fail later with "org full".
    const pendingInviteCount = await countPendingOrganizationInvites(organization.id);
    validateSeatChange(organization, seats, { type: 'stripe' }, pendingInviteCount, teamPlan);

    // Change only the subscription the org's own row points at; the Stripe customer can hold others.
    const stripeSubs = activeSubs.filter(s => resolveSubscriptionSource(s) === SubscriptionSource.Stripe);
    if (stripeSubs.length === 0) throw new BadRequestError('No active subscription found');
    if (stripeSubs.length > 1) {
      throw new BadRequestError(
        'This organization has more than one active subscription. Contact support to change seats.'
      );
    }
    const [orgSub] = stripeSubs;
    if (!orgSub.subscriptionId) throw new BadRequestError('No active subscription found');

    const subscription = await stripe.subscriptions.retrieve(orgSub.subscriptionId).catch((error: unknown) => {
      if (error instanceof Stripe.errors.StripeError && error.code === 'resource_missing') {
        throw new BadRequestError('No active subscription found');
      }
      throw error;
    });
    if (subscription.status !== 'active') throw new BadRequestError('No active subscription found');
    const customerId = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id;
    if (customerId !== organization.stripeCustomerId) {
      throw new BadRequestError('Subscription does not belong to this organization');
    }

    const seatItem = subscription.items.data.find(item => item.price.id === orgSub.priceId);
    if (!seatItem) throw new BadRequestError('Subscription seat item not found');

    const currentSeats = seatItem.quantity || 0;

    // Applies the seat change (not a preview); the response reports the resulting proration.
    const preview = await stripe.subscriptions.update(subscription.id, {
      items: [
        {
          id: seatItem.id,
          quantity: seats,
        },
      ],
      // Use 'none' for seat decreases (no refund) and 'always_invoice' for increases
      proration_behavior: seats < currentSeats ? 'none' : 'always_invoice',
    });

    const updatedItem = preview.items.data.find(item => item.id === seatItem.id);
    if (!updatedItem) throw new Error('Updated seat item missing from Stripe response');
    const { recordOrganizationAuditEventSafe } = await import('@bike4mind/server-utils/utils/organizationAudit');
    await recordOrganizationAuditEventSafe({
      organizationId: organization.id,
      actorUserId: req.user.id,
      action: 'billing.updated',
    });

    // The webhook will handle updating the seats in our database
    const currentTeamSize = organization.users.length + 1 + pendingInviteCount;
    return res.status(200).json({
      seats,
      currentTeamSize,
      minimumRequiredSeats: Math.max(teamPlan.minSeats, currentTeamSize),
      nextBillingDate: dayjs.unix(updatedItem.current_period_end).format(),
      proration: {
        amount: updatedItem.price.unit_amount ? (updatedItem.quantity! * updatedItem.price.unit_amount) / 100 : null,
        currency: preview.currency,
      },
    });
  });

export default handler;
