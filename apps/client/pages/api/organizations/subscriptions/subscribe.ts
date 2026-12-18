import { adminSettingsRepository } from '@bike4mind/database';
import { BadRequestError } from '@bike4mind/utils';
import { isTeamPlanPriceId } from '@bike4mind/server-utils/lib/userSubscriptions/constants';
import {
  OrgSubscriptionSubscribeSchema,
  StripeSubscriptionMetadataSchema,
} from '@bike4mind/server-utils/lib/subscriptions/schema';
import { SubscriptionOwnerType, isDelinquentSubscriptionStatus } from '@bike4mind/server-utils/lib/subscriptions/types';
import { baseApi } from '@server/middlewares/baseApi';
import { Config } from '@bike4mind/server-utils/utils/config';
import { createCustomer, CustomerType, stripe } from '@bike4mind/server-utils/integrations/stripe/stripe';
import { USD_CHECKOUT_SESSION_PARAMS } from '@server/integrations/stripe/checkoutCurrency';
import { appendSuccessParams, isAllowedCallbackOrigin } from '@server/integrations/stripe/callbackUrl';
import {
  assertNoLiveSubscriptionForPlan,
  checkoutSessionExpiresAt,
  expireOpenCheckoutSessionsForPlan,
  productIdOfPrice,
  type RequestedPlan,
} from '@bike4mind/server-utils/billing/duplicateSubscriptionGuard';
import { Request } from 'express';
import { z } from 'zod';
import { subscriptionRepository } from '@bike4mind/server-utils/models/Subscription';
import { requireStripeWebhook } from '@server/middlewares/requireStripeWebhook';
import { refuseBlockedAccount } from '@server/middlewares/refuseBlockedAccount';
import { verifyOrgPermission } from '@bike4mind/server-utils/utils/orgAccess';
import { attachOrgStripeCustomer } from '@server/integrations/stripe/attachOrgStripeCustomer';
import { assertSeatsWithinPlan, getTeamPlanSettings } from '@bike4mind/server-utils/services/teamPlanSettings';
import { checkoutAcquisitionMetadata } from '@bike4mind/server-utils/analytics/acquisition';
import { firstPurchaseCardOptions } from '@server/integrations/stripe/threeDSecure';
import { termsConsentSessionParams } from '@server/integrations/stripe/termsConsent';
import { signupNetworkMetadata } from '@server/integrations/stripe/riskMetadata';
import { readNetworkMeta } from '@server/auth/networkMeta';
import { assertCheckoutAllowed } from '@server/billing/checkoutGate';

