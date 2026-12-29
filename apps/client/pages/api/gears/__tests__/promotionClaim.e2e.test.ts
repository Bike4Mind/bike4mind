import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../packages/database/src/__test__/createMongoServer';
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
import { USER_CREDIT_BALANCE_CAP } from '@bike4mind/common';
import { gearPromotionRepository } from '@bike4mind/database/models/content/GearPromotionModel';
import { promotionsByGear } from '@server/services/gears/promotions';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

// Gear promotion claims against a real replica set: the gear reward, the bonus and the pool
// reservation move in one transaction, so concurrent claims pay once and never pass the pool.
// Only baseApi, to reach the handler, and the staff domain list are mocked.

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
const mockRefs = vi.hoisted(() => ({ postHandler: null as null | Handler }));
const mockEmitGearCompleted = vi.hoisted(() => vi.fn());
vi.mock('@server/analytics/gearEvents', () => ({ emitGearCompleted: mockEmitGearCompleted }));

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

let replSet: MongoMemoryReplSet;
let post: Handler;

beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  await import('../claim');
  await settleAutoIndexBuilds(mongoose);
  post = mockRefs.postHandler!;
});

afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});

beforeEach(async () => {
  // dropDatabase removes the unique transactionId index that stops a second payout.
  await CreditTransaction.createIndexes();
  await Promise.all([
    GearPromotion.createIndexes(),
    GearPromotionCampaign.createIndexes(),
    GearPromotionEarning.createIndexes(),
  ]);
  await AdminSettings.create({ settingName: 'signupGrantTricklePoolDaily', settingValue: '1000000000' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  mockEmitGearCompleted.mockReset();
  await mongoose.connection.dropDatabase();
});

const seedUser = async (email = `user-${randomUUID()}@example.com`) =>
  User.create({
    name: 'Recipient',
    username: `recipient-${randomUUID().slice(0, 8)}`,
    email,
    password: null,
    hasUsablePassword: false,
    currentCredits: 0,
    emailVerified: true,
    createdAt: new Date(Date.now() - 30 * DAY_MS),
  });

const seedPromotion = (overrides: Record<string, unknown> = {}) =>
  GearPromotion.create({
    key: 'voice-dec18',
    campaignRef: { channel: 'email', id: JOB_ID },
    trigger: { kind: 'action', action: 'b4m.voice.call_completed', params: { minConnectedSeconds: 30 } },
    reward: { kind: 'credits', amount: 250 },
    pool: { maxCredits: 250_000 },
    startsAt: new Date(Date.now() - DAY_MS),
    endsAt: new Date(Date.now() + 6 * DAY_MS),
    status: 'active',
    ...overrides,
  });

const sendTo = (userId: string, overrides: Record<string, unknown> = {}) =>
  EmailSendAttempt.create({
    jobId: JOB_ID,
    recipientId: userId,
    recipientType: 'user',
    recipientEmail: 'recipient@example.com',
    trackingToken: randomUUID(),
    status: 'delivered',
    ...overrides,
  });

// A finished call as the voice paths record it when the hold settles (settleVoiceHold.ts,
// voiceSessionEnded.ts): its charged usage row, which the Voice gear itself reads, and the
// finished-call row the promotion reads. Defaults: connected 45 s, ended a minute ago.
const voiceCall = async (
  userId: string,
  overrides: { connectedAt?: Date; endedAt?: Date; chargedCredits?: number; provider?: 'openai' | 'elevenlabs' } = {}
) => {
  const endedAt = overrides.endedAt ?? new Date(Date.now() - 60_000);
  const connectedAt = overrides.connectedAt ?? new Date(endedAt.getTime() - 45_000);
  // Raw: the model's write validator wants a full billing record.
  await UsageEvent.collection.insertOne({
    userId,
    feature: 'voice',
    provider: overrides.provider ?? 'elevenlabs',
    model: 'conversational',
    creditsCharged: overrides.chargedCredits ?? 20,
    status: 'ok',
    createdAt: endedAt,
  });
  return VoiceCall.create({
    callId: `${randomUUID()}:${connectedAt.toISOString()}`,
    userId,
    sessionId: randomUUID(),
    provider: overrides.provider ?? 'elevenlabs',
    connectedAt,
    endedAt,
    connectedSeconds: Math.floor((endedAt.getTime() - connectedAt.getTime()) / 1000),
    chargedCredits: overrides.chargedCredits ?? 20,
  });
};

// A realtime call still open: the per-response usage rows it writes while connected.
const openRealtimeCall = (userId: string) =>
  UsageEvent.collection.insertOne({
    userId,
    feature: 'voice',
    provider: 'openai',
    model: 'gpt-realtime',
    creditsCharged: 20,
    latencyMs: 120_000,
    status: 'ok',
    createdAt: new Date(),
  });

/** A recipient who finished a 45-second voice call inside the window. */
const seedReadyRecipient = async () => {
  const user = await seedUser();
  await sendTo(user.id);
  await voiceCall(user.id);
  return user;
};

const claim = async (userId: string, body: Record<string, unknown> = { key: 'voice', promotion: 'voice-dec18' }) => {
  const { req, res } = createMocks({ method: 'POST', body });
  (req as unknown as { user: { id: string } }).user = { id: userId };
  await post(req, res);
  return { status: res._getStatusCode(), body: res._getJSONData() };
};

/** What each claim since the last reset reported as completed. */
const completions = () => mockEmitGearCompleted.mock.calls.map(([, completion]) => completion);
const balanceOf = async (userId: string) => (await User.findById(userId).lean())?.currentCredits;
const granted = async (key = 'voice-dec18') => (await GearPromotion.findOne({ key }).lean())?.granted.credits;
const bonusRows = (userId: string) =>
  CreditTransaction.countDocuments({ transactionId: `gear-promo:voice-dec18:${userId}` });

describe('POST /api/gears/claim with a promotion', () => {
  it('pays the gear and the bonus together, once', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();

    expect(await claim(user.id)).toEqual({
      status: 200,
      body: { key: 'voice', promotion: 'voice-dec18', creditsAwarded: 500, promotionState: 'claimed' },
    });
    expect(await balanceOf(user.id)).toBe(500);
    expect(await bonusRows(user.id)).toBe(1);
    expect(await granted()).toBe(250);
    expect(completions()).toEqual([
      { key: 'voice', kind: 'skill', credits: 500, queued: false, promotion: 'voice-dec18' },
    ]);

    expect(await claim(user.id)).toEqual({
      status: 200,
      body: { key: 'voice', promotion: 'voice-dec18', alreadyClaimed: true, promotionState: 'claimed' },
    });
    expect(completions()).toHaveLength(1);
    expect(await balanceOf(user.id)).toBe(500);
    expect(await granted()).toBe(250);
  });

  it('still pays the gear when the bonus loses the last pool slot in a race', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    // Another claim took the last slot between this claim's check and its reservation.
    vi.spyOn(gearPromotionRepository, 'reserve').mockResolvedValueOnce(false);

    expect(await claim(user.id)).toEqual({
      status: 200,
      body: { key: 'voice', promotion: 'voice-dec18', creditsAwarded: 250, promotionRefused: 'pool_exhausted' },
    });
    expect(await balanceOf(user.id)).toBe(250);
    expect(await bonusRows(user.id)).toBe(0);
    expect(await granted()).toBe(0);
    // The gear alone was completed, so the event does not name the bonus.
    expect(completions()).toEqual([{ key: 'voice', kind: 'skill', credits: 250, queued: false }]);
  });

  it('answers only the refusal when another claim pays the gear before the bonus-refused retry', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    vi.spyOn(gearPromotionRepository, 'reserve').mockResolvedValueOnce(false);
    // The second transaction is the gear-alone retry; a gear-only claim lands just before it.
    const transaction = mongoose.connection.transaction.bind(mongoose.connection);
    vi.spyOn(mongoose.connection, 'transaction')
      .mockImplementationOnce(transaction)
      .mockImplementationOnce(async (...args) => {
        await claim(user.id, { key: 'voice' });
        return transaction(...args);
      });

    expect(await claim(user.id)).toEqual({ status: 409, body: { error: 'pool_exhausted' } });
    expect(await balanceOf(user.id)).toBe(250);
    // Only the claim that paid reports the completion.
    expect(completions()).toEqual([{ key: 'voice', kind: 'skill', credits: 250 }]);
  });

  it('pays only the bonus when the gear was claimed before', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    expect((await claim(user.id, { key: 'voice' })).body).toEqual({ key: 'voice', creditsAwarded: 250 });

    expect((await claim(user.id)).body).toEqual({
      key: 'voice',
      promotion: 'voice-dec18',
      creditsAwarded: 250,
      promotionState: 'claimed',
    });
    expect(await balanceOf(user.id)).toBe(500);
  });

  it('leaves the bonus claimable, uncounted, when the credit cap leaves no room', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    await User.updateOne({ _id: user.id }, { $set: { currentCredits: USER_CREDIT_BALANCE_CAP } });

    // The gear's own reward settles as a gear-only claim would (clamped to 0 at the cap); the bonus waits.
    expect(await claim(user.id)).toEqual({
      status: 200,
      body: { key: 'voice', promotion: 'voice-dec18', promotionRefused: 'credit_limit_reached' },
    });
    expect(await balanceOf(user.id)).toBe(USER_CREDIT_BALANCE_CAP);
    expect(await bonusRows(user.id)).toBe(0);
    expect(await GearPromotion.findOne({ key: 'voice-dec18' }).lean()).toMatchObject({
      granted: { credits: 0, claims: 0 },
    });
    expect(await GearPromotionEarning.countDocuments({ userId: user.id })).toBe(0);
    expect(completions()).toEqual([{ key: 'voice', kind: 'skill', credits: 0, queued: false }]);

    // Room again (spent below the cap): the same bonus pays in full.
    await User.updateOne({ _id: user.id }, { $set: { currentCredits: USER_CREDIT_BALANCE_CAP - 1_000 } });
    expect(await claim(user.id)).toMatchObject({
      status: 200,
      body: { creditsAwarded: 250, promotionState: 'claimed' },
    });
    expect(await granted()).toBe(250);
  });

  it('keeps the gear reward the cap let through and leaves the bonus claimable', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    // Room for 100: the gear's 250 clamps to 100, and nothing is left for the bonus.
    await User.updateOne({ _id: user.id }, { $set: { currentCredits: USER_CREDIT_BALANCE_CAP - 100 } });

    expect(await claim(user.id)).toEqual({
      status: 200,
      body: { key: 'voice', promotion: 'voice-dec18', creditsAwarded: 100, promotionRefused: 'credit_limit_reached' },
    });
    expect(await balanceOf(user.id)).toBe(USER_CREDIT_BALANCE_CAP);
    expect((await CreditTransaction.findOne({ transactionId: `gear-unlock:${user.id}:voice` }).lean())?.credits).toBe(
      100
    );
    expect(await bonusRows(user.id)).toBe(0);
    expect(await granted()).toBe(0);
    expect((await promotionsByGear(user.id)).get('voice')?.[0]?.state).toBe('ready');

    // The gear is not paid twice; the bonus pays once there is room.
    await User.updateOne({ _id: user.id }, { $set: { currentCredits: USER_CREDIT_BALANCE_CAP - 1_000 } });
    expect(await claim(user.id)).toMatchObject({
      status: 200,
      body: { creditsAwarded: 250, promotionState: 'claimed' },
    });
    expect(await CreditTransaction.countDocuments({ transactionId: `gear-unlock:${user.id}:voice` })).toBe(1);
  });

  it('counts only what the credit cap let through when it credits part of the bonus', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    // Room for the gear's 250 and 50 of the bonus's 250.
    await User.updateOne({ _id: user.id }, { $set: { currentCredits: USER_CREDIT_BALANCE_CAP - 300 } });

    expect(await claim(user.id)).toEqual({
      status: 200,
      body: { key: 'voice', promotion: 'voice-dec18', creditsAwarded: 300, promotionState: 'claimed' },
    });
    expect(await balanceOf(user.id)).toBe(USER_CREDIT_BALANCE_CAP);
    expect(await GearPromotion.findOne({ key: 'voice-dec18' }).lean()).toMatchObject({
      granted: { credits: 50, claims: 1 },
    });
    expect((await GearPromotionEarning.findOne({ userId: user.id }).lean())?.credits).toBe(50);
    expect(
      (await CreditTransaction.findOne({ transactionId: `gear-promo:voice-dec18:${user.id}` }).lean())?.credits
    ).toBe(50);
  });

  it('pays concurrent claims from one user exactly once', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();

    const results = await Promise.all(Array.from({ length: 5 }, () => claim(user.id)));

    expect(results.filter(r => r.body.creditsAwarded !== undefined)).toHaveLength(1);
    expect(results.every(r => r.status === 200)).toBe(true);
    expect(await bonusRows(user.id)).toBe(1);
    expect(await balanceOf(user.id)).toBe(500);
    expect(await granted()).toBe(250);
  });

  it('pays a claim whose transaction a second claim from the same user overlaps', async () => {
    await seedPromotion();
    const user = await seedReadyRecipient();
    // Holds the first claim open after its budget draw, before it writes the promotion, while a
    // second claim runs: the interleaving that once left both rewards held and nobody paid.
    const reserve = gearPromotionRepository.reserve.bind(gearPromotionRepository);
    let reached!: () => void;
    const firstReachedPool = new Promise<void>(resolve => (reached = resolve));
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    vi.spyOn(gearPromotionRepository, 'reserve').mockImplementationOnce(async (id, credits) => {
      reached();
      await released;
      return reserve(id, credits);
    });

    const first = claim(user.id);
    await firstReachedPool;
    const second = claim(user.id);
    // The second claim must wait for the first, so give it time to finish if it does not.
    await Promise.race([second, new Promise(resolve => setTimeout(resolve, 1000))]);
    release();
    const results = await Promise.all([first, second]);

    expect(results[0]).toEqual({
      status: 200,
      body: { key: 'voice', promotion: 'voice-dec18', creditsAwarded: 500, promotionState: 'claimed' },
    });
    expect(results[1]).toEqual({
      status: 200,
      body: { key: 'voice', promotion: 'voice-dec18', alreadyClaimed: true, promotionState: 'claimed' },
    });
    expect(await balanceOf(user.id)).toBe(500);
    expect(await granted()).toBe(250);
  });

  it('never reserves past the pool, even under concurrent claims', async () => {
    await seedPromotion({ pool: { maxCredits: 500 } });
    const users = await Promise.all(Array.from({ length: 4 }, () => seedReadyRecipient()));

    const results = await Promise.all(users.map(user => claim(user.id)));

    expect(results.filter(r => r.body.creditsAwarded === 500)).toHaveLength(2);
    // A loser is refused at the check, or at the reservation, where its gear reward still pays alone.
    const losers = results.filter(r => r.body.creditsAwarded !== 500);
    expect(losers).toHaveLength(2);
    for (const loser of losers) {
      expect([
        { status: 409, body: { error: 'pool_exhausted' } },
        {
          status: 200,
          body: { key: 'voice', promotion: 'voice-dec18', creditsAwarded: 250, promotionRefused: 'pool_exhausted' },
        },
      ]).toContainEqual(loser);
    }
    expect(await granted()).toBe(500);
    expect(await CreditTransaction.countDocuments({ transactionId: /^gear-promo:/ })).toBe(2);
  });

  it('refuses a person the campaign did not reach', async () => {
    await seedPromotion();
    const stranger = await seedUser();
    await voiceCall(stranger.id);
    const testOnly = await seedUser();
    await sendTo(testOnly.id, { isTestEmail: true });
    await voiceCall(testOnly.id);
    const bounced = await seedUser();
    await sendTo(bounced.id, { status: 'bounced' });
    await voiceCall(bounced.id);
    const otherCampaign = await seedUser();
    await sendTo(otherCampaign.id, { jobId: 'job-other' });
    await voiceCall(otherCampaign.id);

    for (const user of [stranger, testOnly, bounced, otherCampaign]) {
      expect(await claim(user.id)).toEqual({ status: 403, body: { error: 'not_eligible' } });
      expect(await balanceOf(user.id)).toBe(0);
    }
  });

  /** A ready recipient on the domain, with raw fields set over it (some are immutable to Mongoose). */
  const seedReadyOn = async (domain: string, fields: Record<string, unknown> = {}) => {
    const user = await seedUser(`user-${randomUUID()}@${domain}`);
    await User.collection.updateOne({ _id: user._id }, { $set: { isAdmin: false, ...fields } });
    await sendTo(user.id);
    await voiceCall(user.id);
    return user;
  };
  const grantedTotals = async () => (await GearPromotion.findOne({ key: 'voice-dec18' }).lean())?.granted;

  it('pays staff the campaign reached and counts them apart from customers', async () => {
    await seedPromotion();
    const customerAdmin = await seedReadyRecipient();
    await User.updateOne({ _id: customerAdmin.id }, { isAdmin: true, isInternal: true });
    expect(await claim(customerAdmin.id)).toMatchObject({ status: 200, body: { promotionState: 'claimed' } });
    // Staff in the stats means a staff-domain email, not a flag.
    expect(await grantedTotals()).toEqual({ credits: 250, claims: 1 });

    for (const fields of [{}, { isAdmin: true }, { isInternal: true }]) {
      const staff = await seedReadyOn('staff.example', fields);
      expect(await claim(staff.id)).toMatchObject({ status: 200, body: { promotionState: 'claimed' } });
      expect(await balanceOf(staff.id)).toBe(500);
    }
    expect(await grantedTotals()).toEqual({ credits: 1_000, claims: 4, staffCredits: 750, staffClaims: 3 });
  });

  it('refuses accounts with no person behind them', async () => {
    await seedPromotion();
    for (const fields of [
      { isSynthetic: true },
      { isSystem: true },
      { isPersona: true },
      { serviceAccountOrganizationId: 'org-1' },
    ]) {
      const user = await seedReadyRecipient();
      await User.collection.updateOne({ _id: user._id }, { $set: fields });
      expect({ fields, ...(await claim(user.id)) }).toEqual({ fields, status: 403, body: { error: 'not_eligible' } });
    }
    expect(await granted()).toBe(0);
  });

  it.each([
    ['customers', 'example.com'],
    ['staff', 'staff.example'],
  ])('holds %s to every other payout gate, and to the campaign audience', async (_who, domain) => {
    await seedPromotion();
    for (const fields of [
      { emailVerified: false },
      { isBanned: true },
      { disputePending: true },
      { signupGrant: { blocked: true } },
      { createdAt: new Date() },
    ]) {
      const user = await seedReadyOn(domain, fields);
      expect({ fields, ...(await claim(user.id)) }).toEqual({ fields, status: 403, body: { error: 'not_eligible' } });
    }
    const notSent = await seedUser(`user-${randomUUID()}@${domain}`);
    await voiceCall(notSent.id);
    expect(await claim(notSent.id)).toEqual({ status: 403, body: { error: 'not_eligible' } });
    expect(await granted()).toBe(0);
  });

  it('needs a finished, long enough, charged call inside the window, from either voice path', async () => {
    await seedPromotion();
    const early = await seedUser();
    await sendTo(early.id);
    await voiceCall(early.id, { endedAt: new Date(Date.now() - 2 * DAY_MS) });
    const short = await seedUser();
    await sendTo(short.id);
    await voiceCall(short.id, { connectedAt: new Date(Date.now() - 70_000) });
    const free = await seedUser();
    await sendTo(free.id);
    await voiceCall(free.id, { chargedCredits: 0 });
    const realtime = await seedUser();
    await sendTo(realtime.id);
    await voiceCall(realtime.id, { provider: 'openai' });

    for (const user of [early, short, free]) {
      expect(await claim(user.id)).toEqual({ status: 409, body: { error: 'not_completed' } });
    }
    expect((await claim(realtime.id)).body.creditsAwarded).toBe(500);
  });

  it('does not pay for a call that is still open, however long it has run', async () => {
    await seedPromotion();
    const user = await seedUser();
    await sendTo(user.id);
    await openRealtimeCall(user.id);

    expect(await claim(user.id)).toEqual({ status: 409, body: { error: 'not_completed' } });
    expect((await promotionsByGear(user.id)).get('voice')?.[0]?.state).toBe('not_done');
  });

  it('counts only the time inside the window for a call that started before it', async () => {
    const { startsAt } = await seedPromotion();
    const tooLittle = await seedUser();
    await sendTo(tooLittle.id);
    await voiceCall(tooLittle.id, {
      connectedAt: new Date(startsAt.getTime() - 10 * 60_000),
      endedAt: new Date(startsAt.getTime() + 20_000),
    });
    const enough = await seedUser();
    await sendTo(enough.id);
    await voiceCall(enough.id, {
      connectedAt: new Date(startsAt.getTime() - 10 * 60_000),
      endedAt: new Date(startsAt.getTime() + 40_000),
    });

    expect(await claim(tooLittle.id)).toEqual({ status: 409, body: { error: 'not_completed' } });
    expect((await claim(enough.id)).body.creditsAwarded).toBe(500);
  });

  it('does not count a call that ended after the window', async () => {
    const endsAt = new Date(Date.now() + 60 * 60_000);
    await seedPromotion({ endsAt });
    const user = await seedUser();
    await sendTo(user.id);
    // Connected inside the window, ended after it: the call completed outside the promotion.
    await voiceCall(user.id, {
      connectedAt: new Date(endsAt.getTime() - 60_000),
      endedAt: new Date(endsAt.getTime() + 60_000),
    });

    expect(await claim(user.id)).toEqual({ status: 409, body: { error: 'not_completed' } });
  });

  it('pays a call finished inside the window when it is claimed after Ends, before claim-by', async () => {
    const endsAt = new Date(Date.now() - 2 * DAY_MS);
    await seedPromotion({ startsAt: new Date(Date.now() - 5 * DAY_MS), endsAt });
    const user = await seedUser();
    await sendTo(user.id);
    await voiceCall(user.id, { endedAt: new Date(endsAt.getTime() - 60_000) });

    expect((await promotionsByGear(user.id)).get('voice')?.[0]).toMatchObject({
      state: 'ready',
      claimBy: new Date(endsAt.getTime() + 7 * DAY_MS).toISOString(),
    });
    const result = await claim(user.id);
    expect(result.status).toBe(200);
    expect(await granted()).toBe(250);
  });

  it('refuses a claim after claim-by with its own reason, and lists the bonus no more', async () => {
    const endsAt = new Date(Date.now() - 3 * DAY_MS);
    await seedPromotion({ startsAt: new Date(Date.now() - 6 * DAY_MS), endsAt, claimGraceDays: 2 });
    const user = await seedUser();
    await sendTo(user.id);
    await voiceCall(user.id, { endedAt: new Date(endsAt.getTime() - 60_000) });

    expect(await claim(user.id)).toEqual({ status: 409, body: { error: 'claim_period_ended' } });
    expect((await promotionsByGear(user.id)).get('voice')).toBeUndefined();
    expect((await promotionsByGear(user.id, 'voice-dec18')).get('voice')?.[0].state).toBe('ended');
    expect(await balanceOf(user.id)).toBe(0);
  });

  it('reserves only before claim-by, to the millisecond', async () => {
    const promotion = await seedPromotion({
      startsAt: new Date(Date.now() - 3 * DAY_MS),
      endsAt: new Date(Date.now() - DAY_MS),
      claimGraceDays: 2,
    });
    const claimBy = new Date(promotion.endsAt.getTime() + 2 * DAY_MS);
    const id = String(promotion._id);

    expect(await gearPromotionRepository.reserve(id, 250, claimBy)).toBe(false);
    expect(await gearPromotionRepository.reserve(id, 250, new Date(claimBy.getTime() + 1))).toBe(false);
    expect(await granted()).toBe(0);
    expect(await gearPromotionRepository.reserve(id, 250, new Date(claimBy.getTime() - 1))).toBe(true);
    expect(await granted()).toBe(250);
  });

  it('refuses a claim whose claim-by passes between its check and its payout', async () => {
    const endsAt = new Date(Date.now() - DAY_MS);
    await seedPromotion({ startsAt: new Date(Date.now() - 5 * DAY_MS), endsAt, claimGraceDays: 2 });
    const user = await seedUser();
    await sendTo(user.id);
    await voiceCall(user.id, { endedAt: new Date(Date.now() - 2 * DAY_MS) });
    const reserve = gearPromotionRepository.reserve.bind(gearPromotionRepository);
    // The clock reaches claim-by after the claim was checked, just as its payout reserves.
    vi.spyOn(gearPromotionRepository, 'reserve').mockImplementationOnce(async (id, credits) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(endsAt.getTime() + 2 * DAY_MS);
      return reserve(id, credits);
    });

    try {
      // The bonus is refused; the gear's own reward, earned by the same call, still pays.
      expect(await claim(user.id)).toEqual({
        status: 200,
        body: { key: 'voice', promotion: 'voice-dec18', creditsAwarded: 250, promotionRefused: 'claim_period_ended' },
      });
    } finally {
      vi.useRealTimers();
    }
    expect(await granted()).toBe(0);
    expect(await balanceOf(user.id)).toBe(250);
  });

  it('refuses a not-started, paused or admin-ended promotion with its own reason', async () => {
    const user = await seedReadyRecipient();

    await seedPromotion({ startsAt: new Date(Date.now() + DAY_MS), endsAt: new Date(Date.now() + 3 * DAY_MS) });
    expect(await claim(user.id)).toEqual({ status: 409, body: { error: 'promotion_not_started' } });
    expect((await promotionsByGear(user.id, 'voice-dec18')).get('voice')?.[0].state).toBe('not_started');

    await GearPromotion.updateOne(
      { key: 'voice-dec18' },
      { startsAt: new Date(Date.now() - DAY_MS), status: 'paused' }
    );
    expect(await claim(user.id)).toEqual({ status: 409, body: { error: 'promotion_paused' } });
    expect((await promotionsByGear(user.id, 'voice-dec18')).get('voice')?.[0].state).toBe('paused');

    await GearPromotion.updateOne({ key: 'voice-dec18' }, { status: 'ended' });
    expect(await claim(user.id)).toEqual({ status: 409, body: { error: 'promotion_ended' } });
  });

  it('hides a draft or another gear', async () => {
    const user = await seedReadyRecipient();
    await seedPromotion();

    await GearPromotion.updateOne({ key: 'voice-dec18' }, { status: 'draft' });
    expect((await claim(user.id)).status).toBe(404);

    await GearPromotion.updateOne({ key: 'voice-dec18' }, { status: 'active' });
    expect((await claim(user.id, { key: 'image', promotion: 'voice-dec18' })).status).toBe(404);
    expect(await balanceOf(user.id)).toBe(0);
  });

  it('queues the bonus when the daily reward budget is dry, still holding its pool share', async () => {
    await AdminSettings.updateOne({ settingName: 'signupGrantTricklePoolDaily' }, { settingValue: '0' });
    await seedPromotion();
    const user = await seedReadyRecipient();

    const result = await claim(user.id);

    expect(result).toEqual({
      status: 202,
      body: { key: 'voice', promotion: 'voice-dec18', queued: true, promotionState: 'queued' },
    });
    expect(await balanceOf(user.id)).toBe(0);
    expect(await granted()).toBe(250);
    expect(completions()).toEqual([{ key: 'voice', kind: 'skill', queued: true, promotion: 'voice-dec18' }]);
    expect(await claim(user.id)).toEqual({
      status: 202,
      body: { key: 'voice', promotion: 'voice-dec18', queued: true, promotionState: 'queued' },
    });
  });

  it('reserves a queued bonus once when one user claims it concurrently, and answers queued to all', async () => {
    await AdminSettings.updateOne({ settingName: 'signupGrantTricklePoolDaily' }, { settingValue: '0' });
    await seedPromotion();
    const user = await seedReadyRecipient();

    const results = await Promise.all(Array.from({ length: 5 }, () => claim(user.id)));

    expect(results.every(r => r.status === 202 && r.body.queued === true)).toBe(true);
    expect(await granted()).toBe(250);
    expect((await GearPromotionEarning.findOne({ userId: user.id }).lean())?.credits).toBe(250);
  });

  it('refuses a promotion row written without a credits cap, and counts a missing total from zero', async () => {
    await seedPromotion();
    // Raw writes skip pre('validate'), as a hand-written or update-written row would.
    await GearPromotion.collection.updateOne({ key: 'voice-dec18' }, { $unset: { 'pool.maxCredits': '' } });
    const user = await seedReadyRecipient();
    expect(await claim(user.id)).toEqual({ status: 409, body: { error: 'pool_exhausted' } });
    expect(await balanceOf(user.id)).toBe(0);

    await GearPromotion.collection.updateOne(
      { key: 'voice-dec18' },
      { $set: { 'pool.maxCredits': 250_000 }, $unset: { granted: '' } }
    );
    expect((await claim(user.id)).body.creditsAwarded).toBe(500);
    expect(await granted()).toBe(250);
  });
});

