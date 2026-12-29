import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import mongoose from 'mongoose';
import { withTransaction } from '@bike4mind/db-core';
import { randomUUID } from 'node:crypto';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import {
  User,
  CreditTransaction,
  AdminSettings,
  UsageEvent,
  VoiceCall,
  EmailSendAttempt,
  GearPromotion,
  GearPromotionCampaign,
  GearPromotionEarning,
} from '@bike4mind/database';
import { adminGearClaimsSchema, USER_CREDIT_BALANCE_CAP } from '@bike4mind/common';
import { creditService } from '@bike4mind/services';
import { signupGrantBudgetDay, signupGrantBudgetKey } from '@bike4mind/services/userService/signupGrantBudget';
import { signupGrantBudgetRepository } from '@bike4mind/database/models/auth/SignupGrantBudgetModel';
import {
  HeldCreditRewardModel,
  heldCreditRewardRepository,
} from '@bike4mind/database/models/billing/HeldCreditRewardModel';
import { buildCreditRewardAdapters } from '@bike4mind/server-utils/credits/creditRewardAdapters';
import { GEAR_PRESENTATION } from '@client/lib/gears/presentation';
import { listGearClaims, resetGearClaim, type GearClaimItem, type GearClaimResetRecord } from './claimReset';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

// Claims are made through the real claim handler, so a reset is tested against the rows it really writes.
// Only baseApi, to reach that handler, and the staff domain list are mocked.

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
const mockRefs = vi.hoisted(() => ({ postHandler: null as null | Handler }));

vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    post: (fn: Handler) => {
      mockRefs.postHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

// Vitest compiles process.env in source to {}, so the staff domains are set here.
vi.mock('@bike4mind/common', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/common')>()),
  parseInternalStaffDomains: () => ['staff.example'],
}));

const DAY_MS = 24 * 60 * 60 * 1000;
const JOB_ID = 'job-newsletter-1';
const PROMO = 'voice-dec18';
const GEAR: GearClaimItem = { kind: 'gear', key: 'voice' };
const BONUS: GearClaimItem = { kind: 'promotion', key: PROMO };

let replSet: MongoMemoryReplSet;
let post: Handler;

beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  await import('../../../pages/api/gears/claim');
  await settleAutoIndexBuilds(mongoose);
  post = mockRefs.postHandler!;
});

afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});

