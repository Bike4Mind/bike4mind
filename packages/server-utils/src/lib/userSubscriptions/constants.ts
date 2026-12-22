import {
  K2_PLUS_MONTHLY_PRICE_ID,
  K2_PLUS_YEARLY_PRICE_ID,
  LIBREONCOLOGY_PRO_PRICE_ID,
} from '../entitlements/registry';
import { ORGANIZATION_SUBSCRIPTION_PRICE_ID } from '../subscriptions/constants';
import { SubscriptionPlanDetail, SubscriptionPlanInterval, UserSubscriptionTier } from './types';

const isTestMode = process.env.NEXT_PUBLIC_SEED_STAGE_NAME !== 'production';

// Account-tied Stripe price for the Professional plan; sourced per-stage from
// NEXT_PUBLIC_* env vars with no brand fallback. Exported as the single
// source of truth so the upsell modal (SubscriptionModal) doesn't re-type the ids.
// Empty when unconfigured == Professional checkout inactive. PlansSection picks the stage at runtime,
// so it calls the resolver rather than reading the build-time constant.
export const professionalPriceIdForStage = (testMode: boolean): string =>
  testMode
    ? (process.env.NEXT_PUBLIC_STRIPE_PRICE_PRO_TEST ?? '')
    : (process.env.NEXT_PUBLIC_STRIPE_PRICE_PRO_PROD ?? '');

export const PROFESSIONAL_PRICE_ID = professionalPriceIdForStage(isTestMode);

// K2 Plus, sold from K2 Kanji through /subscriptions/checkout, so it is hidden here. No tier: it is a
// separate product, not a rung on the B4M plan ladder.
const K2_PLUS_PLAN: Omit<SubscriptionPlanDetail, 'priceId' | 'interval'> = {
  name: 'K2 Plus',
  // Per paid invoice, so the yearly price grants once a year. Must stay above 0: a renewal throws on 0.
  // If you raise it, revisit skipsCreditCooldown: every re-subscribe grants it again.
  credits: 100,
  hidden: true,
  availabilityFlag: 'EnableK2Plus',
  skipsCreditCooldown: true,
  overwatchProductId: 'k2kanji',
  excludedFromPaidStanding: true,
  features: ['K2 Plus on K2 Kanji'],
  description: 'K2 Plus membership for K2 Kanji, billed by Bike4Mind.',
};

export const SUBSCRIPTION_PLANS: Array<SubscriptionPlanDetail> = [
  {
    // [DELETION-FOOTPRINT] LibreOncology - the paid individual plan the
    // upgrade page sells and that admin grant-subscription validates against.
    // priceId is the single source of truth from the entitlement registry
    // (both stages). Pricing settled: $19/mo (interval below), credits a
    // default launch allotment (below). Runtime-configurable credits are
    // tracked in the "LibreOncology admin settings" quest (ACCESS_MODEL section 8).
    priceId: LIBREONCOLOGY_PRO_PRICE_ID,
    interval: SubscriptionPlanInterval.Monthly,
    name: 'LibreOncology',
    // Default launch allotment at the uniform $0.0006/credit anchor
    // ($19 / 0.0006, matching the Professional plan); will become
    // runtime-configurable via the LibreOncology admin-settings quest
    // (see ACCESS_MODEL sections 8 and 10).
    credits: 31667,
    // No tier: LibreOncology is a separate product, not a rung on the B4M plan
    // ladder. Omitting tier keeps it out of the cross-plan change flow
    // (change.ts rejects tier-less plans), so a B4M subscriber can't silently
    // swap into/out of it via /api/subscriptions/change against a same-tier
    // B4M plan. See SubscriptionPlanDetail.tier.
    //
    // hidden: sold via its own surface (/libreoncology/upgrade), so it must not
    // appear in the generic B4M credits/upgrade modal. Still present in
    // SUBSCRIPTION_PLANS / SUBSCRIPTION_PLANS_MAP for admin-grant + webhook
    // credit-granting.
    hidden: true,
    // [DELETION-FOOTPRINT] Launch gate: publicly purchasable only when the
    // `EnableLibreOncology` admin setting is ON (per-environment, default off).
    // Enforced generically in pages/api/subscriptions/subscribe.ts via
    // `availabilityFlag`; the upgrade page reads the same flag to show "coming
    // soon". Prevents buying into the product before its lake/courses are live.
    availabilityFlag: 'EnableLibreOncology',
    features: [
      'All disease-site courses, unlocked',
      'Full guided clinical pathways',
      'Uncapped grounded tutor \u2014 answers cited to the curated library',
      'Complete clinical reference tables (dose constraints, fractionation)',
    ],
    description: 'Full access to LibreOncology \u2014 every course, guided pathway, and the uncapped grounded tutor.',
  },
  {
    priceId: PROFESSIONAL_PRICE_ID,
    interval: SubscriptionPlanInterval.Monthly,
    name: 'Professional',
    // $30 / $0.0006 at the uniform per-credit anchor - same rate as the
    // one-time packages, so subscribers get exactly the advertised markup.
    credits: 50000,
    tier: UserSubscriptionTier.Basic,
    features: [
      'Models from OpenAI, Anthropic, Google, xAI, DeepSeek and Moonshot',
      'Credits roll over for 3 months',
      'Single API for all models',
      'Questmaster included',
    ],
    description: 'Access every major AI model through one unified interface.',
  },
  {
    ...K2_PLUS_PLAN,
    priceId: K2_PLUS_MONTHLY_PRICE_ID,
    interval: SubscriptionPlanInterval.Monthly,
  },
  {
    ...K2_PLUS_PLAN,
    priceId: K2_PLUS_YEARLY_PRICE_ID,
    interval: SubscriptionPlanInterval.Yearly,
  },
];