describe('several bonuses on one campaign', () => {
  // A second bonus on the same campaign and action, standing in for a secondary bonus.
  const seedSecondBonus = (overrides: Record<string, unknown> = {}) =>
    seedPromotion({ key: 'voice-dec18-extra', reward: { kind: 'credits', amount: 100 }, ...overrides });

  it('lists both bonuses on their shared gear, most actionable first', async () => {
    await seedPromotion();
    await seedSecondBonus();
    const user = await seedReadyRecipient();
    await claim(user.id);

    const voice = (await promotionsByGear(user.id)).get('voice');
    expect(voice?.map(p => [p.key, p.state])).toEqual([
      ['voice-dec18-extra', 'ready'],
      ['voice-dec18', 'claimed'],
    ]);
  });

  it('pays each bonus once, independently', async () => {
    await seedPromotion();
    await seedSecondBonus();
    const user = await seedReadyRecipient();

    expect((await claim(user.id)).body.creditsAwarded).toBe(500);
    expect((await claim(user.id, { key: 'voice', promotion: 'voice-dec18-extra' })).body.creditsAwarded).toBe(100);
    expect(await balanceOf(user.id)).toBe(600);
    expect(await granted('voice-dec18-extra')).toBe(100);
  });

  it("holds each person to the campaign's ceiling across its bonuses, even under concurrent claims", async () => {
    await seedPromotion();
    await seedSecondBonus();
    await GearPromotionCampaign.create({ campaignRef: { channel: 'email', id: JOB_ID }, perPersonMaxCredits: 300 });
    const user = await seedReadyRecipient();

    const results = await Promise.all([
      claim(user.id),
      claim(user.id, { key: 'voice', promotion: 'voice-dec18-extra' }),
    ]);

    expect(
      results.filter(
        r => r.body.error === 'campaign_limit_reached' || r.body.promotionRefused === 'campaign_limit_reached'
      )
    ).toHaveLength(1);
    const earning = await GearPromotionEarning.findOne({ userId: user.id }).lean();
    expect(earning?.credits).toBeLessThanOrEqual(300);
    expect((await promotionsByGear(user.id, 'voice-dec18-extra')).get('voice')?.[0]?.state).toMatch(
      /claimed|limit_reached/
    );
  });

  it('caps the number of claims when the pool sets maxClaims', async () => {
    await seedPromotion({ pool: { maxCredits: 250_000, maxClaims: 1 } });
    const [first, second] = await Promise.all([seedReadyRecipient(), seedReadyRecipient()]);

    expect((await claim(first.id)).body.creditsAwarded).toBe(500);
    expect(await claim(second.id)).toEqual({ status: 409, body: { error: 'pool_exhausted' } });
  });
});

