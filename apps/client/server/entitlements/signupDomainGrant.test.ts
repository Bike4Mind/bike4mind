import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '@bike4mind/observability';

const {
  creditLotRepository,
  mockAddTagsToUser,
  mockClaimFreeCreditGrant,
  mockFindUserById,
  mockUserUpdate,
  grantPackages,
} = vi.hoisted(() => ({
  mockUserUpdate: vi.fn(),
  grantPackages: { findById: vi.fn(), reserveRedemption: vi.fn(), releaseRedemption: vi.fn() },
  creditLotRepository: { id: 'lots' },
  mockAddTagsToUser: vi.fn(),
  mockClaimFreeCreditGrant: vi.fn(),
  mockFindUserById: vi.fn(),
}));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  creditLotRepository,
  creditTransactionRepository: {},
  grantPackageRepository: grantPackages,
  organizationRepository: {},
  userRepository: {
    addTagsToUser: (...a: unknown[]) => mockAddTagsToUser(...a),
    update: (...a: unknown[]) => mockUserUpdate(...a),
    claimFreeCreditGrant: (...a: unknown[]) => mockClaimFreeCreditGrant(...a),
    findById: (...a: unknown[]) => mockFindUserById(...a),
  },
}));

const mockAddCredits = vi.fn();
/** A credit write that lands in full, answering as addCreditsWithLedgerRow does. */
const landing =
  (currentCredits: number) =>
  async ({ credits }: { credits: number }) => ({ creditHolder: { currentCredits }, creditsAdded: credits });
const mockApplyPartnerRuleMembership = vi.fn();
vi.mock('@bike4mind/services', () => ({
  creditService: { addCreditsWithLedgerRow: (...a: unknown[]) => mockAddCredits(...a) },
  organizationService: { applyPartnerRuleMembership: (...a: unknown[]) => mockApplyPartnerRuleMembership(...a) },
}));

const mockPartnerGrant = vi.fn();
vi.mock('@bike4mind/server-utils/entitlements/partnerRules', () => ({
  partnerSignupGrantForEmail: (...a: unknown[]) => mockPartnerGrant(...a),
}));

const mockGrantSubscription = vi.fn();
vi.mock('@server/subscriptions/grantIndividualAdminSubscription', () => ({
  grantIndividualAdminSubscription: (...a: unknown[]) => mockGrantSubscription(...a),
}));

const mockEntitlementsForEmail = vi.fn();
const mockSignupCreditsForKeys = vi.fn();
vi.mock('@bike4mind/server-utils/lib/entitlements/registry', () => ({
  entitlementsForEmail: (...a: unknown[]) => mockEntitlementsForEmail(...a),
  signupCreditsForKeys: (...a: unknown[]) => mockSignupCreditsForKeys(...a),
}));

const mockPushInvalidation = vi.fn();
const mockPushSubscriptionsInvalidation = vi.fn();
vi.mock('@server/entitlements/invalidate', () => ({
  pushEntitlementInvalidation: (...a: unknown[]) => mockPushInvalidation(...a),
  pushSubscriptionsInvalidation: (...a: unknown[]) => mockPushSubscriptionsInvalidation(...a),
}));

const mockNotifyRaised = vi.fn();
const mockNotifyAtCapacity = vi.fn();
vi.mock('@server/organizations/notifySeatCeilingRaised', () => ({
  notifySeatCeilingRaised: (...a: unknown[]) => mockNotifyRaised(...a),
  notifyPartnerSignupBlockedAtCapacity: (...a: unknown[]) => mockNotifyAtCapacity(...a),
}));

const { premiumPartnerSignupHooks } = vi.hoisted(() => ({
  premiumPartnerSignupHooks: [] as { name: string; run: (context: unknown) => Promise<void> }[],
}));
vi.mock('@server/premium-generated/premiumPartnerSignupHooks.generated', () => ({ premiumPartnerSignupHooks }));

const mockApplyOrgDomainMembership = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ joined: false, reason: 'no-claim' }))
);
vi.mock('@server/organizations/orgDomainClaims', () => ({
  applyOrgDomainMembership: (...a: unknown[]) => mockApplyOrgDomainMembership(...a),
}));

import { applySignupDomainGrant } from './signupDomainGrant';

const makeLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });
const run = (logger = makeLogger()) =>
  applySignupDomainGrant({
    userId: 'user-1',
    email: 'dee@partner.example',
    trigger: 'oauth-signup',
    // Only info/warn/error are called.
    logger: logger as unknown as Logger,
  });

describe('applySignupDomainGrant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPartnerGrant.mockResolvedValue({
      matched: true,
      ruleId: 'rule-1',
      domain: 'partner.example',
      entitlements: new Set(['acme:pro']),
      signupCredits: 1000,
      organizationId: 'org-1',
      tags: ['Partner', 'cohort-a'],
    });
    mockAddTagsToUser.mockResolvedValue(undefined);
    mockClaimFreeCreditGrant.mockResolvedValue(true);
    mockFindUserById.mockResolvedValue({ id: 'user-1' });
    mockGrantSubscription.mockResolvedValue({ status: 'granted', credits: 3000, currentCredits: 4100 });
    premiumPartnerSignupHooks.length = 0;
    mockAddCredits.mockImplementation(landing(1100));
    mockApplyPartnerRuleMembership.mockResolvedValue({ added: true, reason: 'added' });
    mockEntitlementsForEmail.mockReturnValue(new Set());
    mockSignupCreditsForKeys.mockReturnValue(0);
  });

  it('reports the credits that landed when the balance cap clamped the rule credits', async () => {
    mockAddCredits.mockResolvedValue({ creditHolder: { currentCredits: 1_666_667 }, creditsAdded: 40 });

    const result = await run();

    expect(result).toMatchObject({ creditsGranted: 40, currentCredits: 1_666_667 });
  });

  it('grants the rule credits under the stable id, adds the org membership, and wakes the entitlement cache', async () => {
    const result = await run();

    expect(result).toEqual({
      creditsGranted: 1000,
      currentCredits: 1100,
      joinedOrganizationId: 'org-1',
      tagsApplied: ['Partner', 'cohort-a'],
      subscriptionCreditsGranted: 0,
      subscriptionGranted: false,
      packageRefusal: null,
    });
    expect(mockAddCredits).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: 'user-1',
        credits: 1000,
        transactionId: 'domain-grant-credits:user-1',
        reason: 'domain-grant signup credits',
        description: 'Signup credits from an email-domain grant',
      }),
      expect.objectContaining({ db: expect.objectContaining({ creditLots: creditLotRepository }) })
    );
    expect(mockApplyPartnerRuleMembership).toHaveBeenCalledWith(
      { userId: 'user-1', organizationId: 'org-1' },
      expect.anything()
    );
    expect(mockPushInvalidation).toHaveBeenCalledWith('user-1', expect.anything());
    expect(mockEntitlementsForEmail).not.toHaveBeenCalled();
  });

  it('falls back to the env registry when no DB rule matches, with no org membership', async () => {
    mockPartnerGrant.mockResolvedValue({
      matched: false,
      entitlements: new Set(),
      signupCredits: 0,
      organizationId: null,
      tags: [],
    });
    mockEntitlementsForEmail.mockReturnValue(new Set(['acme:pro']));
    mockSignupCreditsForKeys.mockReturnValue(250);

    const result = await run();

    expect(result).toEqual({
      creditsGranted: 250,
      currentCredits: 1100,
      joinedOrganizationId: null,
      tagsApplied: [],
      subscriptionCreditsGranted: 0,
      subscriptionGranted: false,
      packageRefusal: null,
    });
    expect(mockApplyPartnerRuleMembership).not.toHaveBeenCalled();
    expect(mockAddTagsToUser).not.toHaveBeenCalled();
  });

  it('merges the matched rule tags into the user', async () => {
    await run();

    expect(mockAddTagsToUser).toHaveBeenCalledWith('user-1', ['Partner', 'cohort-a']);
  });

  it('skips the tag write when the matched rule has no tags', async () => {
    mockPartnerGrant.mockResolvedValue({
      matched: true,
      entitlements: new Set(['acme:pro']),
      signupCredits: 1000,
      organizationId: null,
      tags: [],
    });

    await run();

    expect(mockAddTagsToUser).not.toHaveBeenCalled();
  });

  it('wakes the entitlement cache when only tags were applied', async () => {
    mockPartnerGrant.mockResolvedValue({
      matched: true,
      entitlements: new Set(),
      signupCredits: 0,
      organizationId: null,
      tags: ['Partner'],
    });

    await run();

    expect(mockPushInvalidation).toHaveBeenCalledWith('user-1', expect.anything());
  });

  it('wakes the entitlement cache when only the org membership was applied', async () => {
    mockPartnerGrant.mockResolvedValue({
      matched: true,
      entitlements: new Set(),
      signupCredits: 0,
      organizationId: 'org-1',
      tags: [],
    });

    await run();

    expect(mockPushInvalidation).toHaveBeenCalledWith('user-1', expect.anything());
  });

  it('re-applies the same tags on a second run (the repository merge keeps it idempotent)', async () => {
    await run();
    await run();

    expect(mockAddTagsToUser).toHaveBeenCalledTimes(2);
    expect(mockAddTagsToUser).toHaveBeenNthCalledWith(2, 'user-1', ['Partner', 'cohort-a']);
  });

  it('logs and still applies credits and membership when the tag write fails', async () => {
    mockAddTagsToUser.mockRejectedValue(new Error('user store down'));
    const logger = makeLogger();

    const result = await run(logger);

    expect(result).toEqual({
      creditsGranted: 1000,
      currentCredits: 1100,
      joinedOrganizationId: 'org-1',
      tagsApplied: [],
      subscriptionCreditsGranted: 0,
      subscriptionGranted: false,
      packageRefusal: null,
    });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('user-1'), expect.any(Error));
  });

  it('honours a matched rule with 0 credits without falling through to the env amount', async () => {
    mockPartnerGrant.mockResolvedValue({
      matched: true,
      ruleId: 'rule-1',
      domain: 'partner.example',
      entitlements: new Set(['acme:pro']),
      signupCredits: 0,
      organizationId: null,
      tags: [],
    });

    const result = await run();

    expect(result.creditsGranted).toBe(0);
    expect(mockAddCredits).not.toHaveBeenCalled();
    expect(mockSignupCreditsForKeys).not.toHaveBeenCalled();
  });

  it('alerts on a seat-ceiling raise with the caller trigger', async () => {
    mockApplyPartnerRuleMembership.mockResolvedValue({
      added: true,
      reason: 'added-seat-raised',
      previousSeats: 5,
      newSeats: 6,
    });

    await run();

    expect(mockNotifyRaised).toHaveBeenCalledWith(
      { organizationId: 'org-1', userId: 'user-1', previousSeats: 5, newSeats: 6, trigger: 'oauth-signup' },
      expect.anything()
    );
  });

  it('alerts when the org is at capacity and reports no join', async () => {
    mockApplyPartnerRuleMembership.mockResolvedValue({ added: false, reason: 'at-capacity', seats: 10 });

    const result = await run();

    expect(result.joinedOrganizationId).toBeNull();
    expect(mockNotifyAtCapacity).toHaveBeenCalledWith(
      { organizationId: 'org-1', userId: 'user-1', seats: 10, trigger: 'oauth-signup' },
      expect.anything()
    );
  });

  it('logs and still applies membership when the credit grant fails', async () => {
    mockAddCredits.mockRejectedValue(new Error('ledger down'));
    const logger = makeLogger();

    const result = await run(logger);

    expect(result).toEqual({
      creditsGranted: 0,
      currentCredits: null,
      joinedOrganizationId: 'org-1',
      tagsApplied: ['Partner', 'cohort-a'],
      subscriptionCreditsGranted: 0,
      subscriptionGranted: false,
      packageRefusal: null,
    });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('user-1'), expect.any(Error));
  });

  it('never throws when the membership write fails', async () => {
    mockApplyPartnerRuleMembership.mockRejectedValue(new Error('org store down'));
    const logger = makeLogger();

    const result = await run(logger);

    expect(result).toEqual({
      creditsGranted: 1000,
      currentCredits: 1100,
      joinedOrganizationId: null,
      tagsApplied: ['Partner', 'cohort-a'],
      subscriptionCreditsGranted: 0,
      subscriptionGranted: false,
      packageRefusal: null,
    });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('user-1'), expect.any(Error));
  });

  it('grants nothing and never throws when the rule lookup fails', async () => {
    mockPartnerGrant.mockRejectedValue(new Error('rules down'));
    const logger = makeLogger();

    const result = await run(logger);

    expect(result).toEqual({
      creditsGranted: 0,
      currentCredits: null,
      joinedOrganizationId: null,
      tagsApplied: [],
      subscriptionCreditsGranted: 0,
      subscriptionGranted: false,
      packageRefusal: null,
    });
    expect(mockAddCredits).not.toHaveBeenCalled();
    expect(mockAddTagsToUser).not.toHaveBeenCalled();
    expect(mockPushInvalidation).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('user-1'), expect.any(Error));
  });

  describe('one free-credit grant per canonical inbox', () => {
    it('claims the inbox before crediting', async () => {
      await run();

      expect(mockClaimFreeCreditGrant).toHaveBeenCalledWith('user-1');
      expect(mockClaimFreeCreditGrant.mock.invocationCallOrder[0]).toBeLessThan(
        mockAddCredits.mock.invocationCallOrder[0]
      );
    });

    it('withholds the credits when another account already holds the claim', async () => {
      mockClaimFreeCreditGrant.mockResolvedValue(false);
      const logger = makeLogger();

      const result = await run(logger);

      expect(mockAddCredits).not.toHaveBeenCalled();
      expect(result.creditsGranted).toBe(0);
      expect(result.currentCredits).toBeNull();
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('withheld'));
      expect(logger.error).not.toHaveBeenCalled();
    });

    // The claim sits after the DB-rule/env-registry branch, so it must gate both. Without this,
    // claiming only on the matched-rule branch passes every other test in the suite.
    it('withholds env-registry credits too, not only a matched DB rule', async () => {
      mockPartnerGrant.mockResolvedValue({
        matched: false,
        entitlements: new Set(),
        signupCredits: 0,
        organizationId: null,
        tags: [],
      });
      mockEntitlementsForEmail.mockReturnValue(new Set(['acme:pro']));
      mockSignupCreditsForKeys.mockReturnValue(250);
      mockClaimFreeCreditGrant.mockResolvedValue(false);
      const logger = makeLogger();

      const result = await run(logger);

      expect(mockClaimFreeCreditGrant).toHaveBeenCalledWith('user-1');
      expect(mockAddCredits).not.toHaveBeenCalled();
      expect(result.creditsGranted).toBe(0);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('withheld'));
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('still applies membership, tags and the subscription when the credits are withheld', async () => {
      mockClaimFreeCreditGrant.mockResolvedValue(false);
      mockPartnerGrant.mockResolvedValue({
        matched: true,
        ruleId: 'rule-1',
        domain: 'partner.example',
        entitlements: new Set(['acme:pro']),
        signupCredits: 1000,
        organizationId: 'org-1',
        tags: ['Partner', 'cohort-a'],
        subscription: { priceId: 'price_pro', durationMonths: 3 },
      });

      const result = await run();

      expect(result).toEqual({
        creditsGranted: 0,
        currentCredits: 4100,
        joinedOrganizationId: 'org-1',
        tagsApplied: ['Partner', 'cohort-a'],
        subscriptionCreditsGranted: 3000,
        subscriptionGranted: true,
        packageRefusal: null,
      });
      expect(mockPushInvalidation).toHaveBeenCalledWith('user-1', expect.anything());
    });

    it('withholds the credits and never spends the inbox claim for a blocked signup grant', async () => {
      mockFindUserById.mockResolvedValue({ id: 'user-1', signupGrant: { blocked: { at: new Date() } } });

      const result = await run();

      expect(mockClaimFreeCreditGrant).not.toHaveBeenCalled();
      expect(mockAddCredits).not.toHaveBeenCalled();
      expect(result.creditsGranted).toBe(0);
    });

    it('still applies membership and tags when a blocked signup grant withholds the credits', async () => {
      mockFindUserById.mockResolvedValue({ id: 'user-1', signupGrant: { blocked: { at: new Date() } } });

      const result = await run();

      expect(result).toMatchObject({
        creditsGranted: 0,
        joinedOrganizationId: 'org-1',
        tagsApplied: ['Partner', 'cohort-a'],
      });
    });

    it('treats a withheld grant as a normal outcome, so the partner hooks still run', async () => {
      const mockHook = vi.fn().mockResolvedValue(undefined);
      premiumPartnerSignupHooks.push({ name: 'overlay-grant', run: mockHook });
      mockClaimFreeCreditGrant.mockResolvedValue(false);
      const logger = makeLogger();

      await run(logger);

      expect(mockHook).toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('does not spend the claim on a matched rule worth 0 credits', async () => {
      mockPartnerGrant.mockResolvedValue({
        matched: true,
        ruleId: 'rule-1',
        domain: 'partner.example',
        entitlements: new Set(['acme:pro']),
        signupCredits: 0,
        organizationId: null,
        tags: [],
      });

      await run();

      expect(mockClaimFreeCreditGrant).not.toHaveBeenCalled();
      expect(mockAddCredits).not.toHaveBeenCalled();
    });

    it('logs and applies membership when the claim store is down', async () => {
      mockClaimFreeCreditGrant.mockRejectedValue(new Error('claim store down'));
      const logger = makeLogger();

      const result = await run(logger);

      expect(mockAddCredits).not.toHaveBeenCalled();
      expect(result.creditsGranted).toBe(0);
      expect(result.joinedOrganizationId).toBe('org-1');
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('user-1'), expect.any(Error));
    });
  });

  describe('partner-rule subscription', () => {
    const subscriptionGrant = {
      matched: true,
      entitlements: new Set<string>(),
      signupCredits: 0,
      organizationId: null,
      tags: [],
      ruleId: 'rule-1',
      domain: 'partner.example',
      subscription: { priceId: 'price_pro', durationMonths: 3 },
    };

    it('grants the rule subscription through the admin-grant path and wakes the entitlement cache', async () => {
      mockPartnerGrant.mockResolvedValue(subscriptionGrant);

      const result = await run();

      expect(result.subscriptionGranted).toBe(true);
      expect(mockGrantSubscription).toHaveBeenCalledWith({
        userId: 'user-1',
        priceId: 'price_pro',
        durationMonths: 3,
        grantedBy: 'partner-rule:rule-1',
        grantedReason: 'partner signup rule partner.example',
        skipIfAnyActiveIndividual: true,
        subscriptionId: 'partner_grant_rule-1_user-1',
        onBalanceCapExceeded: 'clamp',
      });
      expect(mockPushInvalidation).toHaveBeenCalledWith('user-1', expect.anything());
      expect(mockPushSubscriptionsInvalidation).toHaveBeenCalledWith('user-1', expect.anything());
    });

    it('reports subscription credits separately from the domain credits', async () => {
      mockPartnerGrant.mockResolvedValue({ ...subscriptionGrant, signupCredits: 1000 });

      const result = await run();

      expect(result.creditsGranted).toBe(1000);
      expect(result.subscriptionCreditsGranted).toBe(3000);
      expect(result.currentCredits).toBe(4100);
    });

    it('reports the subscription credits that landed when the balance cap clamped the grant', async () => {
      mockPartnerGrant.mockResolvedValue(subscriptionGrant);
      mockGrantSubscription.mockResolvedValue({ status: 'granted', credits: 25, currentCredits: 1_666_667 });

      const result = await run();

      expect(result.subscriptionCreditsGranted).toBe(25);
      expect(result.currentCredits).toBe(1_666_667);
    });

    it('logs a neutral line when the rule subscription was already granted', async () => {
      mockPartnerGrant.mockResolvedValue(subscriptionGrant);
      mockGrantSubscription.mockResolvedValue({ status: 'already_granted' });
      const logger = makeLogger();

      const result = await run(logger);

      expect(result.subscriptionGranted).toBe(false);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('already granted'));
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('skips the grant when the rule has no subscription', async () => {
      mockPartnerGrant.mockResolvedValue({ ...subscriptionGrant, subscription: null });

      const result = await run();

      expect(result.subscriptionGranted).toBe(false);
      expect(mockGrantSubscription).not.toHaveBeenCalled();
    });

    it('treats an already-active subscription as a normal outcome, not an error', async () => {
      mockPartnerGrant.mockResolvedValue(subscriptionGrant);
      mockGrantSubscription.mockResolvedValue({ status: 'already_active' });
      const logger = makeLogger();

      const result = await run(logger);

      expect(result.subscriptionGranted).toBe(false);
      expect(result.creditsGranted).toBe(0);
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('already has an active individual'));
      expect(mockPushSubscriptionsInvalidation).not.toHaveBeenCalled();
    });

    it('warns when the rule references a plan that no longer exists', async () => {
      mockPartnerGrant.mockResolvedValue(subscriptionGrant);
      mockGrantSubscription.mockResolvedValue({ status: 'unknown_plan' });
      const logger = makeLogger();

      const result = await run(logger);

      expect(result.subscriptionGranted).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unknown plan price_pro'));
    });

    it('logs and still applies credits, membership and tags when the subscription grant throws', async () => {
      mockPartnerGrant.mockResolvedValue({
        ...subscriptionGrant,
        signupCredits: 1000,
        organizationId: 'org-1',
        tags: ['Partner'],
      });
      mockGrantSubscription.mockRejectedValue(new Error('subscription store down'));
      const logger = makeLogger();

      const result = await run(logger);

      expect(result).toEqual({
        creditsGranted: 1000,
        currentCredits: 1100,
        joinedOrganizationId: 'org-1',
        tagsApplied: ['Partner'],
        subscriptionCreditsGranted: 0,
        subscriptionGranted: false,
        packageRefusal: null,
      });
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('rule-1'), expect.any(Error));
    });
  });

  describe('partner signup hooks', () => {
    const mockHook = vi.fn();
    beforeEach(() => {
      mockHook.mockResolvedValue(undefined);
      premiumPartnerSignupHooks.push({ name: 'overlay-grant', run: mockHook });
    });

    it('runs with the matched rule after the core grant, before the entitlement wake-up', async () => {
      await run();

      expect(mockHook).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          rule: { id: 'rule-1', domain: 'partner.example', organizationId: 'org-1' },
          joinedOrganizationId: 'org-1',
          trigger: 'oauth-signup',
        })
      );
      expect(mockHook.mock.invocationCallOrder[0]).toBeGreaterThan(mockAddCredits.mock.invocationCallOrder[0]);
      expect(mockHook.mock.invocationCallOrder[0]).toBeGreaterThan(
        mockApplyPartnerRuleMembership.mock.invocationCallOrder[0]
      );
      expect(mockHook.mock.invocationCallOrder[0]).toBeLessThan(mockPushInvalidation.mock.invocationCallOrder[0]);
    });

    it('runs for a matched rule even when the org is at capacity', async () => {
      mockApplyPartnerRuleMembership.mockResolvedValue({ added: false, reason: 'at-capacity', seats: 10 });

      await run();

      expect(mockHook).toHaveBeenCalledTimes(1);
      expect(mockHook).toHaveBeenCalledWith(expect.objectContaining({ joinedOrganizationId: null }));
    });

    it('does not run when only the env registry matched', async () => {
      mockPartnerGrant.mockResolvedValue({
        matched: false,
        entitlements: new Set(),
        signupCredits: 0,
        organizationId: null,
      });
      mockEntitlementsForEmail.mockReturnValue(new Set(['acme:pro']));
      mockSignupCreditsForKeys.mockReturnValue(250);

      await run();

      expect(mockHook).not.toHaveBeenCalled();
    });

    it('does not run when the credit grant failed, and logs the skip', async () => {
      mockAddCredits.mockRejectedValue(new Error('ledger down'));
      const logger = makeLogger();

      await run(logger);

      expect(mockHook).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('rule-1'));
    });

    it('does not run when the membership write failed', async () => {
      mockApplyPartnerRuleMembership.mockRejectedValue(new Error('org store down'));

      await run();

      expect(mockHook).not.toHaveBeenCalled();
    });

    it('does not run when the rule lookup failed', async () => {
      mockPartnerGrant.mockRejectedValue(new Error('rules down'));

      await run();

      expect(mockHook).not.toHaveBeenCalled();
    });

    it('logs a throwing hook and still returns the core grant result', async () => {
      mockHook.mockRejectedValue(new Error('overlay down'));
      const logger = makeLogger();

      const result = await run(logger);

      expect(result).toEqual({
        creditsGranted: 1000,
        currentCredits: 1100,
        joinedOrganizationId: 'org-1',
        tagsApplied: ['Partner', 'cohort-a'],
        subscriptionCreditsGranted: 0,
        subscriptionGranted: false,
        packageRefusal: null,
      });
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('overlay-grant'), expect.any(Error));
      expect(mockPushInvalidation).toHaveBeenCalledWith('user-1', expect.anything());
    });
  });
});

