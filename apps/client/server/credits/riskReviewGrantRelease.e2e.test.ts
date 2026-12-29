import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { userService } from '@bike4mind/services';
import { newSignupGrant, PAYMENT_UNLOCK_REASONS, type PaymentUnlockReason } from '@bike4mind/common';
import {
  AdminSettings,
  CreditLot,
  CreditTransaction,
  User,
  creditTransactionRepository,
  mongoose,
  signupGrantReleaseRepository,
  userRepository,
} from '@bike4mind/database';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';

// Domain-burst protection is covered by its own suites; it is off unless a test installs a hold.
const protection = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('@bike4mind/server-utils/auth/signupProtection', () => ({
  get signupProtection() {
    return protection.current;
  },
}));
import { releaseRiskReviewedSignupGrant } from './riskReviewGrantRelease';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoReplSet>>;
const config: Record<string, string> = {
  signupGrantInitialCredits: '12',
  signupGrantDripCap: '28',
  signupGrantRiskPolicy: JSON.stringify({
    enabled: true,
    version: 'synthetic',
    reducedAt: 4,
    reviewAt: 8,
    reducedFraction: 0.5,
    rules: [{ signal: 'datacenter', comparison: 'eq', threshold: 1, weight: 8, missing: 'review', missingWeight: 0 }],
  }),
};
const adminSettings = {
  findBySettingName: async (key: string) => (key in config ? { settingValue: config[key] } : null),
} as unknown as Parameters<typeof newSignupGrant>[0];

