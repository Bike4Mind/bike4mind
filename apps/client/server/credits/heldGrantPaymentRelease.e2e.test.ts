import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CreditHolderType,
  CreditPurchaseStatus,
  newSignupGrant,
  SignupRiskAutoApprovalSchema,
} from '@bike4mind/common';
import {
  AdminAuditLogModel,
  AdminSettings,
  CreditLot,
  CreditTransaction,
  PaymentAttemptModel,
  User,
  creditTransactionRepository,
  mongoose,
  userRepository,
} from '@bike4mind/database';
import { creditService, userService } from '@bike4mind/services';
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
const settings = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  getSettingsMap: async () => settings.current,
}));
import {
  autoApproveRiskReview,
  autoApproveRiskReviewAfterPayment,
  sweepRiskReviewAutoApprovals,
} from '@bike4mind/server-utils/security/riskReviewAutoApproval';

import { forfeitSignupUnlock } from './paymentUnlockForfeit';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { unlockSignupGrantFromSubscription } from '@bike4mind/server-utils/credits/subscriptionUnlock';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const HOUR_MS = 60 * 60_000;
const CARD = 'synthetic-card';
const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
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

let server: Awaited<ReturnType<typeof createMongoReplSet>>;
beforeAll(async () => {
  server = await createMongoReplSet();
  mongoose.set('transactionAsyncLocalStorage', true);
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  for (const model of [User, CreditTransaction, CreditLot, AdminSettings, AdminAuditLogModel, PaymentAttemptModel])
    await model.createCollection();
  await CreditTransaction.collection.createIndex({ transactionId: 1 }, { unique: true, sparse: true });
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(async () => {
  protection.current = undefined;
  settings.current = {};
  logger.error.mockClear();
  for (const model of [User, CreditTransaction, CreditLot, AdminAuditLogModel, PaymentAttemptModel])
    await model.collection.deleteMany({});
});

async function heldAccount(reviewState: 'none' | 'approved' = 'none') {
  const user = await User.create({
    username: 'synthetic-user',
    name: 'Synthetic User',
    email: 'user@example.test',
    emailVerified: true,
    signupGrant: await newSignupGrant(adminSettings),
    riskScore: { score: 5, signals: [], computedAt: new Date(), reviewState },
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

let paymentCount = 0;
async function recordPayment(
  userId: string,
  {
    ageHours = 25,
    startedHoursAgo = ageHours,
    ...fields
  }: { ageHours?: number; startedHoursAgo?: number; riskLevel?: string; radarBlocked?: boolean } = {}
) {
  await PaymentAttemptModel.collection.insertOne({
    paymentIntentId: `synthetic-payment-${paymentCount++}`,
    userId,
    kind: 'credits',
    cardFingerprints: [CARD],
    outcome: 'succeeded',
    riskLevel: 'normal',
    radarBlocked: false,
    ...fields,
    createdAt: new Date(Date.now() - startedHoursAgo * HOUR_MS),
    succeededAt: new Date(Date.now() - ageHours * HOUR_MS),
    updatedAt: new Date(),
  } as never);
}

const set = (userId: string, fields: Record<string, unknown>) =>
  User.collection.updateOne({ _id: new mongoose.Types.ObjectId(userId) }, { $set: fields });
const account = (userId: string) => User.findById(userId).lean();
const sweep = () => sweepRiskReviewAutoApprovals(logger, { maxUsers: 10 });

const TRIGGERS = [
  { trigger: 'webhook', run: (userId: string) => autoApproveRiskReviewAfterPayment(userId, logger as never) },
  { trigger: 'hourly job', run: sweep },
];

describe('releasing a held signup tranche on a settled payment', () => {
  it.each(TRIGGERS)('pays the tranche once and approves the review from the $trigger', async ({ run }) => {
    const userId = await heldAccount();
    await recordPayment(userId);

    await run(userId);
    for (const again of TRIGGERS) await again.run(userId);

    const after = await account(userId);
    expect(after?.currentCredits).toBe(12);
    expect(after?.signupGrant).toMatchObject({ stage: 'signup', creditsReleased: 12, unlockedBy: 'settled_payment' });
    expect(after?.riskScore?.reviewState).toBe('approved');
    expect(after?.riskReviewAutoApproval?.policy).toBe('settled_payment');
    expect(await CreditTransaction.countDocuments({ ownerId: userId })).toBe(1);
    const audits = await AdminAuditLogModel.find({}).lean();
    expect(audits.map(entry => entry.action).sort()).toEqual([
      'user.credits.adjusted',
      'user.signup_risk.auto_approved',
    ]);
    expect(audits.map(entry => entry.actor.kind)).toEqual(['system', 'system']);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('waits from when the payment succeeded, not from when it was started', async () => {
    const userId = await heldAccount();
    await recordPayment(userId, { ageHours: 1, startedHoursAgo: 48 });

    await sweep();

    const after = await account(userId);
    expect(after?.signupGrant?.creditsReleased).toBe(0);
    expect(after?.riskScore?.reviewState).toBe('pending');
  });

  it('pays once when both triggers race', async () => {
    const userId = await heldAccount();
    await recordPayment(userId);

    await Promise.allSettled([sweep(), autoApproveRiskReviewAfterPayment(userId, logger as never)]);
    await sweepRiskReviewAutoApprovals(logger, { maxUsers: 10, now: new Date(Date.now() + HOUR_MS) });

    const after = await account(userId);
    expect(after?.currentCredits).toBe(12);
    expect(after?.riskScore?.reviewState).toBe('approved');
    expect(await AdminAuditLogModel.countDocuments({ action: 'user.credits.adjusted' })).toBe(1);
  });

  it('pays a tranche still held after its review was approved, and leaves that approval as it was', async () => {
    const userId = await heldAccount('approved');
    await recordPayment(userId);

    expect(await sweep()).toMatchObject({ scanned: 1, approved: 0, grantsReleased: 1, failed: 0 });

    const after = await account(userId);
    expect(after?.currentCredits).toBe(12);
    expect(after?.riskScore?.reviewState).toBe('approved');
    expect(after?.riskReviewAutoApproval).toBeUndefined();
  });

  it.each<[string, (userId: string) => Promise<unknown>]>([
    ['no payment', async () => undefined],
    ['a payment that has not settled', userId => recordPayment(userId, { ageHours: 23 })],
    ['a payment above normal risk', userId => recordPayment(userId, { riskLevel: 'elevated' })],
    [
      'a blocked attempt beside a settled payment',
      async userId => {
        await recordPayment(userId);
        await recordPayment(userId, { radarBlocked: true });
      },
    ],
    [
      'a card another account used',
      async userId => {
        await recordPayment(userId);
        await recordPayment('another-account');
      },
    ],
    [
      'a refund',
      async userId => {
        await recordPayment(userId);
        await set(userId, { 'signupGrant.unlockForfeited': { cause: 'refund', at: new Date() } });
      },
    ],
    [
      'a dispute',
      async userId => {
        await recordPayment(userId);
        await set(userId, { disputePending: true });
      },
    ],
    [
      'a fraud warning',
      async userId => {
        await recordPayment(userId);
        await set(userId, { paymentRiskEventAt: new Date() });
      },
    ],
    [
      'a suspended account',
      async userId => {
        await recordPayment(userId);
        await set(userId, { 'moderation.status': 'suspended' });
      },
    ],
    [
      'an account whose grants an admin blocked',
      async userId => {
        await recordPayment(userId);
        await set(userId, { 'signupGrant.blocked': { at: new Date() } });
      },
    ],
    [
      'a review an admin reopened',
      async userId => {
        await recordPayment(userId);
        await set(userId, { riskReviewReopenedAt: new Date() });
      },
    ],
    [
      'a signup domain hold',
      async userId => {
        await recordPayment(userId);
        protection.current = {
          mode: 'observe',
          repository: {
            findReview: async () => ({ status: 'held_pending_review' }),
            isOrganizationDomain: async () => false,
          },
        };
      },
    ],
    [
      'the settled payment rule turned off',
      async userId => {
        await recordPayment(userId);
        settings.current = { signupRiskAutoApproval: { settledPayment: { enabled: false } } };
      },
    ],
  ])('keeps the tranche held and the review pending with %s', async (_label, arrange) => {
    const userId = await heldAccount();
    await arrange(userId);

    for (const { run } of TRIGGERS) await run(userId);

    const after = await account(userId);
    expect(after?.currentCredits ?? 0).toBe(0);
    expect(after?.signupGrant).toMatchObject({ stage: 'signup', creditsReleased: 0 });
    expect(after?.riskScore?.reviewState).toBe('pending');
    expect(await AdminAuditLogModel.countDocuments({})).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('never releases on the quiet-account rule', async () => {
    const userId = await heldAccount();
    const rules = SignupRiskAutoApprovalSchema.parse({
      settledPayment: { enabled: false },
      quietAccount: { enabled: true },
    });

    const result = await autoApproveRiskReview(userId, {
      rules,
      trigger: 'cron/signupGrantHeldRelease',
      now: new Date(Date.now() + 60 * 24 * HOUR_MS),
    });

    expect(result).toEqual({ outcome: 'skipped', reason: 'grant_held' });
    expect((await account(userId))?.currentCredits ?? 0).toBe(0);
  });
});

describe('AI access while the signup tranche is held', () => {
  const scored = (userId: string, needsReview: boolean) =>
    userRepository.setRiskScore(userId, {
      score: needsReview ? 90 : 5,
      signals: [],
      computedAt: new Date(),
      reviewState: 'pending',
      ...(needsReview ? {} : { reviewCause: 'grant_hold' as const }),
    });
  const buyCredits = (userId: string) =>
    creditService.addCredits(
      {
        type: 'purchase',
        ownerId: userId,
        ownerType: CreditHolderType.User,
        amount: 500,
        credits: 100,
        status: CreditPurchaseStatus.Completed,
        stripePaymentIntentId: `synthetic-purchase-${paymentCount++}`,
        packageId: 'synthetic-pack',
      },
      {
        db: { creditTransactions: creditTransactionRepository },
        creditHolderMethods: userRepository,
        balanceCap: 'exempt',
      }
    );
  const allowed = async (userId: string) => {
    const user = await userRepository.findById(userId);
    try {
      assertAiAccessAllowed(user!);
      return true;
    } catch {
      return false;
    }
  };

  it('stays off without a purchase', async () => {
    const userId = await heldAccount();
    expect((await account(userId))?.riskScore?.reviewCause).toBe('grant_hold');
    expect(await allowed(userId)).toBe(false);
  });

  it('turns on with a purchase, and leaves the free credits unreleased', async () => {
    const userId = await heldAccount();
    await scored(userId, false);
    await buyCredits(userId);

    expect(await allowed(userId)).toBe(true);
    const after = await account(userId);
    expect(after?.currentCredits).toBe(100);
    expect(after?.signupGrant).toMatchObject({ stage: 'signup', creditsReleased: 0 });
    expect(after?.riskScore?.reviewState).toBe('pending');
  });

  it('turns on with a paid plan invoice, and leaves the free credits unreleased', async () => {
    const userId = await heldAccount();
    await unlockSignupGrantFromSubscription(userId);

    expect(await allowed(userId)).toBe(true);
    expect((await account(userId))?.signupGrant).toMatchObject({
      creditsReleased: 0,
      heldUnlock: { reason: 'subscription' },
    });
  });

  it.each([
    ['before', true],
    ['after', false],
  ])('stays off when the score needs review %s the purchase', async (_label, scoreFirst) => {
    const userId = await heldAccount();
    if (scoreFirst) await scored(userId, true);
    await buyCredits(userId);
    if (!scoreFirst) await scored(userId, true);
    await scored(userId, false);

    expect(await allowed(userId)).toBe(false);
  });

  it('stays off for a score review with no grant hold', async () => {
    const userId = await heldAccount();
    await set(userId, { 'signupGrant.creditsReleased': 12, 'riskScore.reviewState': 'none' });
    await scored(userId, true);
    await buyCredits(userId);

    expect(await allowed(userId)).toBe(false);
  });

  it.each([
    ['credit pack', buyCredits],
    ['plan', (userId: string) => unlockSignupGrantFromSubscription(userId)],
  ])('turns off again when the %s payment is disputed', async (_label, pay) => {
    const userId = await heldAccount();
    await pay(userId);
    expect(await allowed(userId)).toBe(true);

    await forfeitSignupUnlock(userId, 'dispute', logger);

    expect(await allowed(userId)).toBe(false);
  });

  it('turns off again when an admin reopens the review', async () => {
    const userId = await heldAccount();
    await buyCredits(userId);
    await userRepository.setRiskReviewState(userId, 'pending', 'approved');
    await userRepository.setRiskReviewState(userId, 'approved', 'pending');

    expect(await allowed(userId)).toBe(false);
  });
});