describe('applySignupDomainGrant - rule linked to a grant package', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPartnerGrant.mockResolvedValue({
      matched: true,
      ruleId: 'rule-1',
      domain: 'partner.example',
      entitlements: new Set(['acme:pro']),
      signupCredits: 1000,
      grantPackageId: 'pkg-1',
      organizationId: 'org-1',
      tags: [],
      subscription: { priceId: 'price_pro', durationMonths: 1 },
    });
    premiumPartnerSignupHooks.length = 0;
    mockClaimFreeCreditGrant.mockResolvedValue(true);
    mockGrantSubscription.mockResolvedValue({ status: 'granted', credits: 3000, currentCredits: 3000 });
    mockAddCredits.mockImplementation(landing(100));
    mockApplyPartnerRuleMembership.mockResolvedValue({ added: true, reason: 'added' });
    grantPackages.findById.mockResolvedValue({ id: 'pkg-1', credits: 100, active: true });
    grantPackages.releaseRedemption.mockResolvedValue(undefined);
  });

  it('grants the package credits instead of the rule amount', async () => {
    grantPackages.reserveRedemption.mockResolvedValue({ outcome: 'reserved', release: vi.fn() });
    const result = await run();
    expect(result.creditsGranted).toBe(100);
    expect(grantPackages.reserveRedemption).toHaveBeenCalledWith('pkg-1', 'user-1');
    expect(mockAddCredits).toHaveBeenCalledWith(expect.objectContaining({ credits: 100 }), expect.anything());
  });

  it('stamps the package on the user once the credits are granted', async () => {
    grantPackages.reserveRedemption.mockResolvedValue({ outcome: 'reserved', release: vi.fn() });
    await run();
    expect(mockUserUpdate).toHaveBeenCalledWith({ id: 'user-1', grantPackageId: 'pkg-1' });
  });

  it('does not stamp the package when a cap refused the redemption', async () => {
    grantPackages.reserveRedemption.mockResolvedValue({ outcome: 'refused', reason: 'daily_cap' });
    await run();
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  it('keeps the grant when the package stamp write fails', async () => {
    grantPackages.reserveRedemption.mockResolvedValue({ outcome: 'reserved', release: vi.fn() });
    mockUserUpdate.mockRejectedValueOnce(new Error('db down'));
    const result = await run();
    expect(result.creditsGranted).toBe(100);
  });

  it('withholds only the credits at the cap: membership, subscription and hooks still apply', async () => {
    grantPackages.reserveRedemption.mockResolvedValue({ outcome: 'refused', reason: 'total_cap' });
    const hook = vi.fn().mockResolvedValue(undefined);
    premiumPartnerSignupHooks.push({ name: 'test-hook', run: hook });
    const logger = makeLogger();
    const result = await run(logger);
    expect(result.creditsGranted).toBe(0);
    expect(result.joinedOrganizationId).toBe('org-1');
    expect(result.subscriptionGranted).toBe(true);
    expect(mockAddCredits).not.toHaveBeenCalled();
    expect(hook).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('refused the redemption (total_cap)'));
  });

  it('grants again on a re-verify of the same account under the same stable transaction id', async () => {
    grantPackages.reserveRedemption.mockResolvedValue({ outcome: 'already', release: vi.fn() });
    const result = await run();
    expect(result.creditsGranted).toBe(100);
    expect(mockAddCredits).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: 'domain-grant-credits:user-1' }),
      expect.anything()
    );
  });

  it('releases the redemption when the credit grant fails', async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    grantPackages.reserveRedemption.mockResolvedValue({ outcome: 'reserved', release });
    mockAddCredits.mockRejectedValue(new Error('ledger down'));
    const result = await run();
    expect(result.creditsGranted).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(result.joinedOrganizationId).toBe('org-1');
  });

  it('keeps an earlier redemption when a re-verify grant fails', async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    grantPackages.reserveRedemption.mockResolvedValue({ outcome: 'already', release });
    mockAddCredits.mockRejectedValue(new Error('ledger down'));
    await run();
    expect(grantPackages.releaseRedemption).not.toHaveBeenCalled();
  });

  it('withholds the credits but keeps the membership when the package is inactive or missing', async () => {
    grantPackages.findById.mockResolvedValue({ id: 'pkg-1', credits: 100, active: false });
    const result = await run();
    expect(result.creditsGranted).toBe(0);
    expect(grantPackages.reserveRedemption).not.toHaveBeenCalled();
    expect(mockAddCredits).not.toHaveBeenCalled();
    expect(result.joinedOrganizationId).toBe('org-1');
    expect(result.packageRefusal).toBe('inactive');

    grantPackages.findById.mockResolvedValue(null);
    const missing = await run();
    expect(missing.creditsGranted).toBe(0);
    expect(missing.packageRefusal).toBe('missing');
  });

  it('refuses an expired package explicitly, withholding only the credits', async () => {
    grantPackages.findById.mockResolvedValue({
      id: 'pkg-1',
      credits: 100,
      active: true,
      expiresAt: new Date(Date.now() - 1000),
    });
    const result = await run();
    expect(result.packageRefusal).toBe('expired');
    expect(result.creditsGranted).toBe(0);
    expect(grantPackages.reserveRedemption).not.toHaveBeenCalled();
    expect(mockAddCredits).not.toHaveBeenCalled();
    expect(result.joinedOrganizationId).toBe('org-1');
  });

  it('reports a cap refusal from the reservation as the package refusal', async () => {
    grantPackages.reserveRedemption.mockResolvedValue({ outcome: 'refused', reason: 'daily_cap' });
    const result = await run();
    expect(result.packageRefusal).toBe('daily_cap');
    expect(result.creditsGranted).toBe(0);
  });

  it('reports no refusal when the package pays out', async () => {
    grantPackages.reserveRedemption.mockResolvedValue({ outcome: 'reserved', release: vi.fn() });
    expect((await run()).packageRefusal).toBeNull();
  });
});

