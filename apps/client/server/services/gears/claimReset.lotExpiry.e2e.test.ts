import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import {
  assignConsumptionFIFO,
  computeConsumption,
  creditExpiryDescriptionPrefix,
  CreditHolderType,
} from '@bike4mind/common';
import { withTransaction } from '@bike4mind/db-core';
import {
  AdminSettings,
  CreditLot,
  CreditTransaction,
  GearPromotion,
  GearPromotionEarning,
  User,
  creditLotRepository,
  creditTransactionRepository,
  userRepository,
} from '@bike4mind/database';
import { creditService } from '@bike4mind/services';
import { buildCreditRewardAdapters } from '@bike4mind/server-utils/credits/creditRewardAdapters';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import { listGearClaims, resetGearClaim, type GearClaimResetRecord } from './claimReset';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const DAY_MS = 24 * 60 * 60 * 1000;
const inDays = (days: number) => new Date(Date.now() + days * DAY_MS);
const PROMO = 'voice-dec18';
const REWARD = 250;
const GEAR = { kind: 'gear', key: 'voice' } as const;
const BONUS = { kind: 'promotion', key: PROMO } as const;
type Item = typeof GEAR | typeof BONUS;
let mongo: Awaited<ReturnType<typeof createMongoReplSet>>;

beforeAll(async () => {
  mongo = await createMongoReplSet();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
beforeEach(async () => {
  await AdminSettings.create({ settingName: 'signupGrantTricklePoolDaily', settingValue: '1000000000' });
});
afterEach(async () => {
  await mongoose.connection.dropDatabase();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop({ doCleanup: false });
});

/** A user whose other credits sit in one purchased lot. */
const seedUser = async (purchased: number, purchaseExpiresAt = inDays(365)) => {
  const user = await User.create({
    username: `reset-${randomUUID()}`,
    name: 'Reset fixture',
    currentCredits: purchased,
    emailVerified: true,
  });
  await CreditLot.create({
    ownerId: user.id,
    ownerType: CreditHolderType.User,
    source: 'pack',
    amount: purchased,
    expiresAt: purchaseExpiresAt,
  });
  return user.id as string;
};

const txIdOf = (userId: string, item: Item) =>
  item.kind === 'gear' ? `gear-unlock:${userId}:${item.key}` : `gear-promo:${item.key}:${userId}`;

const pay = async (userId: string, item: Item) => {
  const paid = await creditService.payCreditReward(
    {
      transactionId: txIdOf(userId, item),
      userId,
      credits: REWARD,
      source: item.kind === 'gear' ? 'gear' : 'gear_promotion',
      reason: `${item.kind}: ${item.key}`,
      description: `Reward: ${item.key}`,
    },
    buildCreditRewardAdapters()
  );
  expect(paid.outcome).toBe('paid');
};

const seedCountedBonus = async (userId: string) => {
  const campaignRef = { channel: 'email', id: 'job-1' };
  await GearPromotion.create({
    key: PROMO,
    title: 'Winter voice bonus',
    campaignRef,
    trigger: { kind: 'action', action: 'b4m.voice.call_completed', params: { minConnectedSeconds: 30 } },
    reward: { kind: 'credits', amount: REWARD },
    pool: { maxCredits: 250_000 },
    granted: { credits: REWARD, claims: 1 },
    startsAt: inDays(-1),
    endsAt: inDays(6),
    status: 'active',
  });
  await GearPromotionEarning.create({ campaignRef, userId, credits: REWARD });
};

const spend = (userId: string, credits: number) => userRepository.incrementCredits(userId, -credits);

/**
 * The daily sweep's writes for one user. Must stay in sync with processHolder in
 * apps/workers/src/cron/creditLotSweep.ts, which this app must not import; the ledger row it writes is
 * checked against expiredCreditsByLot in creditLotSweep.e2e.test.ts there.
 */
const sweep = (ownerId: string, now: Date, whileOpen: () => Promise<void> = async () => {}) =>
  withTransaction(async () => {
    let balance = (await userRepository.findById(ownerId))?.currentCredits ?? 0;
    if (balance <= 0) return;
    const lots = await creditLotRepository.findByOwner(ownerId, CreditHolderType.User);
    for (const { lot, consumedAssigned } of assignConsumptionFIFO(lots, computeConsumption(lots, balance))) {
      const isStale = lot.expiresAt.getTime() <= now.getTime();
      const expiring = isStale && !lot.settledAt ? Math.min(lot.amount - consumedAssigned, balance) : 0;
      if (expiring > 0) {
        await creditService.subtractCredits(
          {
            type: 'generic_deduct',
            ownerId,
            ownerType: CreditHolderType.User,
            credits: expiring,
            reason: 'credit_expiry',
            description: `${creditExpiryDescriptionPrefix(lot.id)}source: ${lot.source}) expired`,
          },
          { db: { creditTransactions: creditTransactionRepository }, creditHolderMethods: userRepository }
        );
        balance -= expiring;
      }
      await creditLotRepository.update({
        id: lot.id,
        consumedAssigned: isStale ? lot.amount : consumedAssigned,
        ...(isStale && !lot.settledAt && { settledAt: now }),
      });
    }
    await whileOpen();
  });
const balanceOf = async (userId: string) => (await User.findById(userId).lean())?.currentCredits ?? 0;
const rewardLots = (ownerId: string) => CreditLot.find({ ownerId, source: 'promo' }).lean();
const reversals = (ownerId: string) => CreditTransaction.find({ ownerId, reason: 'gear_claim_reset' }).lean();
const list = async (userId: string, balance: number) =>
  (await listGearClaims(userId, { balance, actorBlock: null })).claims;

const reset = async (userId: string, item: Item, whileOpen: () => Promise<void> = async () => {}) => {
  const records: GearClaimResetRecord[] = [];
  const result = await resetGearClaim({
    userId,
    item,
    actorId: 'admin-1',
    reason: 'QA retest',
    audit: async record => {
      records.push(record);
      await whileOpen();
    },
  });
  return { result, record: records.at(-1) };
};

describe('gear claim reset and lot expiry', () => {
  it('takes nothing back from a reward that expired whole', async () => {
    const userId = await seedUser(1_000);
    await pay(userId, GEAR);
    await sweep(userId, inDays(91));
    expect(await balanceOf(userId)).toBe(1_000);

    expect(await list(userId, 0)).toEqual([
      expect.objectContaining({ credits: 250, expiredCredits: 250, resettable: true, blockedReason: null }),
    ]);
    const { result, record } = await reset(userId, GEAR);

    expect(result).toEqual({
      outcome: 'reset',
      was: 'paid',
      creditsTakenBack: 0,
      creditsExpired: 250,
      balance: 1_000,
    });
    expect(record).toEqual({ was: 'paid', creditsTakenBack: 0, creditsExpired: 250, resetId: expect.any(String) });
    expect(await balanceOf(userId)).toBe(1_000);
    expect(await reversals(userId)).toEqual([]);
  });

  it('takes back only what did not expire, and un-counts the whole bonus', async () => {
    const userId = await seedUser(1_000);
    await seedCountedBonus(userId);
    await pay(userId, BONUS);
    await spend(userId, 100);
    await sweep(userId, inDays(91));
    expect(await balanceOf(userId)).toBe(1_000);

    expect(await list(userId, 100)).toEqual([
      expect.objectContaining({ credits: 250, expiredCredits: 150, resettable: true }),
    ]);
    const blockedReason =
      'Balance is 99, below the 100 credits of this claim that did not expire. Adjust credits first, then reset.';
    expect(await list(userId, 99)).toEqual([expect.objectContaining({ resettable: false, blockedReason })]);

    const { result, record } = await reset(userId, BONUS);

    expect(result).toMatchObject({ creditsTakenBack: 100, creditsExpired: 150, balance: 900 });
    expect(await balanceOf(userId)).toBe(900);
    const [reversal] = await reversals(userId);
    expect(reversal).toMatchObject({ credits: -100, metadata: { expiredCredits: 150 } });
    expect(record).toMatchObject({
      creditsTakenBack: 100,
      creditsExpired: 150,
      creditTransactionId: String(reversal._id),
    });
    expect((await GearPromotion.findOne({ key: PROMO }).lean())?.granted).toEqual({ credits: 0, claims: 0 });
    expect((await GearPromotionEarning.findOne({ userId }).lean())?.credits).toBe(0);
    expect(await rewardLots(userId)).toMatchObject([{ amount: 150, consumedAssigned: 150 }]);
    // The purchased lot keeps exactly what is left of it.
    await sweep(userId, inDays(92));
    expect(await balanceOf(userId)).toBe(900);
    expect(await CreditLot.findOne({ ownerId: userId, source: 'pack' }).lean()).toMatchObject({
      amount: 1_000,
      consumedAssigned: 100,
    });
  });

  it('refuses, changing nothing, when the balance is below what did not expire', async () => {
    const userId = await seedUser(0);
    await pay(userId, GEAR);
    await spend(userId, 100);
    await sweep(userId, inDays(91));
    const lots = await rewardLots(userId);

    await expect(reset(userId, GEAR)).rejects.toMatchObject({
      statusCode: 409,
      message:
        'Balance is 0, below the 100 credits of this claim that did not expire. Adjust credits first, then reset.',
    });
    expect(await rewardLots(userId)).toEqual(lots);
  });

  it('retires the lot of a reward reset before it expired, so its expiry is not charged elsewhere', async () => {
    const userId = await seedUser(400, inDays(30));
    await pay(userId, GEAR);
    expect((await reset(userId, GEAR)).result).toMatchObject({ creditsTakenBack: 250, balance: 400 });
    expect(await rewardLots(userId)).toMatchObject([{ amount: 0, consumedAssigned: 0 }]);

    // All 400 left are the purchased lot's, so they all expire with it.
    await sweep(userId, inDays(31));
    expect(await balanceOf(userId)).toBe(0);
  });

  it('takes a part already spent from the other credits, once, when the lot was not swept yet', async () => {
    const userId = await seedUser(1_000);
    await pay(userId, GEAR);
    await spend(userId, 100);

    expect((await reset(userId, GEAR)).result).toEqual({
      outcome: 'reset',
      was: 'paid',
      creditsTakenBack: 250,
      balance: 900,
    });
    await sweep(userId, inDays(91));
    expect(await balanceOf(userId)).toBe(900);
  });

  it.each([
    ['naming their ledger rows', false],
    ['stamped before lots named one', true],
  ])('gives a gear and its bonus of the same amount a lot each, %s', async (_label, isOld) => {
    const userId = await seedUser(1_000);
    await seedCountedBonus(userId);
    await pay(userId, GEAR);
    await pay(userId, BONUS);
    if (isOld) await CreditLot.collection.updateMany({ ownerId: userId }, { $unset: { creditTransactionId: 1 } });
    await spend(userId, 100);
    await sweep(userId, inDays(91));
    expect(await balanceOf(userId)).toBe(1_000);

    const before = await list(userId, 1_000);
    expect(before.map(claim => claim.expiredCredits).sort()).toEqual([150, 250]);
    for (const item of [GEAR, BONUS]) {
      const shown = before.find(claim => claim.kind === item.kind)!;
      expect((await reset(userId, item)).result).toMatchObject({
        creditsTakenBack: shown.credits - shown.expiredCredits!,
        creditsExpired: shown.expiredCredits,
      });
    }
    expect(await balanceOf(userId)).toBe(900);
  });

  it('takes a claim that has no lot back in full', async () => {
    const userId = await seedUser(1_000);
    await pay(userId, GEAR);
    await CreditLot.deleteMany({ ownerId: userId, source: 'promo' });

    expect((await reset(userId, GEAR)).result).toMatchObject({ creditsTakenBack: 250, balance: 1_000 });
  });

  describe('when another grant pays the same amount', () => {
    const grantSame = async (userId: string) => {
      const before = new Set((await rewardLots(userId)).map(lot => String(lot._id)));
      const { heldRewards: _heldRewards, users: _users, ...adapters } = buildCreditRewardAdapters();
      await creditService.addCredits(
        {
          type: 'generic_add',
          ownerId: userId,
          ownerType: CreditHolderType.User,
          credits: REWARD,
          reason: 'referral_reward',
          description: 'Referral reward',
        },
        { ...adapters, balanceCap: 'enforce' }
      );
      return (await rewardLots(userId)).find(lot => !before.has(String(lot._id)))!;
    };
    const stampedLate = (id: unknown, ms: number) =>
      CreditLot.collection.updateOne({ _id: id as mongoose.Types.ObjectId }, [
        { $set: { createdAt: { $add: ['$createdAt', ms] } } },
      ]);

    it('reduces the lot the claim paid, not one stamped before it', async () => {
      const userId = await seedUser(1_000);
      await pay(userId, GEAR);
      const [own] = await rewardLots(userId);
      const other = await grantSame(userId);
      await stampedLate(own._id, 10_000);

      await reset(userId, GEAR);

      expect(await CreditLot.findById(own._id).lean()).toMatchObject({ amount: 0 });
      expect(await CreditLot.findById(other._id).lean()).toMatchObject({ amount: REWARD });
    });

    it('leaves the other lot alone when the claim has none, and says so in the audit record', async () => {
      const userId = await seedUser(1_000);
      await pay(userId, GEAR);
      await CreditLot.deleteMany({ ownerId: userId, source: 'promo' });
      const other = await grantSame(userId);
      await sweep(userId, inDays(91));

      expect(await list(userId, 1_000)).toEqual([expect.not.objectContaining({ expiredCredits: expect.anything() })]);
      const { result, record } = await reset(userId, GEAR);

      expect(result).toMatchObject({ creditsTakenBack: REWARD });
      expect(record).toMatchObject({ creditsTakenBack: REWARD, creditLotMissing: true });
      expect(await CreditLot.findById(other._id).lean()).toMatchObject({ amount: REWARD });
    });

    it('finds a lot stamped long after the payout, so its expired credits are not taken again', async () => {
      const userId = await seedUser(1_000);
      await pay(userId, GEAR);
      const [own] = await rewardLots(userId);
      await stampedLate(own._id, 5 * 60_000);
      await sweep(userId, inDays(91));

      const { result, record } = await reset(userId, GEAR);

      expect(result).toMatchObject({ creditsTakenBack: 0, creditsExpired: REWARD, balance: 1_000 });
      expect(record).not.toHaveProperty('creditLotMissing');
    });

    it.each([
      ['names its ledger row', false],
      ['was stamped before lots named one', true],
    ])('resets a second claim without touching the first one when the lot %s', async (_label, isOld) => {
      const userId = await seedUser(1_000);
      const forget = () =>
        isOld &&
        CreditLot.collection.updateMany(
          { ownerId: userId, amount: { $gt: 0 } },
          { $unset: { creditTransactionId: 1 } }
        );
      await pay(userId, GEAR);
      await forget();
      await reset(userId, GEAR);
      const [first] = await rewardLots(userId);
      const row = await CreditTransaction.findOne({ transactionId: /^gear-claim-reset:/ }).lean();
      expect(first).toMatchObject({ amount: 0, creditTransactionId: String(row!._id) });
      expect(first.stripeRef).toBeUndefined();

      await pay(userId, GEAR);
      await forget();
      expect((await reset(userId, GEAR)).result).toMatchObject({ creditsTakenBack: REWARD, balance: 1_000 });

      const lots = await rewardLots(userId);
      expect(lots.map(lot => lot.amount)).toEqual([0, 0]);
      expect(new Set(lots.map(lot => lot.creditTransactionId)).size).toBe(2);
      await sweep(userId, inDays(91));
      expect(await balanceOf(userId)).toBe(1_000);
    });
  });

  it.each(['reset', 'sweep'] as const)(
    'takes the reward once when a %s is still open as the other runs',
    async first => {
      const userId = await seedUser(1_000);
      await pay(userId, GEAR);
      await spend(userId, 100);
      let reached!: () => void;
      const opened = new Promise<void>(resolve => (reached = resolve));
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      const holdOpen = async () => {
        reached();
        await released;
      };

      let sweeping: Promise<unknown>;
      let resetting: ReturnType<typeof reset>;
      if (first === 'reset') {
        resetting = reset(userId, GEAR, holdOpen);
        await opened;
        sweeping = sweep(userId, inDays(91));
      } else {
        sweeping = sweep(userId, inDays(91), holdOpen);
        await opened;
        resetting = reset(userId, GEAR);
      }
      await Promise.race([sweeping, resetting, new Promise(resolve => setTimeout(resolve, 1000))]);
      release();
      const [{ result }] = await Promise.all([resetting, sweeping]);

      expect(result).toMatchObject(
        first === 'reset' ? { creditsTakenBack: 250 } : { creditsTakenBack: 100, creditsExpired: 150 }
      );
      // 1,000 purchased, plus the reward, less the reward and the 100 spent.
      expect(await balanceOf(userId)).toBe(900);
      await sweep(userId, inDays(92));
      expect(await balanceOf(userId)).toBe(900);
    }
  );
});
