import { adminSettingsRepository, userRepository } from '@bike4mind/database';
import { BadRequestError } from '@bike4mind/utils';
import { subscriptionCheckoutSchema } from '@bike4mind/server-utils/lib/userSubscriptions/schemas';
import { findSubscriptionPlan } from '@bike4mind/server-utils/lib/userSubscriptions/constants';
import { baseApi } from '@server/middlewares/baseApi';
import { requireStripeWebhook } from '@server/middlewares/requireStripeWebhook';
import { refuseBlockedAccount } from '@server/middlewares/refuseBlockedAccount';
import { subscriptionRepository } from '@bike4mind/server-utils/models/Subscription';
import { Config } from '@bike4mind/server-utils/utils/config';
import { createCustomer, CustomerType, stripe } from '@bike4mind/server-utils/integrations/stripe/stripe';
import { USD_CHECKOUT_SESSION_PARAMS } from '@server/integrations/stripe/checkoutCurrency';
import { appendSuccessParams, isAllowedCallbackOrigin } from '@server/integrations/stripe/callbackUrl';
import { checkoutAcquisitionMetadata } from '@bike4mind/server-utils/analytics/acquisition';
import { recordCheckoutVisit } from '@bike4mind/server-utils/analytics/billingEventDetails';
import { readVisitId } from '@server/analytics/visitSession';
import { firstPurchaseCardOptions } from '@server/integrations/stripe/threeDSecure';
import { termsConsentSessionParams } from '@server/integrations/stripe/termsConsent';
import { backfillCustomerSignupMetadata, signupNetworkMetadata } from '@server/integrations/stripe/riskMetadata';
import { readNetworkMeta } from '@server/auth/networkMeta';
import { assertCheckoutAllowed } from '@server/billing/checkoutGate';
import {
  assertNoLiveSubscriptionForPlan,
  checkoutSessionExpiresAt,
  expireOpenCheckoutSessionsForPlan,
  productIdOfPrice,
  type RequestedPlan,
} from '@bike4mind/server-utils/billing/duplicateSubscriptionGuard';
import { Request } from 'express';
import Stripe from 'stripe';
import { z } from 'zod';

type RequestBody = z.infer<typeof subscriptionCheckoutSchema>;

async function retrievePrice(priceId: string): Promise<Stripe.Price> {
  try {
    return await stripe.prices.retrieve(priceId);
  } catch (error) {
    if (error instanceof Stripe.errors.StripeError && error.code === 'resource_missing') {
      throw new BadRequestError('Plan does not exist');
    }
    throw error;
  }
}