describe('applySignupDomainGrant - org domain auto-join', () => {
  const noPartnerRule = { matched: false };
  const nullOrgPartnerRule = {
    matched: true,
    ruleId: 'rule-2',
    domain: 'partner.example',
    entitlements: new Set<string>(),
    signupCredits: 0,
    organizationId: null,
    tags: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    premiumPartnerSignupHooks.length = 0;
    mockEntitlementsForEmail.mockReturnValue(new Set());
    mockSignupCreditsForKeys.mockReturnValue(0);
    mockApplyOrgDomainMembership.mockResolvedValue({ joined: true, organizationId: 'domain-org' });
  });

  it('joins the claim org when no partner rule matched, and wakes the entitlement cache', async () => {
    mockPartnerGrant.mockResolvedValue(noPartnerRule);

    const result = await run();

    expect(mockApplyOrgDomainMembership).toHaveBeenCalledWith('user-1', 'dee@partner.example');
    expect(result.joinedOrganizationId).toBe('domain-org');
    expect(mockPushInvalidation).toHaveBeenCalledWith('user-1', expect.anything());
  });

  it('still joins when the partner rule routes to no org, without handing that org to partner hooks', async () => {
    mockPartnerGrant.mockResolvedValue(nullOrgPartnerRule);
    const hook = vi.fn().mockResolvedValue(undefined);
    premiumPartnerSignupHooks.push({ name: 'h', run: hook });

    const result = await run();

    expect(result.joinedOrganizationId).toBe('domain-org');
    expect(mockApplyPartnerRuleMembership).not.toHaveBeenCalled();
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ joinedOrganizationId: null }));
  });

  it('never runs when a partner rule routes the domain into an org (partner precedence)', async () => {
    mockPartnerGrant.mockResolvedValue({ ...nullOrgPartnerRule, organizationId: 'partner-org' });
    mockApplyPartnerRuleMembership.mockResolvedValue({ added: true, reason: 'added' });

    const result = await run();

    expect(mockApplyOrgDomainMembership).not.toHaveBeenCalled();
    expect(result.joinedOrganizationId).toBe('partner-org');
  });

  it('reports no join when the org is full, and logs it', async () => {
    mockPartnerGrant.mockResolvedValue(noPartnerRule);
    mockApplyOrgDomainMembership.mockResolvedValue({
      joined: false,
      reason: 'at-capacity',
      organizationId: 'domain-org',
      seats: 3,
    });
    const logger = makeLogger();

    const result = await run(logger);

    expect(result.joinedOrganizationId).toBeNull();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('at capacity'));
    expect(mockPushInvalidation).not.toHaveBeenCalled();
  });

  it('never throws when the join fails', async () => {
    mockPartnerGrant.mockResolvedValue(noPartnerRule);
    mockApplyOrgDomainMembership.mockRejectedValue(new Error('db down'));
    const logger = makeLogger();

    const result = await run(logger);

    expect(result.joinedOrganizationId).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Org-domain join failed'), expect.any(Error));
  });
});