/**
 * Group subscription plans by interval, for the generic B4M plan UI
 * (CreditsModal). `hidden` plans (sold via their own product surface, e.g.
 * LibreOncology) are excluded so they never render in the B4M upsell modal.
 */
export const SUBSCRIPTION_PLANS_GROUPED_BY_INTERVAL = SUBSCRIPTION_PLANS.filter(plan => !plan.hidden).reduce(
  (acc, plan) => {
    if (!acc[plan.interval]) {
      acc[plan.interval] = [];
    }
    acc[plan.interval].push(plan);
    return acc;
  },
  {} as Record<SubscriptionPlanInterval, SubscriptionPlanDetail[]>
);

/** Plans by price id. A plan whose price is unset is left out, so an empty id matches nothing. */
export const SUBSCRIPTION_PLANS_MAP = SUBSCRIPTION_PLANS.filter(plan => plan.priceId).reduce(
  (acc, plan) => {
    acc[plan.priceId] = plan;
    return acc;
  },
  {} as Record<string, SubscriptionPlanDetail>
);

/**
 * The Team (org seat) plan, as the tier and plan resolvers see it. Kept out of SUBSCRIPTION_PLANS
 * because that list drives the individual checkout, plan-change and credit-granting flows, which
 * Team billing does not go through. Seat members reach it via getActiveSubscriptionsForUser.
 */
export const TEAM_PLAN: Pick<SubscriptionPlanDetail, 'priceId' | 'name' | 'interval' | 'tier'> = {
  priceId: ORGANIZATION_SUBSCRIPTION_PRICE_ID,
  name: 'Team',
  interval: SubscriptionPlanInterval.Monthly,
  tier: UserSubscriptionTier.Pro,
};

/**
 * The individual plan checkout sells under `priceId`. The subscribe route and the invoice credit grant
 * both resolve through this, and the admin checkout catalog test asserts every listed plan does too.
 * An empty id finds nothing, so it can never match a plan whose price is unset.
 */
export const findSubscriptionPlan = (priceId: string): SubscriptionPlanDetail | undefined =>
  priceId ? SUBSCRIPTION_PLANS.find(plan => plan.priceId === priceId) : undefined;

/** Whether `priceId` is the Team seat price the org subscribe route accepts. */
export const isTeamPlanPriceId = (priceId: string): boolean => priceId === TEAM_PLAN.priceId;