const handler = baseApi()
  .use(requireStripeWebhook())
  .use(refuseBlockedAccount())
  .post<Request<unknown, RequestBody>>(async (req, res) => {
    const { priceId, callbackUrl, attributionConsent, surface } = subscriptionCheckoutSchema.parse(req.body);

    // Restrict the Stripe success/cancel redirect to the deployed app origin - an
    // external callbackUrl is an open-redirect/phishing vector off Stripe's hosted
    // checkout page (mirrors pages/api/stripe/portal.ts).
    if (!isAllowedCallbackOrigin(callbackUrl)) {
      throw new BadRequestError('callbackUrl must point to the deployed application origin');
    }

    // Generic launch/availability gate (product-neutral - no per-product branch here).
    // A plan may declare an admin-settings flag (`availabilityFlag`) that must be ON to
    // be publicly purchasable; when it's off we refuse checkout on the write path, so an
    // un-launched product can't be bought via a stale client OR a direct POST. Admin
    // comp-grants go through a different route and are intentionally unaffected.
    // Only configured plans are purchasable; any other Stripe price id is refused here
    // rather than relying on stripe.prices.retrieve below, which accepts any live price.
    const requestedPlan = findSubscriptionPlan(priceId);
    if (!requestedPlan) {
      throw new BadRequestError('Unknown plan');
    }
    if (requestedPlan.availabilityFlag) {
      // Read strictly as `=== true`: `availabilityFlag` is typed as any SettingKey, so if a
      // plan ever points it at a non-boolean setting, "not exactly true" fails closed here
      // rather than coercing a number/string into a truthy "launched".
      const isLaunched = (await adminSettingsRepository.getSettingsValue(requestedPlan.availabilityFlag)) === true;
      if (!isLaunched) {
        throw new BadRequestError('This plan is not available yet');
      }
    }

    await assertCheckoutAllowed(req.user, readNetworkMeta(req), req.logger, 'subscription');

    const planSubscription = await subscriptionRepository.findUserSubscriptionByPriceId(priceId, req.user.id);
    if (planSubscription) {
      throw new BadRequestError('User is already subscribed to this plan');
    }

    // Renewal charges carry none of the subscription's metadata, so the signup network rides on
    // the Customer, where Radar reads it as `::customer:signup_is_datacenter::` (riskMetadata.ts).
    if (!req.user.stripeCustomerId) {
      const customer = await createCustomer({
        email: req.user.email!,
        name: req.user.name!,
        type: CustomerType.User,
        metadata: signupNetworkMetadata(req.user),
      });
      req.user.stripeCustomerId = customer.id;
      await userRepository.update({ id: req.user.id, stripeCustomerId: customer.id });
    } else {
      // Recreate the customer if Stripe no longer has it (missing or deleted).
      let existing: Stripe.Customer | Stripe.DeletedCustomer | null = null;
      try {
        existing = await stripe.customers.retrieve(req.user.stripeCustomerId);
      } catch (error) {
        if (!(error instanceof Stripe.errors.StripeError && error.code === 'resource_missing')) {
          throw error;
        }
      }
      if (!existing || existing.deleted) {
        const customer = await createCustomer({
          email: req.user.email!,
          name: req.user.name!,
          type: CustomerType.User,
          metadata: signupNetworkMetadata(req.user),
        });
        req.user.stripeCustomerId = customer.id;
        await userRepository.update({ id: req.user.id, stripeCustomerId: customer.id });
      } else {
        await backfillCustomerSignupMetadata(
          { customerId: req.user.stripeCustomerId, user: req.user, existingMetadata: existing.metadata },
          req.logger
        );
      }
    }

    const price = await retrievePrice(priceId);
    const checkoutPlan: RequestedPlan = { priceId, productId: productIdOfPrice(price) };

    // The Mongo row above can be missing for a subscription Stripe is billing, so Stripe is the
    // authority. A failed Stripe read propagates: never open a checkout on an unverified customer.
    await assertNoLiveSubscriptionForPlan(req.user.stripeCustomerId, checkoutPlan);

    const threeDSecureOptions = await firstPurchaseCardOptions(
      { stripeCustomerId: req.user.stripeCustomerId, accountCreatedAt: req.user.createdAt },
      req.logger
    );

    const termsConsentParams = await termsConsentSessionParams(req.user.id);

    await expireOpenCheckoutSessionsForPlan(req.user.stripeCustomerId, checkoutPlan, req.logger);

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      expires_at: checkoutSessionExpiresAt(),
      ...USD_CHECKOUT_SESSION_PARAMS,
      payment_method_types: ['card'],
      ...threeDSecureOptions,
      ...termsConsentParams,
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      customer: req.user.stripeCustomerId,
      // The individual-plan success redirect used to be a bare callbackUrl, so a
      // completed purchase came back indistinguishable from a cancel: no toast,
      // no cache invalidation, and no way to report revenue. `{CHECKOUT_SESSION_ID}`
      // is substituted by Stripe and is what StripeCheckoutSuccessHandler trades
      // for the authoritative amount (see api/subscriptions/checkout-session.ts).
      success_url: appendSuccessParams(callbackUrl),
      cancel_url: callbackUrl,
      subscription_data: {
        metadata: {
          userId: req.user.id,
          stage: Config.STAGE,
          ownerType: 'User', // Identifies this as a user subscription (vs organization)
          // Where the customer came from (first and last campaign touch), carried to the
          // invoice webhook, which stores it on the subscription row. See acquisition.ts.
          ...checkoutAcquisitionMetadata(req, attributionConsent, req.user.acquisition),
          ...(surface && { checkout_surface: surface }),
        },
      },
    });

    // For the subscription's first `purchase` event; see billingEventDetails.ts. Never throws.
    await recordCheckoutVisit({
      checkoutSessionId: session.id,
      userId: req.user.id,
      visitId: readVisitId(req.headers.cookie),
    });

    return res.status(200).send({ sessionUrl: session.url });
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