const handler = baseApi()
  .use(requireStripeWebhook())
  .use(refuseBlockedAccount())
  .post<Request<{}, {}, z.infer<typeof OrgSubscriptionSubscribeSchema>>>(async (req, res) => {
    const { priceId, organizationId, quantity, organizationData, callbackUrl, attributionConsent, surface } =
      OrgSubscriptionSubscribeSchema.parse(req.body);

    if (!isTeamPlanPriceId(priceId)) {
      throw new BadRequestError('Invalid Organization Subscription Price ID');
    }

    // enableTeamPlan is the single gate for NEW Team purchases (mirrors the availabilityFlag check in
    // pages/api/subscriptions/subscribe.ts). This route only ever starts a new checkout; seat changes,
    // the billing portal, renewals and admin grants use other routes and stay open with the flag off.
    // `=== true` so a missing or non-boolean value fails closed.
    if ((await adminSettingsRepository.getSettingsValue('enableTeamPlan')) !== true) {
      throw new BadRequestError('Team plans are not available right now.');
    }

    // Admin-configured paid-plan floor/ceiling (Admin -> Growth & Pricing).
    const { minSeats: planMinSeats, maxSeats: planMaxSeats } = await getTeamPlanSettings();
    assertSeatsWithinPlan(quantity, { minSeats: planMinSeats, maxSeats: planMaxSeats });

    // Restrict the Stripe success/cancel redirect to the deployed app origin. An
    // external callbackUrl is an open-redirect/phishing vector off Stripe's hosted
    // checkout page. The schema only guarantees a parseable URL, so this origin check
    // is what actually confines the redirect - and it matters more now that the
    // success redirect carries the completed checkout session id. Same pairing in
    // pages/api/subscriptions/subscribe.ts, pages/api/stripe/portal.ts and
    // pages/api/admin/organizations/[id]/convert-to-paid.ts - keep them in sync.
    if (!isAllowedCallbackOrigin(callbackUrl)) {
      throw new BadRequestError('callbackUrl must point to the deployed application origin');
    }

    // IDOR guard: only the org's billing owner (or a platform admin) may put an existing org on a
    // paid plan. `organizationId` arrives in the request body, so without this any authenticated
    // caller could name another tenant's org and have this route stamp a Stripe customer onto that
    // org's document, read its headcount back off the returned checkout page, and open a session
    // against its subscription. Deliberately the FIRST thing that touches the org: every lookup,
    // createCustomer and repository write below is downstream of it, so a rejected caller leaves
    // nothing behind. Owner-only matches subscriptions/update-seats.ts and stripe/portal.ts -
    // buying seats is at least as consequential as changing how many you already have.
    //
    // No id means "create a new org" (the organizationData branch), so there is no existing tenant
    // to authorize against. The schema requires exactly one organization selector.
    const organization = organizationId ? await verifyOrgPermission(req.user, organizationId, 'manageBilling') : null;
    // The buyer is the signed-in user, whichever org the plan is for.
    await assertCheckoutAllowed(req.user, readNetworkMeta(req), req.logger, 'team_subscription');

    // Everything below keys off the CANONICAL id from the gated document, never the raw body
    // string. `isValidObjectId` accepts uppercase hex and findById casts it, so an owner could
    // send an uppercase spelling of their own org id, miss the byte-exact `ownerId` match in the
    // duplicate-subscription guard below (rows are written from `org.id`, always lowercase - see
    // Subscription.ts and apps/workers/src/lib/userSubscriptions/serverUtils.ts) and open a second checkout
    // session: a double charge with only one entitlement. Same reason the Stripe metadata uses it.
    const gatedOrganizationId = organization?.id;

    // Refuse a second live subscription for the org. This read used to be active-only, so an org
    // whose subscription was past_due - invisible to the guard - could start a second checkout
    // while the first kept retrying the card and emailing. Non-terminal rows block; a terminal
    // row (canceled, incomplete_expired) does not, so a lapsed org can still subscribe again.
    if (gatedOrganizationId) {
      const liveSubscriptions = await subscriptionRepository.findNonTerminalSubscriptionsByOwner(
        SubscriptionOwnerType.Organization,
        gatedOrganizationId
      );

      // The price is pinned to the Team price (isTeamPlanPriceId) above, so for an org this is
      // "any non-terminal subscription"; keep the match so the guard reads the same for any price.
      const blockingSubscription = liveSubscriptions.find(subscription => subscription.priceId === priceId);

      if (blockingSubscription) {
        throw new BadRequestError(
          isDelinquentSubscriptionStatus(blockingSubscription.status)
            ? 'This organization has a subscription with a payment problem. Fix or cancel it in the Billing Portal before subscribing again.'
            : 'An active subscription already exists for this organization'
        );
      }
    }

    let minSeats = planMinSeats;

    let customerId: string | undefined;
    let requestedPlan: RequestedPlan | undefined;
    if (organization) {
      // Race-safe: a plain `organizationRepository.update(organization)` here was last-writer-wins,
      // so two concurrent owner requests each created a Stripe customer and the loser's write
      // orphaned the winner's. The gate now reads the org one round trip earlier than the old
      // inline findById did, which widens that window, so the conditional update is what keeps it
      // closed. See attachOrgStripeCustomer for the full argument.
      // The org's customer pays the invoices, so the buyer's signup network rides on it for
      // Radar (`::customer:signup_is_datacenter::`); an existing customer is left as it is.
      customerId = await attachOrgStripeCustomer(organization, signupNetworkMetadata(req.user));

      // The Mongo rows above can miss a subscription Stripe is billing, so Stripe is the authority.
      // A failed Stripe read propagates: never open a checkout on an unverified customer.
      const price = await stripe.prices.retrieve(priceId);
      requestedPlan = { priceId, productId: productIdOfPrice(price) };
      await assertNoLiveSubscriptionForPlan(customerId, requestedPlan);

      // Clamp at the ceiling so an over-cap org's checkout minimum can't exceed the maximum (#1424) -
      // without this, minimum > maximum makes Stripe reject the session and the self-serve checkout wedges.
      minSeats = Math.min(Math.max(planMinSeats, organization.users.length + 1), planMaxSeats);
    } else {
      const customer = await createCustomer({
        email: req.user.email!,
        name: organizationData?.name ?? req.user.email!,
        type: CustomerType.Organization,
        metadata: signupNetworkMetadata(req.user),
      });

      customerId = customer.id;
    }

    const metadata = StripeSubscriptionMetadataSchema.parse({
      userId: req.user.id,
      stage: Config.STAGE,
      ownerType: SubscriptionOwnerType.Organization,
      ...(organization
        ? {
            // The gated document's canonical id, not the body string - this value becomes the
            // subscription row's `ownerId` via the invoice webhook, and the duplicate guard above
            // matches on it byte-for-byte.
            organizationId: gatedOrganizationId,
          }
        : { newOrganizationName: organizationData?.name }),
    });

    // The org's customer carries the charge history; the buyer's own account age drives the window.
    const threeDSecureOptions = await firstPurchaseCardOptions(
      { stripeCustomerId: customerId, accountCreatedAt: req.user.createdAt },
      req.logger
    );

    const termsConsentParams = await termsConsentSessionParams(req.user.id);

    if (customerId && requestedPlan) {
      await expireOpenCheckoutSessionsForPlan(customerId, requestedPlan, req.logger);
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      expires_at: checkoutSessionExpiresAt(),
      ...USD_CHECKOUT_SESSION_PARAMS,
      customer: customerId,
      payment_method_types: ['card'],
      ...threeDSecureOptions,
      ...termsConsentParams,
      line_items: [
        {
          price: priceId,
          quantity: quantity,
          adjustable_quantity: {
            enabled: true,
            minimum: minSeats,
            maximum: planMaxSeats,
          },
        },
      ],
      // Carries the Stripe session id alongside the existing success marker so the
      // returning client can report revenue (see api/subscriptions/checkout-session.ts).
      success_url: appendSuccessParams(callbackUrl),
      cancel_url: callbackUrl,
      subscription_data: {
        // Attribution is spread after the schema parse, which would strip unknown keys. Same
        // acq_* keys as individual checkout; the invoice webhook stores them on the org row.
        metadata: {
          ...metadata,
          ...checkoutAcquisitionMetadata(req, attributionConsent, req.user.acquisition),
          ...(surface && { checkout_surface: surface }),
        },
      },
    });

    return res.status(200).json({ sessionUrl: session.url });
  });

export default handler;