beforeAll(async () => {
  server = await createMongoReplSet();
  mongoose.set('transactionAsyncLocalStorage', true);
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await User.createCollection();
  await CreditTransaction.createCollection();
  await CreditLot.createCollection();
  await AdminSettings.createCollection();
  await CreditTransaction.collection.createIndex({ transactionId: 1 }, { unique: true, sparse: true });
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(async () => {
  protection.current = undefined;
  delete config.signupUnlockPaymentHoldHours;
  delete config.signupGrantDailyCredits;
  await User.collection.deleteMany({});
  await CreditTransaction.collection.deleteMany({});
  await CreditLot.collection.deleteMany({});
});

/**
 * A verified account scored at verification (reviewState from that rescore), whose signup tranche the
 * grant policy then assesses into the review band, as the domain-hold release and email change do.
 */
async function heldAccount(scoredState: 'none' | 'approved' = 'none', score = 5) {
  const user = await User.create({
    username: 'synthetic-user',
    name: 'Synthetic User',
    email: 'user@example.test',
    emailVerified: true,
    signupGrant: await newSignupGrant(adminSettings),
    riskScore: { score, signals: [], computedAt: new Date(), reviewState: scoredState },
  });
  await userService.grantFreeCredits(
    { id: user.id },
    {
      db: { users: userRepository, creditTransactions: creditTransactionRepository, adminSettings },
      reason: 'synthetic signup',
      collectRiskSignals: async () => ({ datacenter: true }),
    }
  );
  return user.id as string;
}

const audit = vi.fn(async () => undefined);
const release = (userId: string) => releaseRiskReviewedSignupGrant(userId, { reason: 'Looks legitimate', audit });

describe('releaseRiskReviewedSignupGrant', () => {
  beforeEach(() => audit.mockClear());

  it('queues the held tranche for review, pays it once, then leaves the unlock remainder to the usual unlocks', async () => {
    const userId = await heldAccount();
    const held = await User.findById(userId).lean();
    expect(held?.signupGrantAssessment?.band).toBe('review');
    expect(held?.signupGrant).toMatchObject({ stage: 'signup', creditsReleased: 0 });
    expect(held?.riskScore).toMatchObject({ score: 5, reviewState: 'pending' });
    expect((await userRepository.findPendingRiskReviews(10)).map(user => user.id)).toEqual([userId]);

    expect(await release(userId)).toBe(12);
    expect(await release(userId)).toBe(0);

    const paid = await User.findById(userId).lean();
    expect(paid?.currentCredits).toBe(12);
    expect(paid?.signupGrant).toMatchObject({ stage: 'signup', creditsReleased: 12 });
    expect(audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ credits: 12 }));

    // The remainder still unlocks under its own ledger id.
    const unlocked = await userService.unlockSignupGrant(userId, 'activity', {
      db: { users: userRepository, creditTransactions: creditTransactionRepository, adminSettings },
      reason: 'synthetic unlock',
      validators: { activity: async () => true },
    });
    expect(unlocked.creditsGranted).toBe(28);
    expect(await CreditTransaction.countDocuments({ ownerId: userId })).toBe(2);
  });

  it('keeps an earlier approval and pays nothing once the review is no longer pending', async () => {
    const userId = await heldAccount('approved');
    expect((await User.findById(userId).lean())?.riskScore?.reviewState).toBe('approved');

    expect(await release(userId)).toBe(0);
    expect((await User.findById(userId).lean())?.currentCredits ?? 0).toBe(0);
    expect(audit).not.toHaveBeenCalled();
  });

  it('rejects and leaves the account pending and held when signup protection withholds the payout', async () => {
    const userId = await heldAccount();
    protection.current = {
      mode: 'observe',
      repository: {
        findReview: async () => ({ status: 'held_pending_review' }),
        isOrganizationDomain: async () => false,
      },
    };

    await expect(release(userId)).rejects.toThrow('still withheld');

    const after = await User.findById(userId).lean();
    expect(after?.riskScore?.reviewState).toBe('pending');
    expect(after?.signupGrant).toMatchObject({ stage: 'signup', creditsReleased: 0 });
    expect(after?.currentCredits ?? 0).toBe(0);
    expect(audit).not.toHaveBeenCalled();
  });

  it('rejects with the grant block as the reason, and pays nothing, for an account an admin blocked', async () => {
    const userId = await heldAccount();
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(userId) },
      { $set: { 'signupGrant.blocked': { at: new Date() } } }
    );

    await expect(release(userId)).rejects.toThrow('unblock them before approving');

    const after = await User.findById(userId).lean();
    expect(after?.riskScore?.reviewState).toBe('pending');
    expect(after?.currentCredits ?? 0).toBe(0);
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('a payment unlock on a held tranche', () => {
  const HOUR_MS = 60 * 60_000;
  const db = { users: userRepository, creditTransactions: creditTransactionRepository, adminSettings };
  const pay = (userId: string, reason: PaymentUnlockReason) =>
    userService.unlockSignupGrant(userId, reason, {
      db,
      reason: 'synthetic payment',
      validators: { [reason]: async () => true },
    });
  const runDueUnlocks = (now: Date) =>
    userService.releaseDueHeldUnlocks(
      {
        db,
        reason: 'synthetic held unlock',
        logger: { error: vi.fn() },
        listDueIds: input => signupGrantReleaseRepository.listDueHeldUnlocks(input),
      },
      { now, maxUsers: 10 }
    );

  it.each(PAYMENT_UNLOCK_REASONS.flatMap(reason => [0, 72].map(holdHours => ({ reason, holdHours }))))(
    'waits for the review ($reason, $holdHours hour hold), then pays the remainder once',
    async ({ reason, holdHours }) => {
      config.signupUnlockPaymentHoldHours = String(holdHours);
      const userId = await heldAccount();

      expect(await pay(userId, reason)).toMatchObject({ creditsGranted: 0, withheld: true });
      const due = new Date(Date.now() + (holdHours + 1) * HOUR_MS);
      expect(await runDueUnlocks(due)).toMatchObject({ scanned: 1, released: 0, failed: 0 });

      const waiting = await User.findById(userId).lean();
      expect(waiting?.currentCredits ?? 0).toBe(0);
      expect(waiting?.riskScore?.reviewState).toBe('pending');
      expect(waiting?.signupGrant).toMatchObject({ stage: 'signup', creditsReleased: 0, heldUnlock: { reason } });
      expect(waiting?.signupGrant?.heldUnlock?.releaseAt.getTime()).toBeGreaterThan(due.getTime());

      expect(await release(userId)).toBe(12);
      const recheck = new Date(due.getTime() + 7 * HOUR_MS);
      expect(await runDueUnlocks(recheck)).toMatchObject({ released: 1, creditsPaid: 28 });
      expect(await runDueUnlocks(new Date(recheck.getTime() + 24 * HOUR_MS))).toMatchObject({ scanned: 0 });

      const paid = await User.findById(userId).lean();
      expect(paid?.currentCredits).toBe(40);
      expect(paid?.signupGrant).toMatchObject({ stage: 'unlocked', unlockedBy: reason });
    }
  );

  it('still forfeits the waiting unlock after a refund', async () => {
    const userId = await heldAccount();
    await pay(userId, 'credit_purchase');

    await userService.forfeitPaymentUnlock(userId, 'refund', { db });

    const after = await User.findById(userId).lean();
    expect(after?.signupGrant?.heldUnlock).toBeUndefined();
    expect(await runDueUnlocks(new Date(Date.now() + 100 * HOUR_MS))).toMatchObject({ scanned: 0 });
    expect(after?.currentCredits ?? 0).toBe(0);
  });
});

describe('the activity drip on a held tranche', () => {
  const drip = (userId: string) =>
    userService.dripSignupGrant(userId, '2026-11-03', {
      db: { users: userRepository, creditTransactions: creditTransactionRepository, adminSettings },
      reason: 'synthetic activity',
    });

  it('pays nothing while the tranche is held, then pays that same day once an admin has released it', async () => {
    config.signupGrantDailyCredits = '7';
    const userId = await heldAccount();

    expect(await drip(userId)).toMatchObject({ creditsGranted: 0, withheld: true });
    expect((await User.findById(userId).lean())?.signupGrant).toMatchObject({ stage: 'signup', creditsReleased: 0 });

    expect(await release(userId)).toBe(12);
    expect((await drip(userId)).creditsGranted).toBe(7);
    expect((await User.findById(userId).lean())?.currentCredits).toBe(19);
  });
});
