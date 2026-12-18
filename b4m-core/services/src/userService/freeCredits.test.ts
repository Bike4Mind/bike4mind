import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CreditBalanceCapExceededError, CreditHolderType, PENDING_FREE_CREDITS_TAG } from '@bike4mind/common';
import * as creditService from '../creditService';
import * as stagedSignupGrant from './stagedSignupGrant';
import { grantFreeCredits, releasePendingFreeCredits, resolveFreeCreditAmount } from './freeCredits';
import * as signupProtection from './signupProtection';

const buildAdapters = (initialCredits: string | null = '100', extra: Record<string, string> = {}) => {
  const stored: Record<string, string> = {
    ...extra,
    ...(initialCredits === null ? {} : { signupGrantInitialCredits: initialCredits }),
  };
  const logger = { error: vi.fn() };
  const adapters = {
    db: {
      adminSettings: {
        findBySettingName: vi.fn(async (name: string) => (name in stored ? { settingValue: stored[name] } : null)),
      },
      creditTransactions: { findOne: vi.fn().mockResolvedValue(null) },
      creditLots: {},
      users: { claimFreeCreditGrant: vi.fn().mockResolvedValue(true), findById: vi.fn().mockResolvedValue(null) },
    },
    reason: 'test grant',
    logger,
  };
  // Test doubles for repository interfaces the service only forwards to addCredits.
  return adapters as unknown as Parameters<typeof releasePendingFreeCredits>[1] & typeof adapters;
};