describe('GearPromotion schema', () => {
  it('accepts only channels that have a recipient lookup', async () => {
    await expect(seedPromotion({ campaignRef: { channel: 'carrier-pigeon', id: 'x' } })).rejects.toThrow(
      /campaignRef.channel/
    );
  });

  it('stores a computed cap for a large audience', async () => {
    const promotion = await seedPromotion({ pool: { maxCredits: 1_000_000_000 } });
    expect(promotion.pool.maxCredits).toBe(1_000_000_000);
  });

  it('rejects a trigger or reward kind it does not know, and a credits reward without a pool', async () => {
    await expect(seedPromotion({ trigger: { kind: 'telepathy' } })).rejects.toThrow();
    await expect(seedPromotion({ trigger: { kind: 'action', action: 'voice_call', params: {} } })).rejects.toThrow();
    await expect(seedPromotion({ reward: { kind: 'credits', amount: 0 } })).rejects.toThrow();
    await expect(seedPromotion({ pool: {} })).rejects.toThrow(/pool.maxCredits/);
  });

  it('shows a stored promotion whose action this code does not run as not available', async () => {
    await seedPromotion();
    await GearPromotion.collection.updateOne(
      { key: 'voice-dec18' },
      { $set: { trigger: { kind: 'action', action: 'paintbox.painting.created', params: {} } } }
    );
    const user = await seedReadyRecipient();

    expect((await promotionsByGear(user.id, 'voice-dec18')).size).toBe(0);
    expect((await claim(user.id)).status).toBe(404);
  });
});

describe('promotionsByGear', () => {
  it('shows a promotion the user can act on, and an ended one only when its link was followed', async () => {
    await seedPromotion();
    const user = await seedUser();
    await sendTo(user.id);

    const listed = await promotionsByGear(user.id);
    expect(listed.get('voice')).toMatchObject([{ key: 'voice-dec18', credits: 250, state: 'not_done' }]);

    await voiceCall(user.id);
    expect((await promotionsByGear(user.id)).get('voice')?.[0]?.state).toBe('ready');

    await GearPromotion.updateOne({ key: 'voice-dec18' }, { status: 'ended' });
    expect((await promotionsByGear(user.id)).get('voice')).toBeUndefined();
    expect((await promotionsByGear(user.id, 'voice-dec18')).get('voice')?.[0]?.state).toBe('ended');
  });

  it('marks a followed link as not available for a non-recipient, and never lists it otherwise', async () => {
    await seedPromotion();
    const stranger = await seedUser();

    expect((await promotionsByGear(stranger.id)).get('voice')).toBeUndefined();
    expect((await promotionsByGear(stranger.id, 'voice-dec18')).get('voice')?.[0]?.state).toBe('not_available');
  });
});
