import { CreditHolderType, isSpendFrozenError, monthlySpendPeriod, type ISpendFreeze } from '@bike4mind/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  deductCredits,
  userFindById,
  orgFindById,
  userIncrement,
  orgIncrement,
  pendingHolds,
  recordHold,
  claimHold,
  markSettled,
  findSettlement,
  withTransaction,
  findActiveFreeze,
  claimBudget,
  releaseClaim,
  keySpend,
} = vi.hoisted(() => ({
  deductCredits: vi.fn(),
  userFindById: vi.fn(),
  orgFindById: vi.fn(),
  userIncrement: vi.fn(),
  orgIncrement: vi.fn(),
  pendingHolds: new Map<string, unknown>(),
  recordHold: vi.fn(),
  claimHold: vi.fn(),
  markSettled: vi.fn(),
  findSettlement: vi.fn(),
  withTransaction: vi.fn(async <T>(fn: () => Promise<T>): Promise<T> => fn()),
  findActiveFreeze: vi.fn(),
  claimBudget: vi.fn(),
  releaseClaim: vi.fn(),
  keySpend: {
    userApiKeys: { findSpendState: vi.fn(), incrementSpend: vi.fn() },
    oauthGrants: {
      findSpendState: vi.fn(),
      findSpendStateById: vi.fn(),
      incrementMonthlySpend: vi.fn(),
      incrementMonthlySpendById: vi.fn(),
    },
  },
}));
vi.mock('./keySpendMeter', () => ({ keySpendMeterDb: keySpend }));

vi.mock('../utils/errors', () => ({
  BadRequestError: class BadRequestError extends Error {
    statusCode = 400;
  },
  ForbiddenError: class ForbiddenError extends Error {
    statusCode = 403;
  },
  UnauthorizedError: class UnauthorizedError extends Error {
    statusCode = 401;
  },
}));
vi.mock('@bike4mind/database', () => ({
  creditTransactionRepository: {},
  organizationRepository: { findById: orgFindById, incrementCredits: orgIncrement },
  userRepository: { findById: userFindById, incrementCredits: userIncrement },
  pendingCreditHoldRepository: { record: recordHold, claim: claimHold, markSettled, findSettlement },
  usageEventRepository: {},
  spendFreezeRepository: { findActiveForSubject: findActiveFreeze },
  withTransaction,
  warmExchangeAttribution: async () => undefined,
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: {
    findById: orgFindById,
    findMembershipOrgIds: async () => ['o1', 'org1', 'homeOrg'],
    incrementCredits: orgIncrement,
  },
}));
vi.mock('@bike4mind/database/models/billing/CompletionRunModel', () => ({
  completionRunRepository: { claimBudget, releaseClaim },
}));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({ cacheRepository: {} }));
vi.mock('@bike4mind/database/models/billing/newAccountSpendCapAdapters', () => ({
  // No samples and no settings rows: the spend cap reads defaults and never refuses here.
  newAccountSpendCapAdapters: {
    adminSettings: { findAll: async () => [], findBySettingNames: async () => [] },
    personalSpendSince: async () => [],
  },
}));
vi.mock('@bike4mind/database/models/billing/UserLimitEventModel', () => ({
  userLimitEventRepository: { record: vi.fn() },
}));
const checkDailyCap = vi.hoisted(() => vi.fn());
vi.mock('./freeTierDailyCapGate', () => ({ checkFreeTierDailySpendCap: checkDailyCap }));
const checkFeatureLimit = vi.hoisted(() => vi.fn());
vi.mock('./freeTierFeatureDailyLimit', () => ({ checkFreeTierFeatureDailyLimit: checkFeatureLimit }));
vi.mock('@bike4mind/services', async () => {
  const creditService = await vi.importActual<typeof import('@bike4mind/services/creditService')>(
    '@bike4mind/services/creditService'
  );
  const services = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
  return {
    organizationService: { isCurrentOrgMember: services.organizationService.isCurrentOrgMember },
    creditService: { ...creditService, deductCreditsWithOrgSupport: deductCredits },
  };
});

import {
  CREDIT_HOLD_TTL_MS,
  reserveRequestCredits,
  settleHeldCredits,
  type CreditLedgerEntry,
} from './reserveRequestCredits';

const logger = { error: vi.fn(), warn: vi.fn() };

const userReq = (apiKeyInfo?: unknown) =>
  ({ user: { id: 'u1', organizationId: null }, apiKeyInfo, logger }) as unknown as Parameters<
    typeof reserveRequestCredits
  >[0]['req'];
const ledger: CreditLedgerEntry = { type: 'sound_effects_usage', sessionId: 's1', model: 'm', source: 'api' };

afterEach(() => vi.restoreAllMocks());