beforeEach(async () => {
  // dropDatabase removes the unique transactionId indexes that stop a second payout.
  await Promise.all([
    CreditTransaction.createIndexes(),
    HeldCreditRewardModel.createIndexes(),
    GearPromotion.createIndexes(),
    GearPromotionCampaign.createIndexes(),
    GearPromotionEarning.createIndexes(),
  ]);
  await AdminSettings.create({ settingName: 'signupGrantTricklePoolDaily', settingValue: '1000000000' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await mongoose.connection.dropDatabase();
});

const setDailyPool = (settingValue: string) =>
  AdminSettings.updateOne({ settingName: 'signupGrantTricklePoolDaily' }, { settingValue });

/** A campaign recipient who finished a voice call: the voice gear (250) and its bonus (250) are both ready. */
const seedReadyRecipient = async (currentCredits = 0) => {
  const user = await User.create({
    name: 'Recipient',
    username: `recipient-${randomUUID().slice(0, 8)}`,
    email: `user-${randomUUID()}@example.com`,
    password: null,
    hasUsablePassword: false,
    currentCredits,
    emailVerified: true,
    createdAt: new Date(Date.now() - 30 * DAY_MS),
  });
  await EmailSendAttempt.create({
    jobId: JOB_ID,
    recipientId: user.id,
    recipientType: 'user',
    recipientEmail: 'recipient@example.com',
    trackingToken: randomUUID(),
    status: 'delivered',
  });
  const endedAt = new Date(Date.now() - 60_000);
  const connectedAt = new Date(endedAt.getTime() - 45_000);
  // Raw: the model's write validator wants a full billing record.
  await UsageEvent.collection.insertOne({
    userId: user.id,
    feature: 'voice',
    provider: 'elevenlabs',
    model: 'conversational',
    creditsCharged: 20,
    status: 'ok',
    createdAt: endedAt,
  });
  await VoiceCall.create({
    callId: `${randomUUID()}:${connectedAt.toISOString()}`,
    userId: user.id,
    sessionId: randomUUID(),
    provider: 'elevenlabs',
    connectedAt,
    endedAt,
    connectedSeconds: 45,
    chargedCredits: 20,
  });
  return user;
};

const seedPromotion = (key = PROMO) =>
  GearPromotion.create({
    key,
    title: 'Winter voice bonus',
    campaignRef: { channel: 'email', id: JOB_ID },
    trigger: { kind: 'action', action: 'b4m.voice.call_completed', params: { minConnectedSeconds: 30 } },
    reward: { kind: 'credits', amount: 250 },
    pool: { maxCredits: 250_000 },
    startsAt: new Date(Date.now() - DAY_MS),
    endsAt: new Date(Date.now() + 6 * DAY_MS),
    status: 'active',
  });

const claim = async (userId: string, item: GearClaimItem) => {
  const body = { key: 'voice', ...(item.kind === 'promotion' && { promotion: item.key }) };
  const { req, res } = createMocks({ method: 'POST', body });
  (req as unknown as { user: { id: string } }).user = { id: userId };
  await post(req, res);
  return { status: res._getStatusCode(), body: res._getJSONData() };
};

const noAudit = async () => {};
const reset = (userId: string, item: GearClaimItem, audit: (record: GearClaimResetRecord) => Promise<void> = noAudit) =>
  resetGearClaim({ userId, item, actorId: 'admin-1', reason: 'QA retest', audit });

const releaseQueue = () => creditService.releaseHeldCreditRewards(buildCreditRewardAdapters(), { limit: 10 });

const balanceOf = async (userId: string) => (await User.findById(userId).lean())?.currentCredits;
const setBalance = (userId: string, currentCredits: number) =>
  User.updateOne({ _id: userId }, { $set: { currentCredits } });
const totals = async (userId: string) => {
  const promotion = await GearPromotion.findOne({ key: PROMO }).lean();
  const earning = await GearPromotionEarning.findOne({ userId }).lean();
  return { credits: promotion?.granted.credits, claims: promotion?.granted.claims, earned: earning?.credits };
};
const spentToday = () =>
  signupGrantBudgetRepository.getSpent(signupGrantBudgetKey('trickle', signupGrantBudgetDay(new Date())));
const debits = (userId: string) => CreditTransaction.find({ ownerId: userId, type: 'generic_deduct' }).lean();

/** Every row a reset may touch, to prove that a refused one changed nothing. */
const snapshot = async (userId: string) => ({
  balance: await balanceOf(userId),
  ledger: await CreditTransaction.find({ ownerId: userId }).sort({ _id: 1 }).lean(),
  held: await HeldCreditRewardModel.find({ userId }).sort({ _id: 1 }).lean(),
  totals: await totals(userId),
  spent: await spentToday(),
});

describe('resetGearClaim', () => {
  it('takes back a paid gear reward and lets the same day pay it again, once', async () => {
    const user = await seedReadyRecipient(40);
    expect((await claim(user.id, GEAR)).body).toEqual({ key: 'voice', creditsAwarded: 250 });
    const original = await CreditTransaction.findOne({ transactionId: `gear-unlock:${user.id}:voice` }).lean();
    const records: GearClaimResetRecord[] = [];

    expect(await reset(user.id, GEAR, async record => void records.push(record))).toEqual({
      outcome: 'reset',
      was: 'paid',
      creditsTakenBack: 250,
      balance: 40,
    });

    expect(await balanceOf(user.id)).toBe(40);
    const [debit, ...others] = await debits(user.id);
    expect(others).toEqual([]);
    expect(debit).toMatchObject({
      credits: -250,
      reason: 'gear_claim_reset',
      metadata: { originalTransactionId: String(original!._id), actorId: 'admin-1', note: 'QA retest' },
    });
    // The original row stays, off the claim's id.
    const kept = await CreditTransaction.findById(original!._id).lean();
    expect(kept?.credits).toBe(250);
    expect((kept as { transactionId?: string }).transactionId).toMatch(
      new RegExp(`^gear-claim-reset:${user.id}:gear:voice:`)
    );
    expect(records.at(-1)).toMatchObject({
      was: 'paid',
      creditsTakenBack: 250,
      creditTransactionId: String(debit._id),
    });
    expect(await spentToday()).toBe(0);

    // Paid, not queued: the first payout's budget draw was handed back.
    expect(await claim(user.id, GEAR)).toEqual({ status: 200, body: { key: 'voice', creditsAwarded: 250 } });
    expect((await claim(user.id, GEAR)).body).toEqual({ key: 'voice', alreadyClaimed: true });
    expect(await balanceOf(user.id)).toBe(290);
  });

  it('un-counts a paid bonus and leaves the gear reward claimed', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    await claim(user.id, BONUS);
    expect(await totals(user.id)).toEqual({ credits: 250, claims: 1, earned: 250 });

    expect(await reset(user.id, BONUS)).toMatchObject({ was: 'paid', creditsTakenBack: 250, balance: 250 });
    expect(await totals(user.id)).toEqual({ credits: 0, claims: 0, earned: 0 });

    expect((await claim(user.id, BONUS)).body).toMatchObject({ creditsAwarded: 250, promotionState: 'claimed' });
    expect(await balanceOf(user.id)).toBe(500);
    expect(await totals(user.id)).toEqual({ credits: 250, claims: 1, earned: 250 });
  });

  it.each(['paid', 'queued'])('un-counts a %s staff bonus from the staff totals after an email change', async was => {
    if (was === 'queued') await setDailyPool('0');
    await seedPromotion();
    const user = await seedReadyRecipient();
    await User.updateOne({ _id: user.id }, { $set: { email: `ann-${randomUUID()}@staff.example` } });
    await claim(user.id, BONUS);
    const grantedNow = async () => (await GearPromotion.findOne({ key: PROMO }).lean())?.granted;
    expect(await grantedNow()).toEqual({ credits: 250, claims: 1, staffCredits: 250, staffClaims: 1 });

    await User.updateOne({ _id: user.id }, { $set: { email: `ann-${randomUUID()}@example.com` } });
    expect(await reset(user.id, BONUS)).toMatchObject({ was });
    expect(await grantedNow()).toEqual({ credits: 0, claims: 0, staffCredits: 0, staffClaims: 0 });
  });

  it("leaves another person's staff totals alone when a customer's bonus is reset", async () => {
    await seedPromotion();
    const staff = await seedReadyRecipient();
    await User.updateOne({ _id: staff.id }, { $set: { email: `ann-${randomUUID()}@staff.example` } });
    const customer = await seedReadyRecipient();
    await claim(staff.id, BONUS);
    await claim(customer.id, BONUS);
    const grantedNow = async () => (await GearPromotion.findOne({ key: PROMO }).lean())?.granted;
    expect(await grantedNow()).toEqual({ credits: 500, claims: 2, staffCredits: 250, staffClaims: 1 });

    expect(await reset(customer.id, BONUS)).toMatchObject({ was: 'paid' });
    expect(await grantedNow()).toEqual({ credits: 250, claims: 1, staffCredits: 250, staffClaims: 1 });
  });

  it.each(['held', 'paused'])('cancels a queued bonus whose row is %s, taking nothing back', async status => {
    await setDailyPool('0');
    await seedPromotion();
    const user = await seedReadyRecipient(70);
    expect((await claim(user.id, BONUS)).status).toBe(202);
    if (status === 'paused') await heldCreditRewardRepository.pauseForUser(user.id);
    expect(await totals(user.id)).toEqual({ credits: 250, claims: 1, earned: 250 });

    const records: GearClaimResetRecord[] = [];
    expect(await reset(user.id, BONUS, async record => void records.push(record))).toEqual({
      outcome: 'reset',
      was: 'queued',
      creditsTakenBack: 0,
      balance: 70,
    });
    expect(records.at(-1)).toMatchObject({ was: 'queued', creditsTakenBack: 0, creditsCancelled: 250 });

    expect(await totals(user.id)).toEqual({ credits: 0, claims: 0, earned: 0 });
    expect(await debits(user.id)).toEqual([]);
    expect(await HeldCreditRewardModel.findOne({ transactionId: /^gear-claim-reset:/ }).lean()).toMatchObject({
      status: 'void',
    });
    await reset(user.id, GEAR);
    await setDailyPool('1000000000');
    // The cancelled rows never pay.
    expect((await releaseQueue()).paid).toBe(0);
    expect((await claim(user.id, BONUS)).body).toMatchObject({ creditsAwarded: 500 });
  });

  it('resets a bonus that was queued and then paid', async () => {
    await setDailyPool('0');
    await seedPromotion();
    const user = await seedReadyRecipient();
    await claim(user.id, BONUS);
    await setDailyPool('1000000000');
    expect((await releaseQueue()).paid).toBe(2);
    expect(await balanceOf(user.id)).toBe(500);

    expect(await reset(user.id, BONUS)).toMatchObject({ was: 'paid', creditsTakenBack: 250, balance: 250 });
    expect(await totals(user.id)).toEqual({ credits: 0, claims: 0, earned: 0 });
    // The settled queue row keeps saying it was paid, and no longer blocks the next claim.
    expect(
      await HeldCreditRewardModel.findOne({ transactionId: /^gear-claim-reset:.*:promotion:/ }).lean()
    ).toMatchObject({ status: 'paid' });
    expect((await claim(user.id, BONUS)).body).toMatchObject({ creditsAwarded: 250, promotionState: 'claimed' });
  });

  it('debits and un-counts what the credit cap let through, and refunds the full budget draw', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient(USER_CREDIT_BALANCE_CAP - 300);
    // The gear's 250 fits, then 50 of the bonus's 250.
    await claim(user.id, BONUS);
    expect(await totals(user.id)).toEqual({ credits: 50, claims: 1, earned: 50 });
    expect(await spentToday()).toBe(500);

    expect(await reset(user.id, BONUS)).toMatchObject({ creditsTakenBack: 50, balance: USER_CREDIT_BALANCE_CAP - 50 });
    expect(await totals(user.id)).toEqual({ credits: 0, claims: 0, earned: 0 });
    expect(await spentToday()).toBe(250);
  });

  it('un-counts the full bonus when it was queued in full and then paid only in part', async () => {
    await setDailyPool('0');
    await seedPromotion();
    const user = await seedReadyRecipient();
    await claim(user.id, BONUS);
    await reset(user.id, GEAR);
    await setBalance(user.id, USER_CREDIT_BALANCE_CAP - 50);
    await setDailyPool('1000000000');
    expect((await releaseQueue()).paid).toBe(1);
    expect(await totals(user.id)).toEqual({ credits: 250, claims: 1, earned: 250 });

    expect(await reset(user.id, BONUS)).toMatchObject({ creditsTakenBack: 50, balance: USER_CREDIT_BALANCE_CAP - 50 });
    expect(await totals(user.id)).toEqual({ credits: 0, claims: 0, earned: 0 });
    expect(await spentToday()).toBe(0);
  });

  it('frees a claim that credited nothing, without a debit row', async () => {
    const user = await seedReadyRecipient(USER_CREDIT_BALANCE_CAP);
    await claim(user.id, GEAR);

    expect(await reset(user.id, GEAR)).toMatchObject({ was: 'paid', creditsTakenBack: 0 });
    expect(await debits(user.id)).toEqual([]);

    await setBalance(user.id, 0);
    expect((await claim(user.id, GEAR)).body).toEqual({ key: 'voice', creditsAwarded: 250 });
  });

  it('answers nothing to reset for a repeat, an unclaimed item and a refused queued reward', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    await claim(user.id, GEAR);
    await reset(user.id, GEAR);
    const audit = vi.fn(noAudit);

    let before = await snapshot(user.id);
    expect(await reset(user.id, GEAR, audit)).toEqual({ outcome: 'nothing_to_reset' });
    expect(await reset(user.id, BONUS, audit)).toEqual({ outcome: 'nothing_to_reset' });
    expect(await snapshot(user.id)).toEqual(before);

    await setDailyPool('0');
    await claim(user.id, BONUS);
    await heldCreditRewardRepository.settle(`gear-promo:${PROMO}:${user.id}`, 'void');
    before = await snapshot(user.id);
    expect(await reset(user.id, BONUS, audit)).toEqual({ outcome: 'nothing_to_reset' });
    expect(await snapshot(user.id)).toEqual(before);
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses, changing nothing, when the balance is below what the claim paid', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    await claim(user.id, BONUS);
    await setBalance(user.id, 249);
    const before = await snapshot(user.id);
    const audit = vi.fn(noAudit);

    await expect(reset(user.id, BONUS, audit)).rejects.toMatchObject({
      statusCode: 409,
      message: 'Balance is 249, below the 250 credits this claim paid. Adjust credits first, then reset.',
    });
    expect(await snapshot(user.id)).toEqual(before);
    expect(audit).not.toHaveBeenCalled();

    await setBalance(user.id, 250);
    expect(await reset(user.id, BONUS)).toMatchObject({ balance: 0 });
  });

  it('changes nothing when the audit entry cannot be written', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    await claim(user.id, BONUS);
    const before = await snapshot(user.id);

    await expect(reset(user.id, BONUS, () => Promise.reject(new Error('audit store down')))).rejects.toThrow(
      'audit store down'
    );
    expect(await snapshot(user.id)).toEqual(before);
  });

  it('refuses a user that does not exist', async () => {
    await expect(reset(String(new mongoose.Types.ObjectId()), GEAR)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('waits for a claim in flight for the same user, even with nothing to debit', async () => {
    await setDailyPool('0');
    const user = await seedReadyRecipient();
    await claim(user.id, GEAR);
    let reached!: () => void;
    const claimWritten = new Promise<void>(resolve => (reached = resolve));
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    // The write every bonus claim opens its transaction with.
    const claiming = withTransaction(async () => {
      await User.updateOne({ _id: user.id }, { $set: { updatedAt: new Date() } });
      reached();
      await released;
    });
    await claimWritten;

    const resetting = reset(user.id, GEAR);
    const first = await Promise.race([
      resetting.then(() => 'reset'),
      new Promise(resolve => setTimeout(() => resolve('waiting'), 1000)),
    ]);
    release();
    await claiming;

    expect(first).toBe('waiting');
    expect(await resetting).toMatchObject({ outcome: 'reset', was: 'queued' });
  });

  it('takes the credits back once when two resets run together', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient(1_000);
    await claim(user.id, BONUS);

    const results = await Promise.all([reset(user.id, BONUS), reset(user.id, BONUS)]);

    expect(results.map(r => r.outcome).sort()).toEqual(['nothing_to_reset', 'reset']);
    expect(await balanceOf(user.id)).toBe(1_250);
    expect(await debits(user.id)).toHaveLength(1);
    expect(await totals(user.id)).toEqual({ credits: 0, claims: 0, earned: 0 });
  });

  it.each([
    ['gear', GEAR],
    ['bonus', BONUS],
  ] as const)('never pays twice when a %s claim runs into a reset held open before commit', async (_, item) => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    await claim(user.id, GEAR);
    if (item.kind === 'promotion') await claim(user.id, BONUS);
    const paidBefore = await balanceOf(user.id);
    let reached!: () => void;
    const resetWritten = new Promise<void>(resolve => (reached = resolve));
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));

    const resetting = reset(user.id, item, async () => {
      reached();
      await released;
    });
    await resetWritten;
    const claiming = claim(user.id, item);
    await Promise.race([claiming, new Promise(resolve => setTimeout(resolve, 1000))]);
    release();

    expect(await resetting).toMatchObject({ outcome: 'reset', creditsTakenBack: 250 });
    // The claim saw the reward still claimed, or waited and claimed it again; either way the ledger agrees.
    await claiming;
    const live = await CreditTransaction.countDocuments({
      transactionId: item.kind === 'gear' ? `gear-unlock:${user.id}:voice` : `gear-promo:${PROMO}:${user.id}`,
    });
    expect(await balanceOf(user.id)).toBe(paidBefore! - 250 + live * 250);
    if (item.kind === 'promotion')
      expect(await totals(user.id)).toEqual({ credits: live * 250, claims: live, earned: live * 250 });
  });

  it('takes the payout back, or stops it, when the hourly release runs into a reset', async () => {
    await setDailyPool('0');
    await seedPromotion();
    const user = await seedReadyRecipient();
    await claim(user.id, BONUS);
    await reset(user.id, GEAR);
    await setDailyPool('1000000000');
    let reached!: () => void;
    const resetWritten = new Promise<void>(resolve => (reached = resolve));
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));

    const resetting = reset(user.id, BONUS, async () => {
      reached();
      await released;
    });
    await resetWritten;
    const releasing = releaseQueue();
    await Promise.race([releasing, new Promise(resolve => setTimeout(resolve, 1000))]);
    release();
    await Promise.all([resetting, releasing]);

    expect(await balanceOf(user.id)).toBe(0);
    expect(await totals(user.id)).toEqual({ credits: 0, claims: 0, earned: 0 });
    expect((await releaseQueue()).paid).toBe(0);
    expect(await balanceOf(user.id)).toBe(0);
    expect((await claim(user.id, BONUS)).body).toMatchObject({ promotionState: 'claimed' });
  });
});