describe('free credits service', () => {
  let addCreditsSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    addCreditsSpy = vi.spyOn(creditService, 'addCreditsWithLedgerRow').mockImplementation(
      async params =>
        ({
          creditHolder: { id: 'user-1', currentCredits: 100 },
          creditTransactionId: 'tx-1',
          creditsAdded: params.credits,
        }) as Awaited<ReturnType<typeof creditService.addCreditsWithLedgerRow>>
    );
  });

  describe('resolveFreeCreditAmount', () => {
    it('prefers an explicit pendingCreditGrant over the setting', async () => {
      const { db } = buildAdapters('100');
      expect(await resolveFreeCreditAmount(500, db.adminSettings)).toBe(500);
      expect(db.adminSettings.findBySettingName).not.toHaveBeenCalled();
    });

    it('treats an explicit 0 as an amount, not as missing', async () => {
      const { db } = buildAdapters('100');
      expect(await resolveFreeCreditAmount(0, db.adminSettings)).toBe(0);
    });

    it.each([null, undefined])('falls back to the schedule initial credits for %s', async pending => {
      const { db } = buildAdapters('100');
      expect(await resolveFreeCreditAmount(pending, db.adminSettings)).toBe(100);
    });

    it('returns 0 when the setting is missing or unparseable', async () => {
      expect(await resolveFreeCreditAmount(null, buildAdapters(null).db.adminSettings)).toBe(0);
      expect(await resolveFreeCreditAmount(null, buildAdapters('not-a-number').db.adminSettings)).toBe(0);
    });
  });

  describe('grantFreeCredits', () => {
    it('propagates a failed enrollment read without falling back to a flat grant', async () => {
      const adapters = buildAdapters('100');
      const readFailure = new Error('user store unavailable');
      adapters.db.users.findById.mockRejectedValueOnce(readFailure);

      await expect(grantFreeCredits({ id: 'user-1' }, adapters)).rejects.toBe(readFailure);

      expect(adapters.db.users.findById).toHaveBeenCalledExactlyOnceWith('user-1');
      expect(adapters.db.adminSettings.findBySettingName).not.toHaveBeenCalled();
      expect(adapters.db.creditTransactions.findOne).not.toHaveBeenCalled();
      expect(addCreditsSpy).not.toHaveBeenCalled();
    });

    it('withholds a staged signup tranche while the signup domain is held', async () => {
      const adapters = buildAdapters('100');
      adapters.db.users.findById.mockResolvedValue({
        id: 'user-1',
        emailVerified: true,
        signupGrant: { stage: 'pending_email' },
      });
      adapters.db.signupProtection = {
        repository: {
          findReview: async () => null,
          observe: async () => {},
          recent: async () => [],
          createHold: async () => false,
          isOrganizationDomain: async () => false,
        },
      };
      const addTags = vi.fn();
      Object.assign(adapters.db.users, { addTagsToUser: addTags });
      const protect = vi.spyOn(signupProtection, 'protectSignupCredits').mockResolvedValue(true);
      const tranche = vi.spyOn(stagedSignupGrant, 'releaseSignupTranche');

      const result = await grantFreeCredits({ id: 'user-1' }, adapters);

      expect(result).toEqual({ creditsGranted: 0, currentCredits: null, withheld: true });
      expect(tranche).toHaveBeenCalledExactlyOnceWith('user-1', expect.objectContaining({ db: adapters.db }));
      expect(protect).toHaveBeenCalledExactlyOnceWith('user-1', adapters.db);
      expect(addTags).toHaveBeenCalledExactlyOnceWith('user-1', [PENDING_FREE_CREDITS_TAG]);
      expect(addCreditsSpy).not.toHaveBeenCalled();
    });

    it('grants nothing when the resolved amount is 0', async () => {
      const result = await grantFreeCredits({ id: 'user-1' }, buildAdapters('0'));
      expect(result).toEqual({ creditsGranted: 0, currentCredits: null });
      expect(addCreditsSpy).not.toHaveBeenCalled();
    });

    it('uses the stable idempotent transaction id and forwards the reason and credit lots', async () => {
      const adapters = buildAdapters('100');
      const result = await grantFreeCredits({ id: 'user-1' }, adapters);

      expect(result).toEqual({ creditsGranted: 100, currentCredits: 100 });
      expect(addCreditsSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: 'user-1',
          credits: 100,
          type: 'generic_add',
          transactionId: 'verify-grant:user-1',
          reason: 'test grant',
          description: 'Signup credits: test grant',
        }),
        expect.objectContaining({ db: expect.objectContaining({ creditLots: adapters.db.creditLots }) })
      );
    });

    it('reports the credits that landed, and the amount it counted, when the balance cap clamped the grant', async () => {
      addCreditsSpy.mockResolvedValueOnce({
        creditHolder: { id: 'user-1', currentCredits: 1_666_667 },
        creditTransactionId: 'tx-1',
        creditsAdded: 40,
      });

      const result = await grantFreeCredits({ id: 'user-1' }, buildAdapters('100'));

      expect(result).toEqual({ creditsGranted: 40, currentCredits: 1_666_667, clampedFrom: 100 });
      expect(addCreditsSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ balanceCap: 'enforce', onBalanceCapExceeded: undefined })
      );
    });

    it('passes a refuse policy to the credit writer and reports the refusal instead of a failure', async () => {
      const adapters = buildAdapters('100');
      const refusal = new CreditBalanceCapExceededError({
        ownerType: CreditHolderType.User,
        ownerId: 'user-1',
        balance: 1_666_662,
        cap: 1_666_667,
        requestedCredits: 100,
      });
      addCreditsSpy.mockRejectedValueOnce(refusal);

      const result = await releasePendingFreeCredits(
        { id: 'user-1', tags: [PENDING_FREE_CREDITS_TAG] },
        { ...adapters, onBalanceCapExceeded: 'refuse' }
      );

      expect(addCreditsSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ onBalanceCapExceeded: 'refuse' })
      );
      expect(result).toEqual({
        released: false,
        capRefusal: refusal,
        creditsGranted: 0,
        currentCredits: null,
        patch: {},
      });
      expect(adapters.logger.error).not.toHaveBeenCalled();
    });

    it('grants nothing when another account already claimed the same inbox', async () => {
      const adapters = buildAdapters('100');
      adapters.db.users.claimFreeCreditGrant.mockResolvedValue(false);

      const result = await grantFreeCredits({ id: 'user-2' }, adapters);

      expect(adapters.db.users.claimFreeCreditGrant).toHaveBeenCalledWith('user-2');
      expect(result).toEqual({ creditsGranted: 0, currentCredits: null });
      expect(addCreditsSpy).not.toHaveBeenCalled();
    });

    it('neither holds nor draws the budget for an alias that earns nothing', async () => {
      const adapters = buildAdapters('100');
      const repository = { reserve: vi.fn(), refund: vi.fn(), markAlerted: vi.fn(), getSpent: vi.fn() };
      repository.reserve.mockResolvedValue(null);
      adapters.db.adminSettings.findBySettingName.mockImplementation(async (name: string) => ({
        settingValue: name === 'signupGrantSignupPoolDaily' ? '50' : '100',
      }));
      adapters.db.users.claimFreeCreditGrant.mockResolvedValue(false);
      const users = Object.assign(adapters.db.users, { addTagsToUser: vi.fn(), update: vi.fn() });
      Object.assign(adapters.db, { signupProtection: { repository: {}, grantBudget: { repository } } });

      const result = await grantFreeCredits({ id: 'user-2' }, adapters);

      expect(result).toEqual({ creditsGranted: 0, currentCredits: null });
      expect(repository.reserve).not.toHaveBeenCalled();
      expect(users.addTagsToUser).not.toHaveBeenCalled();
      expect(users.update).not.toHaveBeenCalled();
      expect(addCreditsSpy).not.toHaveBeenCalled();
    });

    const exhaustedBudget = (adapters: ReturnType<typeof buildAdapters>) => {
      const repository = { reserve: vi.fn().mockResolvedValue(null), refund: vi.fn(), markAlerted: vi.fn() };
      adapters.db.adminSettings.findBySettingName.mockImplementation(async (name: string) => ({
        settingValue: name === 'signupGrantSignupPoolDaily' ? '50' : '100',
      }));
      const users = Object.assign(adapters.db.users, { addTagsToUser: vi.fn(), update: vi.fn() });
      Object.assign(adapters.db, { signupProtection: { repository: {}, grantBudget: { repository } } });
      return { repository, users };
    };

    it('neither draws, tags nor holds an account whose grant is already paid on an exhausted day', async () => {
      const adapters = buildAdapters('100');
      const { repository, users } = exhaustedBudget(adapters);
      adapters.db.creditTransactions.findOne.mockResolvedValue({ transactionId: 'verify-grant:user-1' });

      const result = await grantFreeCredits({ id: 'user-1' }, adapters);

      expect(result).toEqual({ creditsGranted: 0, currentCredits: null });
      expect(adapters.db.creditTransactions.findOne).toHaveBeenCalledWith({
        transactionId: { $in: ['verify-grant:user-1', 'otc-register-grant:user-1'] },
      });
      expect(repository.reserve).not.toHaveBeenCalled();
      expect(users.addTagsToUser).not.toHaveBeenCalled();
      expect(users.update).not.toHaveBeenCalled();
    });

    it('clears a held reason left from an earlier attempt when the inbox claim is refused', async () => {
      const adapters = buildAdapters('100');
      const { repository, users } = exhaustedBudget(adapters);
      adapters.db.users.findById.mockResolvedValue({ id: 'user-2', signupGrantHeldReason: 'budget_exhausted' });
      adapters.db.users.claimFreeCreditGrant.mockResolvedValue(false);

      expect(await grantFreeCredits({ id: 'user-2' }, adapters)).toEqual({ creditsGranted: 0, currentCredits: null });
      expect(repository.reserve).not.toHaveBeenCalled();
      expect(users.update).toHaveBeenCalledExactlyOnceWith({ id: 'user-2', signupGrantHeldReason: null });
    });

    it('keeps the held reason while the budget is still exhausted', async () => {
      const adapters = buildAdapters('100');
      const { users } = exhaustedBudget(adapters);
      adapters.db.users.findById.mockResolvedValue({ id: 'user-2', signupGrantHeldReason: 'budget_exhausted' });

      expect(await grantFreeCredits({ id: 'user-2' }, adapters)).toMatchObject({ withheld: true });
      expect(users.update).not.toHaveBeenCalledWith({ id: 'user-2', signupGrantHeldReason: null });
    });

    it('grants an invite-resolved amount without claiming the inbox', async () => {
      const adapters = buildAdapters('100');
      adapters.db.users.claimFreeCreditGrant.mockResolvedValue(false);

      const result = await grantFreeCredits({ id: 'user-2', pendingCreditGrant: 5000 }, adapters);

      expect(adapters.db.users.claimFreeCreditGrant).not.toHaveBeenCalled();
      expect(result.creditsGranted).toBe(5000);
    });

    it('claims the inbox for a grant-package amount and pays it unmetered', async () => {
      const adapters = buildAdapters('100');
      const reserve = vi.fn().mockResolvedValue(null);
      (adapters.db as Record<string, unknown>).signupProtection = { grantBudget: { repository: { reserve } } };
      adapters.db.users.findById.mockResolvedValue({ id: 'user-2', grantPackageId: 'pkg-1' });

      const result = await grantFreeCredits({ id: 'user-2', pendingCreditGrant: 100 }, adapters);

      expect(adapters.db.users.claimFreeCreditGrant).toHaveBeenCalledWith('user-2');
      expect(reserve).not.toHaveBeenCalled();
      expect(result.creditsGranted).toBe(100);
    });

    it('withholds a grant-package amount whose inbox claim was lost and frees the package slot', async () => {
      const adapters = buildAdapters('100');
      const releaseRedemption = vi.fn().mockResolvedValue(undefined);
      (adapters.db as Record<string, unknown>).grantPackages = { releaseRedemption };
      adapters.db.users.claimFreeCreditGrant.mockResolvedValue(false);
      adapters.db.users.findById.mockResolvedValue({ id: 'user-2', grantPackageId: 'pkg-1' });

      const result = await grantFreeCredits({ id: 'user-2', pendingCreditGrant: 100 }, adapters);

      expect(result).toEqual({ creditsGranted: 0, currentCredits: null });
      expect(releaseRedemption).toHaveBeenCalledWith('pkg-1', 'user-2');
      expect(addCreditsSpy).not.toHaveBeenCalled();
    });

    it('reports no grant when the transaction id was already paid', async () => {
      const adapters = buildAdapters('100');
      addCreditsSpy.mockRejectedValueOnce(new creditService.DuplicateCreditTransactionError());

      const result = await grantFreeCredits({ id: 'user-1' }, adapters);

      expect(result).toEqual({ creditsGranted: 0, currentCredits: null });
      expect(addCreditsSpy).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: 'verify-grant:user-1' }),
        expect.objectContaining({ duplicateTransactionId: 'throw' })
      );
    });

    it('pays an invite-resolved amount without drawing the daily signup budget', async () => {
      const adapters = buildAdapters('100');
      const reserve = vi.fn().mockResolvedValue(null);
      (adapters.db as Record<string, unknown>).signupProtection = { grantBudget: { repository: { reserve } } };
      const result = await grantFreeCredits({ id: 'user-2', pendingCreditGrant: 5000 }, adapters);
      expect(reserve).not.toHaveBeenCalled();
      expect(result.creditsGranted).toBe(5000);
    });

    it('does not spend the inbox claim when there is nothing to grant', async () => {
      const adapters = buildAdapters('0');
      await grantFreeCredits({ id: 'user-1' }, adapters);
      expect(adapters.db.users.claimFreeCreditGrant).not.toHaveBeenCalled();
    });
  });

  describe('staged grant routing', () => {
    it("forwards the risk collector to an enrolled account's tranche release", async () => {
      const release = vi
        .spyOn(stagedSignupGrant, 'releaseSignupTranche')
        .mockResolvedValue({ creditsGranted: 40, currentCredits: 40 });
      const adapters = buildAdapters('100');
      adapters.db.users.findById.mockResolvedValue({ id: 'user-1', signupGrant: { stage: 'pending_email' } });
      const collectRiskSignals = vi.fn();

      const result = await grantFreeCredits({ id: 'user-1' }, { ...adapters, collectRiskSignals });

      expect(result).toEqual({ creditsGranted: 40, currentCredits: 40 });
      expect(release).toHaveBeenCalledWith('user-1', expect.objectContaining({ collectRiskSignals }));
      expect(addCreditsSpy).not.toHaveBeenCalled();
    });
  });

  describe('legacy otc-register-grant transaction', () => {
    it('treats a grant committed under the legacy id as granted and still strips the tag', async () => {
      const adapters = buildAdapters('100');
      adapters.db.creditTransactions.findOne.mockResolvedValue({ id: 'tx-1' });

      const result = await releasePendingFreeCredits({ id: 'user-1', tags: [PENDING_FREE_CREDITS_TAG] }, adapters);

      expect(adapters.db.creditTransactions.findOne).toHaveBeenCalledWith({
        transactionId: { $in: ['verify-grant:user-1', 'otc-register-grant:user-1'] },
      });
      expect(addCreditsSpy).not.toHaveBeenCalled();
      expect(result).toEqual({
        released: true,
        creditsGranted: 0,
        currentCredits: null,
        patch: { tags: [], pendingCreditGrant: null },
      });
    });
  });

  describe('releasePendingFreeCredits', () => {
    it('keeps the pending grant and logs when the enrollment read fails', async () => {
      const adapters = buildAdapters('100');
      const readFailure = new Error('user store unavailable');
      adapters.db.users.findById.mockRejectedValueOnce(readFailure);
      const user = { id: 'user-1', tags: ['Customer', PENDING_FREE_CREDITS_TAG], pendingCreditGrant: 250 };

      const result = await releasePendingFreeCredits(user, adapters);

      expect(result).toEqual({ released: false, failed: true, creditsGranted: 0, currentCredits: null, patch: {} });
      expect(user.tags).toEqual(['Customer', PENDING_FREE_CREDITS_TAG]);
      expect(user.pendingCreditGrant).toBe(250);
      expect(adapters.logger.error).toHaveBeenCalledExactlyOnceWith(
        `Free credit grant failed for user user-1; keeping ${PENDING_FREE_CREDITS_TAG} for retry`,
        readFailure
      );
      expect(adapters.db.adminSettings.findBySettingName).not.toHaveBeenCalled();
      expect(adapters.db.creditTransactions.findOne).not.toHaveBeenCalled();
      expect(addCreditsSpy).not.toHaveBeenCalled();
    });

    it('does nothing for a user without the pending tag', async () => {
      const result = await releasePendingFreeCredits({ id: 'user-1', tags: ['Customer'] }, buildAdapters());
      expect(result).toEqual({ released: false, creditsGranted: 0, currentCredits: null, patch: {} });
      expect(addCreditsSpy).not.toHaveBeenCalled();
    });

    it('strips only the pending tag and clears the amount after a successful grant', async () => {
      const result = await releasePendingFreeCredits(
        { id: 'user-1', tags: ['Customer', PENDING_FREE_CREDITS_TAG], pendingCreditGrant: 250 },
        buildAdapters()
      );
      expect(result.released).toBe(true);
      expect(result.creditsGranted).toBe(250);
      expect(result.patch).toEqual({ tags: ['Customer'], pendingCreditGrant: null });
    });

    it('releases the tag without a grant when the inbox was already claimed', async () => {
      const adapters = buildAdapters();
      adapters.db.users.claimFreeCreditGrant.mockResolvedValue(false);

      const result = await releasePendingFreeCredits({ id: 'user-2', tags: [PENDING_FREE_CREDITS_TAG] }, adapters);

      expect(result).toEqual({
        released: true,
        creditsGranted: 0,
        currentCredits: null,
        patch: { tags: [], pendingCreditGrant: null },
      });
      expect(addCreditsSpy).not.toHaveBeenCalled();
    });

    it('releases the tag when there is nothing to grant', async () => {
      const result = await releasePendingFreeCredits(
        { id: 'user-1', tags: [PENDING_FREE_CREDITS_TAG] },
        buildAdapters('0')
      );
      expect(result.released).toBe(true);
      expect(result.creditsGranted).toBe(0);
      expect(result.patch).toEqual({ tags: [], pendingCreditGrant: null });
    });

    it('keeps the tag, logs, and does not throw when the grant fails', async () => {
      addCreditsSpy.mockRejectedValueOnce(new Error('credit service down'));
      const adapters = buildAdapters();

      const result = await releasePendingFreeCredits({ id: 'user-1', tags: [PENDING_FREE_CREDITS_TAG] }, adapters);

      expect(result).toEqual({ released: false, failed: true, creditsGranted: 0, currentCredits: null, patch: {} });
      expect(adapters.logger.error).toHaveBeenCalledWith(expect.stringContaining('user-1'), expect.any(Error));
    });
  });
});