describe('reserveRequestCredits', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    withTransaction.mockImplementation(async callback => {
      const snapshot = new Map(pendingHolds);
      try {
        return await callback();
      } catch (error) {
        pendingHolds.clear();
        for (const [id, hold] of snapshot) pendingHolds.set(id, hold);
        throw error;
      }
    });
    markSettled.mockImplementation(async (id: string, credits: number) => {
      const pending = pendingHolds.get(id);
      if (!pending || (typeof pending === 'object' && 'settledCredits' in pending)) return false;
      pendingHolds.set(id, { ...(pending as object), settledCredits: credits });
      return true;
    });
    findSettlement.mockImplementation(async (id: string) => {
      const pending = pendingHolds.get(id);
      return pending && typeof pending === 'object' && 'settledCredits' in pending ? pending.settledCredits : null;
    });
    userFindById.mockResolvedValue({ id: 'u1', isAdmin: false });
    let balance = 100;
    userIncrement.mockImplementation(async (_id: string, delta: number) => ({ currentCredits: (balance += delta) }));
    deductCredits.mockResolvedValue(undefined);
    pendingHolds.clear();
    let nextId = 0;
    recordHold.mockImplementation(async (hold: object, featureLabel: string, expiresAt: Date, runClaim?: object) => {
      const pending = { ...hold, id: `hold-${++nextId}`, featureLabel, expiresAt, ...(runClaim && { runClaim }) };
      pendingHolds.set(pending.id, pending);
      return pending;
    });
    claimHold.mockImplementation(async (id: string) => {
      const pending = pendingHolds.get(id) ?? null;
      if (pending && typeof pending === 'object' && 'settledCredits' in pending) return null;
      pendingHolds.delete(id);
      return pending;
    });
  });

  it.each([true, false])(
    'refuses a moderated user before touching any balance (enforceCredits %s)',
    async enforceCredits => {
      const req = {
        ...userReq(),
        user: { id: 'u1', organizationId: null, isModerated: true },
      } as unknown as Parameters<typeof reserveRequestCredits>[0]['req'];

      await expect(
        reserveRequestCredits({ req, requiredCredits: 5, enforceCredits, featureLabel: 'embeddings' })
      ).rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining('AI features are disabled') });
      expect(userIncrement).not.toHaveBeenCalled();
      expect(recordHold).not.toHaveBeenCalled();
    }
  );

  it('refuses a capped free-tier user before reserving anything', async () => {
    const capError = new Error('Daily free-tier credit limit reached.');
    checkDailyCap.mockRejectedValueOnce(capError);
    const req = userReq();

    await expect(
      reserveRequestCredits({ req, requiredCredits: 5, enforceCredits: true, featureLabel: 'embeddings' })
    ).rejects.toBe(capError);
    expect(checkDailyCap).toHaveBeenCalledWith(expect.objectContaining({ user: req.user }));
    expect(userIncrement).not.toHaveBeenCalled();
    expect(recordHold).not.toHaveBeenCalled();
  });

  it('refuses a request over the daily limit of its feature before reserving anything', async () => {
    const limitError = new Error('Daily free-tier image limit reached.');
    checkFeatureLimit.mockRejectedValueOnce(limitError);
    const req = userReq();
    const params = { req, requiredCredits: 5, enforceCredits: true, featureLabel: 'avatar generation' };

    await expect(reserveRequestCredits({ ...params, freeTierFeature: 'image' })).rejects.toBe(limitError);
    expect(checkFeatureLimit).toHaveBeenCalledWith(expect.objectContaining({ user: req.user, feature: 'image' }));
    expect(userIncrement).not.toHaveBeenCalled();
    expect(recordHold).not.toHaveBeenCalled();
  });

  it('checks no feature limit for work that names no feature', async () => {
    checkFeatureLimit.mockClear();
    const req = userReq();
    await reserveRequestCredits({ req, requiredCredits: 0, enforceCredits: true, featureLabel: 'embeddings' });
    expect(checkFeatureLimit).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'refuses a signup review hold before any billing (enforceCredits %s)',
    async enforceCredits => {
      const req = userReq({ keyId: 'key1', billingOwnerType: CreditHolderType.User });
      req.user = {
        ...req.user!,
        riskScore: { score: 70, signals: [], computedAt: new Date(), reviewState: 'pending' },
      };
      await expect(
        reserveRequestCredits({ req, requiredCredits: 5, enforceCredits, featureLabel: 'embeddings' })
      ).rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining('awaits review') });
      expect(checkDailyCap).not.toHaveBeenCalled();
      expect(userIncrement).not.toHaveBeenCalled();
      expect(orgIncrement).not.toHaveBeenCalled();
      expect(recordHold).not.toHaveBeenCalled();
    }
  );

  describe('spend freeze', () => {
    const freeze = (scopeType: ISpendFreeze['scopeType']) =>
      ({ scopeType, frozenAt: new Date('2026-11-16T00:00:00Z') }) as ISpendFreeze;
    const reserve = (req: ReturnType<typeof userReq>, enforceCredits: boolean, billingOrganizationId?: string | null) =>
      reserveRequestCredits({
        req,
        requiredCredits: 5,
        enforceCredits,
        featureLabel: 'embeddings',
        billingOrganizationId,
      });

    it.each([true, false])('refuses a frozen user with spend_frozen (enforceCredits %s)', async enforceCredits => {
      findActiveFreeze.mockResolvedValueOnce(freeze('User'));
      const error = await reserve(userReq(), enforceCredits).catch((err: unknown) => err);
      expect(isSpendFrozenError(error)).toBe(true);
      expect(findActiveFreeze).toHaveBeenCalledWith({ userId: 'u1', organizationId: null, apiKeyId: null });
      expect(userIncrement).not.toHaveBeenCalled();
      expect(recordHold).not.toHaveBeenCalled();
    });

    it('refuses a frozen organization', async () => {
      findActiveFreeze.mockResolvedValueOnce(freeze('Organization'));
      const error = await reserve(userReq(), false, 'org1').catch((err: unknown) => err);
      expect(isSpendFrozenError(error)).toBe(true);
      expect(findActiveFreeze).toHaveBeenCalledWith({ userId: 'u1', organizationId: 'org1', apiKeyId: null });
    });

    it('refuses a frozen API key', async () => {
      findActiveFreeze.mockResolvedValueOnce(freeze('apiKey'));
      const req = userReq({ keyId: 'key1', billingOwnerType: CreditHolderType.User });
      const error = await reserve(req, false).catch((err: unknown) => err);
      expect(isSpendFrozenError(error)).toBe(true);
      expect(findActiveFreeze).toHaveBeenCalledWith({ userId: 'u1', organizationId: null, apiKeyId: 'key1' });
    });

    it('refuses a frozen key named only for the freeze, and still bills the user', async () => {
      findActiveFreeze.mockResolvedValueOnce(freeze('apiKey'));
      const error = await reserveRequestCredits({
        req: userReq(),
        requiredCredits: 5,
        enforceCredits: true,
        featureLabel: 'transcription',
        billingOrganizationId: null,
        spendFreezeApiKey: { keyId: 'key1' },
      }).catch((err: unknown) => err);
      expect(isSpendFrozenError(error)).toBe(true);
      expect(findActiveFreeze).toHaveBeenCalledWith({ userId: 'u1', organizationId: null, apiKeyId: 'key1' });
      expect(userIncrement).not.toHaveBeenCalled();
    });

    it('checks an org-billed key with its acting user, so a frozen user cannot spend through it', async () => {
      orgFindById.mockResolvedValue({ id: 'org1', currentCredits: 100, userDetails: [], users: [{ userId: 'u1' }] });
      orgIncrement.mockResolvedValue({ currentCredits: 95 });
      const req = userReq({ keyId: 'key1', billingOwnerType: CreditHolderType.Organization, organizationId: 'org1' });
      await reserve(req, true);
      expect(findActiveFreeze).toHaveBeenCalledTimes(1);
      expect(findActiveFreeze).toHaveBeenCalledWith({ userId: 'u1', organizationId: 'org1', apiKeyId: 'key1' });
    });

    it('checks the owner of a user-billed key as the user', async () => {
      findActiveFreeze.mockResolvedValueOnce(freeze('User'));
      const req = userReq({ keyId: 'key1', billingOwnerType: CreditHolderType.User });
      const error = await reserve(req, true).catch((err: unknown) => err);
      expect(isSpendFrozenError(error)).toBe(true);
    });

    it('refuses before the free-tier daily cap is consulted', async () => {
      findActiveFreeze.mockResolvedValueOnce(freeze('User'));
      await reserve(userReq(), true).catch(() => undefined);
      expect(checkDailyCap).not.toHaveBeenCalled();
    });

    it('is checked after the AI access gate', async () => {
      const req = { ...userReq(), user: { id: 'u1', organizationId: null, isModerated: true } } as ReturnType<
        typeof userReq
      >;
      await reserve(req, true).catch(() => undefined);
      expect(findActiveFreeze).not.toHaveBeenCalled();
    });

    it('looks the freeze up once per reservation, not again inside the hold', async () => {
      await reserve(userReq(), true);
      expect(findActiveFreeze).toHaveBeenCalledTimes(1);
    });

    it('settles a reservation while the subject is frozen', async () => {
      const reservation = await reserve(userReq(), true);
      findActiveFreeze.mockResolvedValue(freeze('User'));
      expect(await reservation.settle(3, ledger)).toBe(3);
    });

    it('propagates a freeze read failure rather than allowing the spend', async () => {
      findActiveFreeze.mockRejectedValueOnce(new Error('mongo down'));
      await expect(reserve(userReq(), true)).rejects.toThrow('mongo down');
      expect(userIncrement).not.toHaveBeenCalled();
    });
  });

  it('reserves nothing and touches no balance when credits are not enforced', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 5,
      enforceCredits: false,
      featureLabel: 'embeddings',
    });

    expect(reservation).toMatchObject({ ownerId: 'u1', ownerType: CreditHolderType.User, reservedCredits: 0 });
    expect(await reservation.settle(5, ledger)).toBe(0);
    expect(userFindById).not.toHaveBeenCalled();
    expect(userIncrement).not.toHaveBeenCalled();
    expect(deductCredits).not.toHaveBeenCalled();
  });

  it('refunds the over-reservation and writes the ledger row for what was kept', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 3,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });
    expect(userIncrement).toHaveBeenLastCalledWith('u1', -3);

    expect(await reservation.settle(1, ledger)).toBe(1);

    expect(userIncrement).toHaveBeenLastCalledWith('u1', 2);
    expect(deductCredits).toHaveBeenCalledWith(
      expect.objectContaining({ credits: 1, type: 'sound_effects_usage' }),
      expect.anything(),
      // The ledger row must see the post-refund balance, not the reservation's.
      { skipBalanceUpdate: true, currentCreditHolder: { currentCredits: 99 } }
    );
  });

  it('retries the whole settlement when the partial refund fails', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 3,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });
    userIncrement.mockRejectedValueOnce(new Error('db down'));

    expect(await reservation.settle(1, ledger)).toBe(1);
    expect(markSettled).toHaveBeenCalledTimes(2);
    expect(deductCredits).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ credits: 1 }), expect.anything(), {
      skipBalanceUpdate: true,
      currentCreditHolder: { currentCredits: 99 },
    });
  });

  it('writes no ledger row when the settled charge rounds to zero, and refunds it all', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 1,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });

    expect(await reservation.settle(0, ledger)).toBe(0);
    expect(userIncrement).toHaveBeenLastCalledWith('u1', 1);
    expect(deductCredits).not.toHaveBeenCalled();
  });

  it('never keeps more than it reserved', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 2,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });

    expect(await reservation.settle(9, ledger)).toBe(2);
    expect(deductCredits).toHaveBeenCalledWith(
      expect.objectContaining({ credits: 2 }),
      expect.anything(),
      expect.anything()
    );
  });

  it('logs a failed refund with the owner instead of throwing it', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 3,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });
    userIncrement.mockRejectedValueOnce(new Error('db down'));

    await expect(reservation.refund()).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('embeddings refund failed'),
      expect.objectContaining({ ownerId: 'u1', reservedCredits: 3, error: 'db down' })
    );
  });

  it('rolls back and rejects when the reservation overdraws the pool', async () => {
    let balance = 1;
    userIncrement.mockImplementation(async (_id: string, delta: number) => ({ currentCredits: (balance += delta) }));

    await expect(
      reserveRequestCredits({ req: userReq(), requiredCredits: 3, enforceCredits: true, featureLabel: 'embeddings' })
    ).rejects.toThrow('You do not have enough credits for embeddings. You currently have 1 credits');
    expect(userIncrement).toHaveBeenLastCalledWith('u1', 3);
  });

  describe('explicit billingOrganizationId (JWT caller)', () => {
    const homeOrgReq = () =>
      ({ user: { id: 'u1', organizationId: 'homeOrg' }, logger }) as unknown as Parameters<
        typeof reserveRequestCredits
      >[0]['req'];
    const base = { requiredCredits: 5, enforceCredits: true, featureLabel: 'sound generation' };

    beforeEach(() => {
      orgFindById.mockImplementation(async (id: string) => ({
        id,
        currentCredits: 50,
        userDetails: [],
        users: [{ userId: 'u1' }],
      }));
      orgIncrement.mockResolvedValue({ currentCredits: 50 });
    });

    it('bills the explicit org instead of the home org', async () => {
      const reservation = await reserveRequestCredits({
        ...base,
        req: homeOrgReq(),
        billingOrganizationId: 'teamOrg',
      });

      expect(reservation).toMatchObject({ ownerId: 'teamOrg', ownerType: CreditHolderType.Organization });
      expect(checkDailyCap).toHaveBeenCalledWith(expect.objectContaining({ billingOrganizationId: 'teamOrg' }));
      expect(orgIncrement).toHaveBeenCalledWith('teamOrg', -5);
      expect(userIncrement).not.toHaveBeenCalled();
    });

    it('bills the user when null, even with a home-org seat', async () => {
      const reservation = await reserveRequestCredits({ ...base, req: homeOrgReq(), billingOrganizationId: null });

      expect(reservation).toMatchObject({ ownerId: 'u1', ownerType: CreditHolderType.User });
      expect(checkDailyCap).toHaveBeenCalledWith(expect.objectContaining({ billingOrganizationId: undefined }));
      expect(userIncrement).toHaveBeenCalledWith('u1', -5);
      expect(orgIncrement).not.toHaveBeenCalled();
    });

    it('keeps the home-org fallback when omitted', async () => {
      const reservation = await reserveRequestCredits({ ...base, req: homeOrgReq() });

      expect(reservation).toMatchObject({ ownerId: 'homeOrg', ownerType: CreditHolderType.Organization });
    });

    it('ignores the param for an API key, whose target is fixed', async () => {
      orgFindById.mockResolvedValue({ id: 'o1', currentCredits: 50, userDetails: [], users: [{ userId: 'u1' }] });

      const reservation = await reserveRequestCredits({
        ...base,
        req: userReq({ billingOwnerType: CreditHolderType.Organization, organizationId: 'o1' }),
        billingOrganizationId: 'teamOrg',
      });

      expect(reservation).toMatchObject({ ownerId: 'o1', ownerType: CreditHolderType.Organization });
      expect(checkDailyCap).toHaveBeenCalledWith(expect.objectContaining({ billingOrganizationId: 'o1' }));
      expect(orgIncrement).toHaveBeenCalledWith('o1', -5);
    });
  });

  describe('API-key attribution on the settled ledger row', () => {
    const reserve = (apiKeyInfo?: unknown) =>
      reserveRequestCredits({ req: userReq(apiKeyInfo), requiredCredits: 2, enforceCredits: true, featureLabel: 'x' });

    it('records the authenticating key on the row', async () => {
      const reservation = await reserve({ keyId: 'key-1', billingOwnerType: CreditHolderType.User });

      await reservation.settle(1, ledger);

      expect(deductCredits).toHaveBeenCalledWith(
        expect.objectContaining({ apiKeyId: 'key-1' }),
        expect.anything(),
        expect.anything()
      );
    });

    it('keeps a key the entry already names', async () => {
      const reservation = await reserve({ keyId: 'key-1', billingOwnerType: CreditHolderType.User });

      await reservation.settle(1, { ...ledger, apiKeyId: 'key-explicit' });

      expect(deductCredits).toHaveBeenCalledWith(
        expect.objectContaining({ apiKeyId: 'key-explicit' }),
        expect.anything(),
        expect.anything()
      );
    });

    it('records no key for a JWT caller', async () => {
      const reservation = await reserve();

      await reservation.settle(1, ledger);

      expect(deductCredits.mock.calls.at(-1)?.[0]).not.toHaveProperty('apiKeyId');
    });
  });

  it('bills the organization pool for an org-billed API key', async () => {
    orgFindById.mockResolvedValue({ id: 'o1', currentCredits: 50, userDetails: [], users: [{ userId: 'u1' }] });
    orgIncrement.mockResolvedValue({ currentCredits: 50 });

    const reservation = await reserveRequestCredits({
      req: userReq({ billingOwnerType: CreditHolderType.Organization, organizationId: 'o1' }),
      requiredCredits: 2,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });

    expect(reservation).toMatchObject({ ownerId: 'o1', ownerType: CreditHolderType.Organization });
    expect(checkDailyCap).toHaveBeenCalledWith(expect.objectContaining({ billingOrganizationId: 'o1' }));
    expect(orgIncrement).toHaveBeenCalledWith('o1', -2);
    expect(userIncrement).not.toHaveBeenCalled();
  });

  it('records the hold with an expiry before returning the reservation', async () => {
    vi.useFakeTimers({ now: new Date('2026-10-19T12:00:00Z') });
    try {
      await reserveRequestCredits({
        req: userReq(),
        requiredCredits: 3,
        enforceCredits: true,
        featureLabel: 'embeddings',
      });
    } finally {
      vi.useRealTimers();
    }

    expect(recordHold).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ownerId: 'u1', reservedCredits: 3, balanceAfterHold: 97 }),
      'embeddings',
      new Date(Date.parse('2026-10-19T12:00:00Z') + CREDIT_HOLD_TTL_MS),
      // No run claim for a call made outside a completion run.
      undefined
    );
  });

  it('records nothing when credits are not enforced', async () => {
    await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 3,
      enforceCredits: false,
      featureLabel: 'embeddings',
    });

    expect(recordHold).not.toHaveBeenCalled();
  });

  it('moves the balance and records the hold in one transaction, failing the request if the record fails', async () => {
    recordHold.mockRejectedValueOnce(new Error('db down'));

    await expect(
      reserveRequestCredits({ req: userReq(), requiredCredits: 3, enforceCredits: true, featureLabel: 'embeddings' })
    ).rejects.toThrow('db down');
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(userIncrement).toHaveBeenCalledExactlyOnceWith('u1', -3);
    expect(recordHold.mock.invocationCallOrder[0]).toBeGreaterThan(userIncrement.mock.invocationCallOrder[0]);
  });

  it('records the settlement receipt so the sweep can no longer refund it', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 3,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });

    await reservation.settle(1, ledger);

    expect(markSettled).toHaveBeenCalledExactlyOnceWith('hold-1', 1);
    expect(await findSettlement('hold-1')).toBe(1);
    expect(await claimHold('hold-1')).toBeNull();
  });

  it('moves no credits when the sweep already refunded the hold', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 3,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });
    pendingHolds.clear();
    userIncrement.mockClear();

    expect(await reservation.settle(1, ledger)).toBe(0);
    await reservation.refund();

    expect(userIncrement).not.toHaveBeenCalled();
    expect(deductCredits).not.toHaveBeenCalled();
    const events = vi.mocked(console.info).mock.calls.map(([event]) => JSON.parse(event));
    expect(events.filter(event => event.SettlementsAfterSweep === 1)).toEqual([
      expect.objectContaining({ ownerId: 'u1', lifecycle: 'request', holdId: 'hold-1' }),
    ]);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('embeddings settle found its credit hold already swept'),
      expect.objectContaining({ holdId: 'hold-1', reservedCredits: 3 })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('embeddings refund found its credit hold already swept'),
      {
        holdId: 'hold-1',
      }
    );
  });

  it('emits one hold latency sample even when the transaction callback is retried', async () => {
    withTransaction.mockImplementationOnce(async callback => {
      await callback();
      return callback();
    });
    await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 3,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });
    const events = vi.mocked(console.info).mock.calls.map(([event]) => JSON.parse(event));
    expect(events.filter(event => typeof event.HoldLatency === 'number')).toHaveLength(1);
  });

  it('counts a missing request hold once even when the settlement transaction is retried', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 3,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });
    pendingHolds.clear();
    withTransaction.mockImplementationOnce(async callback => {
      await callback();
      return callback();
    });
    expect(await reservation.settle(1, ledger)).toBe(0);
    const events = vi.mocked(console.info).mock.calls.map(([event]) => JSON.parse(event));
    expect(events.filter(event => event.SettlementsAfterSweep === 1)).toHaveLength(1);
  });

  it('refunds only once when refund is called twice', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 3,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });
    userIncrement.mockClear();

    await reservation.refund();
    await reservation.refund();

    expect(userIncrement).toHaveBeenCalledExactlyOnceWith('u1', 3);
  });

  it('claims and refunds in one transaction, leaving the hold for the sweep when it fails', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 3,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });
    withTransaction.mockClear();
    userIncrement.mockClear();
    claimHold.mockRejectedValueOnce(new Error('db down'));

    await expect(reservation.refund()).resolves.toBeUndefined();

    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(userIncrement).not.toHaveBeenCalled();
    expect(pendingHolds.has('hold-1')).toBe(true);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('refund failed - left for the expired-hold sweep'),
      expect.objectContaining({ holdId: 'hold-1', error: 'db down' })
    );
  });

  it('retries a settlement transition that fails transiently, then settles', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 3,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });
    markSettled.mockRejectedValueOnce(new Error('blip')).mockRejectedValueOnce(new Error('blip'));

    expect(await reservation.settle(1, ledger)).toBe(1);
    expect(markSettled).toHaveBeenCalledTimes(3);
    expect(deductCredits).toHaveBeenCalledTimes(1);
  });

  it('charges nothing and leaves the hold for the sweep when every settlement fails', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 3,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });
    userIncrement.mockClear();
    markSettled.mockRejectedValue(new Error('db down'));

    expect(await reservation.settle(1, ledger)).toBe(0);

    expect(userIncrement).not.toHaveBeenCalled();
    expect(deductCredits).not.toHaveBeenCalled();
    expect(pendingHolds.has('hold-1')).toBe(true);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('settle could not confirm outcome - any pending hold remains refundable'),
      expect.objectContaining({ holdId: 'hold-1', error: 'db down' })
    );
  });
  it('recovers a zero-charge settlement after its commit acknowledgement is lost', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 1,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });
    withTransaction.mockImplementationOnce(async callback => {
      await callback();
      throw new Error('commit reply lost');
    });

    expect(await reservation.settle(0, ledger)).toBe(0);
    expect(userIncrement).toHaveBeenLastCalledWith('u1', 1);
    expect(await findSettlement('hold-1')).toBe(0);
    expect(markSettled).toHaveBeenCalledTimes(1);
    await reservation.settle(0, ledger);
    expect(userIncrement).toHaveBeenCalledTimes(2);
  });

  it('keeps the hold refundable when all ledger writes fail', async () => {
    const reservation = await reserveRequestCredits({
      req: userReq(),
      requiredCredits: 3,
      enforceCredits: true,
      featureLabel: 'embeddings',
    });
    deductCredits.mockRejectedValue(new Error('ledger unavailable'));

    expect(await reservation.settle(3, ledger)).toBe(0);
    expect(await findSettlement('hold-1')).toBeNull();
    await reservation.refund();
    expect(userIncrement).toHaveBeenLastCalledWith('u1', 3);
  });

  describe('a hold persisted for a later settle (settleHeldCredits)', () => {
    const reserve = (holdTtlMs?: number) =>
      reserveRequestCredits({
        req: userReq(),
        requiredCredits: 3,
        enforceCredits: true,
        featureLabel: 'batch transforms',
        holdTtlMs,
      });
    const context = { featureLabel: 'batch transforms', logger: logger as never };

    it('carries the pending-hold id and expires after the requested TTL', async () => {
      vi.useFakeTimers({ now: new Date('2026-10-19T12:00:00Z') });
      try {
        const reservation = await reserve(26 * 60 * 60_000);
        expect(reservation.hold).toMatchObject({ pendingHoldId: 'hold-1', reservedCredits: 3 });
      } finally {
        vi.useRealTimers();
      }
      expect(recordHold.mock.calls[0][2]).toEqual(new Date(Date.parse('2026-10-19T12:00:00Z') + 26 * 60 * 60_000));
    });

    it('has no hold to persist when nothing was reserved', async () => {
      const reservation = await reserveRequestCredits({
        req: userReq(),
        requiredCredits: 3,
        enforceCredits: false,
        featureLabel: 'batch transforms',
      });
      expect(reservation.hold).toBeNull();
    });

    it('moves no balance when the sweep refunded the hold first', async () => {
      const { hold } = await reserve();
      expect(await claimHold('hold-1')).not.toBeNull();
      userIncrement.mockClear();

      expect(await settleHeldCredits(hold!, 2, ledger, { ...context, throwOnUnconfirmed: true })).toBe(0);

      expect(userIncrement).not.toHaveBeenCalled();
      expect(deductCredits).not.toHaveBeenCalled();
    });

    it('leaves the row settled so a later sweep cannot refund it', async () => {
      const { hold } = await reserve();

      expect(await settleHeldCredits(hold!, 2, ledger, context)).toBe(2);

      expect(markSettled).toHaveBeenCalledExactlyOnceWith('hold-1', 2);
      expect(await findSettlement('hold-1')).toBe(2);
      expect(await claimHold('hold-1')).toBeNull();
    });

    it('throws an unconfirmed async settlement and lets a later request retry the same hold', async () => {
      const { hold } = await reserve();
      markSettled
        .mockRejectedValueOnce(new Error('db down'))
        .mockRejectedValueOnce(new Error('db down'))
        .mockRejectedValueOnce(new Error('db down'));

      await expect(settleHeldCredits(hold!, 2, ledger, { ...context, throwOnUnconfirmed: true })).rejects.toThrow(
        'db down'
      );
      expect(await findSettlement('hold-1')).toBeNull();
      expect(pendingHolds.has('hold-1')).toBe(true);
      expect(deductCredits).not.toHaveBeenCalled();

      expect(await settleHeldCredits(hold!, 2, ledger, { ...context, throwOnUnconfirmed: true })).toBe(2);
      expect(await findSettlement('hold-1')).toBe(2);
      expect(deductCredits).toHaveBeenCalledTimes(1);
    });

    it('replays a committed async settlement receipt without charging again', async () => {
      const { hold } = await reserve();
      expect(await settleHeldCredits(hold!, 2, ledger, { ...context, throwOnUnconfirmed: true })).toBe(2);
      userIncrement.mockClear();
      deductCredits.mockClear();

      expect(await settleHeldCredits(hold!, 2, ledger, { ...context, throwOnUnconfirmed: true })).toBe(2);
      expect(userIncrement).not.toHaveBeenCalled();
      expect(deductCredits).not.toHaveBeenCalled();
    });

    it('settles a hold persisted before pending rows existed directly', async () => {
      const { hold } = await reserve();
      const { pendingHoldId: _pendingHoldId, ...legacy } = hold!;
      userIncrement.mockClear();

      expect(await settleHeldCredits(legacy, 2, ledger, context)).toBe(2);

      expect(markSettled).not.toHaveBeenCalled();
      expect(userIncrement).toHaveBeenCalledExactlyOnceWith('u1', 1);
      expect(deductCredits).toHaveBeenCalledTimes(1);
    });
  });
  describe('per-key monthly spend cap and meter', () => {
    const keyInfo = { keyId: 'key-1', billingOwnerType: CreditHolderType.User };
    const reserve = (apiKeyInfo?: unknown, enforceCredits = true) =>
      reserveRequestCredits({
        req: userReq(apiKeyInfo),
        requiredCredits: 3,
        enforceCredits,
        featureLabel: 'embeddings',
      });
    const keyState = (monthlySpendCap: number | undefined, spent: number) => ({
      name: 'ci key',
      userId: 'u1',
      monthlySpendCap,
      monthSpend: { period: monthlySpendPeriod(new Date()), credits: spent },
    });

    beforeEach(() => {
      keySpend.userApiKeys.findSpendState.mockResolvedValue(null);
      keySpend.userApiKeys.incrementSpend.mockResolvedValue(undefined);
      keySpend.oauthGrants.findSpendState.mockResolvedValue(null);
      keySpend.oauthGrants.incrementMonthlySpend.mockResolvedValue(undefined);
    });

    it.each([true, false])('refuses a key at its cap before any hold (enforceCredits %s)', async enforceCredits => {
      keySpend.userApiKeys.findSpendState.mockResolvedValue(keyState(100, 100));

      const error = await reserve(keyInfo, enforceCredits).catch((err: unknown) => err);

      expect(error).toMatchObject({ message: expect.stringContaining('monthly spend cap of 100 credits') });
      expect(keySpend.userApiKeys.findSpendState).toHaveBeenCalledWith('key-1');
      expect(userIncrement).not.toHaveBeenCalled();
      expect(recordHold).not.toHaveBeenCalled();
    });

    it('reserves normally for a key with no cap', async () => {
      keySpend.userApiKeys.findSpendState.mockResolvedValue(keyState(undefined, 5_000));

      const reservation = await reserve(keyInfo);

      expect(reservation.hold).not.toBeNull();
      expect(recordHold).toHaveBeenCalledTimes(1);
    });

    it('reserves normally for a key under its cap', async () => {
      keySpend.userApiKeys.findSpendState.mockResolvedValue(keyState(100, 99));

      expect((await reserve(keyInfo)).hold).not.toBeNull();
    });

    it('checks the cap once per request, so a later reservation is not refused for spend the request settled', async () => {
      keySpend.userApiKeys.findSpendState.mockResolvedValue(keyState(1, 0));
      const req = userReq(keyInfo);
      const reserveOn = (request: typeof req) =>
        reserveRequestCredits({ req: request, requiredCredits: 3, enforceCredits: true, featureLabel: 'embeddings' });

      await (await reserveOn(req)).settle(5, ledger);
      keySpend.userApiKeys.findSpendState.mockResolvedValue(keyState(1, 5));

      expect((await reserveOn(req)).hold).not.toBeNull();
      await expect(reserveOn(userReq(keyInfo))).rejects.toMatchObject({
        message: expect.stringContaining('monthly spend cap of 1 credits'),
      });
    });

    it('does not consult the meter for a JWT caller', async () => {
      await reserve();

      expect(keySpend.userApiKeys.findSpendState).not.toHaveBeenCalled();
    });

    it('meters the charged credits against the request key once on settle', async () => {
      const reservation = await reserve(keyInfo);

      await reservation.settle(2, ledger);

      expect(keySpend.userApiKeys.incrementSpend).toHaveBeenCalledExactlyOnceWith('key-1', 2, expect.any(String));
    });

    it('does not meter a repeat settle of the same pending hold', async () => {
      const reservation = await reserve(keyInfo);
      await reservation.settle(2, ledger);
      keySpend.userApiKeys.incrementSpend.mockClear();

      expect(await reservation.settle(2, ledger)).toBe(2);

      expect(keySpend.userApiKeys.incrementSpend).not.toHaveBeenCalled();
    });

    it('does not meter when the sweep already refunded the hold', async () => {
      const reservation = await reserve(keyInfo);
      pendingHolds.clear();

      expect(await reservation.settle(2, ledger)).toBe(0);

      expect(keySpend.userApiKeys.incrementSpend).not.toHaveBeenCalled();
    });

    it('does not meter a JWT caller settle', async () => {
      const reservation = await reserve();

      await reservation.settle(2, ledger);

      expect(keySpend.userApiKeys.incrementSpend).not.toHaveBeenCalled();
    });

    it('settles the charge even when the meter write fails', async () => {
      keySpend.userApiKeys.incrementSpend.mockRejectedValue(new Error('meter down'));
      const reservation = await reserve(keyInfo);

      expect(await reservation.settle(2, ledger)).toBe(2);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('KEY_SPEND'), expect.anything());
    });

    describe('settleHeldCredits', () => {
      const context = { featureLabel: 'batch transforms', logger: logger as never };
      const keyedLedger: CreditLedgerEntry = { ...ledger, apiKeyId: 'key-1' };

      it('meters a persisted hold once, and not again on a replayed settle', async () => {
        const { hold } = await reserve(keyInfo);

        expect(await settleHeldCredits(hold!, 2, keyedLedger, context)).toBe(2);
        expect(keySpend.userApiKeys.incrementSpend).toHaveBeenCalledExactlyOnceWith('key-1', 2, expect.any(String));

        keySpend.userApiKeys.incrementSpend.mockClear();
        expect(await settleHeldCredits(hold!, 2, keyedLedger, context)).toBe(2);
        expect(keySpend.userApiKeys.incrementSpend).not.toHaveBeenCalled();
      });

      it('meters a hold persisted before pending rows existed', async () => {
        const { hold } = await reserve(keyInfo);
        const { pendingHoldId: _pendingHoldId, ...legacy } = hold!;

        await settleHeldCredits(legacy, 2, keyedLedger, context);

        expect(keySpend.userApiKeys.incrementSpend).toHaveBeenCalledExactlyOnceWith('key-1', 2, expect.any(String));
      });

      it('meters nothing for an entry with no key', async () => {
        const { hold } = await reserve();

        await settleHeldCredits(hold!, 2, ledger, context);

        expect(keySpend.userApiKeys.incrementSpend).not.toHaveBeenCalled();
      });
    });
  });

  describe('a paid call attributed to a budgeted completion run', () => {
    const RUN_ID = '0b6f3c2e-7d4a-4f51-9a8e-2c1d5e6f7a80';
    const run = { runId: RUN_ID, role: 'worker' as const, purpose: 'tool' as const, taskId: 'task-a' };
    const reserveForRun = () =>
      reserveRequestCredits({ req: userReq(), requiredCredits: 3, enforceCredits: true, featureLabel: 'sound', run });

    it('claims the whole reservation from the run in the hold transaction and records it on the hold', async () => {
      claimBudget.mockResolvedValue({ kind: 'claimed', credits: 3 });

      const reservation = await reserveForRun();

      expect(claimBudget).toHaveBeenCalledExactlyOnceWith(RUN_ID, 3, 3, undefined);
      expect(withTransaction).toHaveBeenCalledTimes(1);
      expect(recordHold).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'sound', expect.any(Date), {
        runId: RUN_ID,
        credits: 3,
      });
      expect(reservation.hold?.runClaim).toEqual({ runId: RUN_ID, credits: 3 });
    });

    it('refuses with run_budget_exhausted before any balance moves when the run cannot spare it all', async () => {
      claimBudget.mockResolvedValue({ kind: 'exhausted', budgetCredits: 10, committedCredits: 8 });

      await expect(reserveForRun()).rejects.toMatchObject({
        statusCode: 422,
        additionalInfo: { errorCode: 'run_budget_exhausted' },
        message: expect.stringContaining('needs 3 credits, but this run has 2 of its 10 credits left'),
      });
      expect(userIncrement).not.toHaveBeenCalled();
      expect(recordHold).not.toHaveBeenCalled();
    });

    it('settles by swapping the claim for the charge, and tags the ledger row with the run', async () => {
      claimBudget.mockResolvedValue({ kind: 'claimed', credits: 3 });
      const reservation = await reserveForRun();

      expect(await reservation.settle(1, ledger)).toBe(1);

      expect(releaseClaim).toHaveBeenCalledExactlyOnceWith({ runId: RUN_ID, credits: 3 }, 1);
      expect(deductCredits).toHaveBeenCalledWith(
        expect.objectContaining({ credits: 1, run }),
        expect.anything(),
        expect.anything()
      );
    });

    it('returns the whole claim to the run on a refund', async () => {
      claimBudget.mockResolvedValue({ kind: 'claimed', credits: 3 });
      const reservation = await reserveForRun();

      await reservation.refund();

      expect(releaseClaim).toHaveBeenCalledExactlyOnceWith({ runId: RUN_ID, credits: 3 }, 0);
    });

    it('settles a persisted hold later and still releases its claim', async () => {
      claimBudget.mockResolvedValue({ kind: 'claimed', credits: 3 });
      const { hold } = await reserveForRun();

      expect(await settleHeldCredits(hold!, 2, ledger, { featureLabel: 'sound', logger: logger as never })).toBe(2);

      expect(releaseClaim).toHaveBeenCalledExactlyOnceWith({ runId: RUN_ID, credits: 3 }, 2);
    });

    it('records no claim for an unbudgeted run, and claims nothing when credits are off', async () => {
      claimBudget.mockResolvedValue({ kind: 'unbudgeted' });
      const unbudgeted = await reserveForRun();
      expect(unbudgeted.hold?.runClaim).toBeUndefined();

      claimBudget.mockClear();
      await reserveRequestCredits({
        req: userReq(),
        requiredCredits: 3,
        enforceCredits: false,
        featureLabel: 's',
        run,
      });
      expect(claimBudget).not.toHaveBeenCalled();
    });
  });
});
