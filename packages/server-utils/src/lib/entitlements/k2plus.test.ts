import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../premium-generated/premiumEntitlementGrants.generated', () => ({ premiumEntitlementGrants: {} }));

const PRICE_VARS = ['MONTHLY_TEST', 'MONTHLY_PROD', 'YEARLY_TEST', 'YEARLY_PROD'] as const;
const stubPrices = (priceFor: (name: string) => string) => {
  for (const name of PRICE_VARS) vi.stubEnv(`NEXT_PUBLIC_STRIPE_PRICE_K2PLUS_${name}`, priceFor(name));
};

const load = async () => {
  vi.resetModules();
  const [registry, plans, utils] = await Promise.all([
    import('./registry'),
    import('../userSubscriptions/constants'),
    import('../userSubscriptions/utils'),
  ]);
  return { registry, plans, utils };
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('K2 Plus', () => {
  it.each([
    ['staging', 'test'],
    ['production', 'prod'],
  ])('grants k2kanji:plus from each configured %s price only', async (stage, suffix) => {
    vi.stubEnv('NEXT_PUBLIC_SEED_STAGE_NAME', stage);
    stubPrices(name => `price_k2_${name.toLowerCase()}`);
    const { registry } = await load();

    expect(registry.K2_PLUS_MONTHLY_PRICE_ID).toBe(`price_k2_monthly_${suffix}`);
    expect(registry.K2_PLUS_YEARLY_PRICE_ID).toBe(`price_k2_yearly_${suffix}`);
    for (const priceId of [registry.K2_PLUS_MONTHLY_PRICE_ID, registry.K2_PLUS_YEARLY_PRICE_ID]) {
      expect(registry.entitlementsForPriceIds([priceId])).toEqual(new Set(['k2kanji:plus']));
    }
    const other = suffix === 'prod' ? 'test' : 'prod';
    expect(registry.entitlementsForPriceIds([`price_k2_monthly_${other}`, `price_k2_yearly_${other}`])).toEqual(
      new Set()
    );
  });

  it('keeps k2kanji:plus for a user who also holds Professional', async () => {
    const { registry, plans } = await load();
    const held = registry.resolveEntitlements({
      tags: [],
      activePriceIds: [plans.PROFESSIONAL_PRICE_ID, registry.K2_PLUS_YEARLY_PRICE_ID],
    });
    expect(held).toContain('k2kanji:plus');
    expect(held).toContain('paintbox:pro');
  });

  it('sells a monthly and a yearly plan, hidden, switched by EnableK2Plus and off the plan ladder', async () => {
    const { plans, registry } = await load();
    const rows = plans.SUBSCRIPTION_PLANS.filter(plan => plan.name === 'K2 Plus');

    expect(rows.map(plan => [plan.priceId, plan.interval])).toEqual([
      [registry.K2_PLUS_MONTHLY_PRICE_ID, 'monthly'],
      [registry.K2_PLUS_YEARLY_PRICE_ID, 'yearly'],
    ]);
    for (const plan of rows) {
      expect(plan).toMatchObject({
        hidden: true,
        availabilityFlag: 'EnableK2Plus',
        skipsCreditCooldown: true,
        overwatchProductId: 'k2kanji',
        excludedFromPaidStanding: true,
      });
      expect(plan.tier).toBeUndefined();
      // A renewal throws on a plan that grants no credits.
      expect(plan.credits).toBeGreaterThan(0);
    }
    expect(Object.values(plans.SUBSCRIPTION_PLANS_GROUPED_BY_INTERVAL).flat()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'K2 Plus' })])
    );
  });

  it('confers no paid standing, still counts as paying, and leaves Professional paid', async () => {
    const { plans, registry } = await load();
    const standing = await import('../../entitlements/paidStanding');

    for (const priceId of [registry.K2_PLUS_MONTHLY_PRICE_ID, registry.K2_PLUS_YEARLY_PRICE_ID]) {
      expect(standing.resolvePaidStanding({}, [{ priceId }])).toEqual({ holdsPaidStanding: false, subscriberKeys: [] });
      expect(standing.isPayingAccount({}, [{ priceId }])).toBe(true);
      expect(standing.holdsPaidStanding({}, [{ priceId }, { priceId: plans.PROFESSIONAL_PRICE_ID }])).toBe(true);
      // The client still refreshes its entitlements when the plan starts or ends.
      expect(standing.priceAffectsEntitlements(priceId)).toBe(true);
    }
  });

  it('is switched off by default', async () => {
    const { settingsMap } = await import('@bike4mind/common');
    expect(settingsMap.EnableK2Plus.defaultValue).toBe(false);
  });

  it('loads with its prices unset, and an empty price matches no plan and grants nothing', async () => {
    stubPrices(() => '');
    const { registry, plans, utils } = await load();

    expect(registry.K2_PLUS_MONTHLY_PRICE_ID).toBe('');
    expect(registry.entitlementsForPriceIds([''])).toEqual(new Set());
    expect(plans.findSubscriptionPlan('')).toBeUndefined();
    expect(plans.SUBSCRIPTION_PLANS_MAP['']).toBeUndefined();
    expect(utils.getSubscriptionPlanByPriceId('')).toBeUndefined();
    expect(utils.getEntitlingPlanByPriceId('')).toBeUndefined();
    // The plans that are configured still resolve.
    expect(plans.findSubscriptionPlan(plans.PROFESSIONAL_PRICE_ID)?.name).toBe('Professional');
  });
});