describe('listGearClaims', () => {
  const list = async (userId: string, balance = 1_000, actorBlock: string | null = null) =>
    adminGearClaimsSchema.parse(await listGearClaims(userId, { balance, actorBlock })).claims;

  it('lists nothing for a user who claimed nothing', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    expect(await list(user.id)).toEqual([]);
  });

  it("lists a paid gear reward and bonus, and no other user's", async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    const other = await seedReadyRecipient();
    await claim(user.id, BONUS);
    const paid = { credits: 250, status: 'paid', claimedAt: expect.any(String), resettable: true, blockedReason: null };

    const claims = await list(user.id);
    expect(claims).toHaveLength(2);
    expect(claims).toEqual(
      expect.arrayContaining([
        { kind: 'gear', key: 'voice', title: `Gear: ${GEAR_PRESENTATION.voice.title}`, ...paid },
        { kind: 'promotion', key: PROMO, title: 'Winter voice bonus', ...paid },
      ])
    );
    expect(await list(other.id)).toEqual([]);
    await reset(user.id, BONUS);
    expect(await list(other.id)).toEqual([]);
  });

  it('lists a bonus whose key is also a gear key apart from that gear', async () => {
    await seedPromotion(GEAR.key);
    const user = await seedReadyRecipient();
    await claim(user.id, { kind: 'promotion', key: GEAR.key });
    expect((await list(user.id)).map(c => c.kind).sort()).toEqual(['gear', 'promotion']);
  });

  it('names a bonus without a title by its key', async () => {
    await seedPromotion();
    await GearPromotion.updateOne({ key: PROMO }, { $unset: { title: '' } });
    const user = await seedReadyRecipient();
    await claim(user.id, BONUS);
    expect((await list(user.id)).find(c => c.kind === 'promotion')?.title).toBe(PROMO);
  });

  it('lists a held or paused claim as queued and resettable at any balance, and a refused one not at all', async () => {
    await setDailyPool('0');
    await seedPromotion();
    const user = await seedReadyRecipient();
    await claim(user.id, BONUS);
    const queued = { credits: 250, status: 'queued', resettable: true, blockedReason: null };
    expect(await list(user.id, 0)).toEqual([expect.objectContaining(queued), expect.objectContaining(queued)]);

    await heldCreditRewardRepository.pauseForUser(user.id);
    expect(await list(user.id, 0)).toEqual([expect.objectContaining(queued), expect.objectContaining(queued)]);

    await heldCreditRewardRepository.resumeForUser(user.id);
    await heldCreditRewardRepository.settle(`gear-promo:${PROMO}:${user.id}`, 'void');
    expect((await list(user.id)).map(c => c.kind)).toEqual(['gear']);
  });

  it('dates a claim paid from the queue by when it was claimed', async () => {
    await setDailyPool('0');
    const user = await seedReadyRecipient();
    await claim(user.id, GEAR);
    const heldAt = new Date(Date.now() - 5 * DAY_MS);
    await HeldCreditRewardModel.updateOne({ userId: user.id }, { $set: { heldAt } });
    await setDailyPool('1000000000');
    await releaseQueue();

    expect(await list(user.id)).toEqual([expect.objectContaining({ status: 'paid', claimedAt: heldAt.toISOString() })]);
  });

  it('shows what a queued claim credited when the credit cap let only part of it land', async () => {
    await setDailyPool('0');
    const user = await seedReadyRecipient();
    await claim(user.id, GEAR);
    await setDailyPool('1000000000');
    await setBalance(user.id, USER_CREDIT_BALANCE_CAP - 100);
    await releaseQueue();
    expect(await list(user.id)).toEqual([expect.objectContaining({ status: 'paid', credits: 100 })]);

    await reset(user.id, GEAR);
    expect(await list(user.id)).toEqual([expect.objectContaining({ status: 'reset', credits: 100 })]);
  });

  it('keeps one row per item: reset, then paid once it is claimed again, then the latest reset', async () => {
    await setDailyPool('0');
    const user = await seedReadyRecipient();
    await claim(user.id, GEAR);
    await reset(user.id, GEAR);
    const isReset = { status: 'reset', resettable: false, blockedReason: null };
    expect(await list(user.id, 0, 'Not allowed')).toEqual([expect.objectContaining({ ...isReset, credits: 250 })]);

    await setDailyPool('1000000000');
    await setBalance(user.id, USER_CREDIT_BALANCE_CAP - 100);
    await claim(user.id, GEAR);
    expect(await list(user.id)).toEqual([expect.objectContaining({ status: 'paid', credits: 100 })]);

    await reset(user.id, GEAR);
    expect(await list(user.id)).toEqual([expect.objectContaining({ ...isReset, credits: 100 })]);
  });

  it('shows the latest of several resets, whatever order the rows come back in', async () => {
    const user = await seedReadyRecipient();
    for (const room of [100, 200]) {
      await setBalance(user.id, USER_CREDIT_BALANCE_CAP - room);
      await claim(user.id, GEAR);
      await reset(user.id, GEAR);
    }
    const datedBy = (credits: number, createdAt: Date) =>
      CreditTransaction.collection.updateOne({ ownerId: user.id, credits }, { $set: { createdAt } });

    await datedBy(100, new Date(Date.now() - DAY_MS));
    expect((await list(user.id)).map(c => c.credits)).toEqual([200]);
    await datedBy(200, new Date(Date.now() - 2 * DAY_MS));
    expect((await list(user.id)).map(c => c.credits)).toEqual([100]);
  });

  it('blocks a paid claim the balance does not cover, and every claim for an admin who may not reset', async () => {
    const user = await seedReadyRecipient();
    await claim(user.id, GEAR);

    expect(await list(user.id, 250)).toEqual([expect.objectContaining({ resettable: true, blockedReason: null })]);
    expect(await list(user.id, 249)).toEqual([
      expect.objectContaining({
        resettable: false,
        blockedReason: 'Balance is 249, below the 250 credits this claim paid. Adjust credits first, then reset.',
      }),
    ]);
    expect(await list(user.id, 249, 'Not your own account')).toEqual([
      expect.objectContaining({ resettable: false, blockedReason: 'Not your own account' }),
    ]);
  });

  it('puts the newest claim first', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    await claim(user.id, GEAR);
    await claim(user.id, BONUS);
    expect((await list(user.id)).map(c => c.kind)).toEqual(['promotion', 'gear']);
  });
});
