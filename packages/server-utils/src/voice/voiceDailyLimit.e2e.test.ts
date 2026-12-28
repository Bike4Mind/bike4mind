import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';
import {
  Cache,
  Session,
  User,
  VoiceCall,
  cacheRepository,
  sessionRepository,
  userRepository,
} from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import type { ProviderConversationReader, ProviderConversationStatus } from './providerConversation';
import { lastSeenAt, reserveVoiceHold, settleVoiceHold } from './settleVoiceHold';
import { admitFreeVoiceCall } from './voiceDailyLimit';
import { VOICE_CONNECT_GRACE_SECONDS, creditsForElapsed } from './voiceSessionLimits';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

// The tier comes from subscription reads this suite is not about; the holds and finished calls are real.
vi.mock('../billing/freeTierDailyCapGate', async importOriginal => ({
  ...(await importOriginal<typeof import('../billing/freeTierDailyCapGate')>()),
  isFreeTierCapUser: async () => true,
}));

// The daily limit over real holds: what the settlement writes and what an open hold stores are what it reads.

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});

afterEach(async () => {
  // A failed read admits the call, which would pass the admit cases for the wrong reason.
  expect(logger.warn).not.toHaveBeenCalled();
  await mongoose.connection.dropDatabase();
});

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
const HOLD_CREDITS = 600;
const NOW = new Date('2026-12-18T12:00:00Z');
const minutesBefore = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

const createCaller = () =>
  User.create({
    name: 'Caller',
    username: `caller-${Math.random().toString(36).slice(2, 10)}`,
    password: null,
    hasUsablePassword: false,
    currentCredits: 10 * HOLD_CREDITS,
  });

type Call = { connect?: boolean; connectGrace?: boolean; conversationId?: string; sessionId?: string };

/** Opens a call's hold as the session routes do, connected at once unless told otherwise. */
async function openCall(
  userId: string,
  startedAt: Date,
  { connect = true, conversationId, connectGrace = conversationId !== undefined, sessionId }: Call = {}
) {
  const id: string =
    sessionId ?? (await Session.create({ name: 'Voice', userId, firstCreated: startedAt, lastUpdated: startedAt })).id;
  const opened = await reserveVoiceHold({
    userId,
    sessionId: id,
    priorStartedAt: null,
    reservedCredits: HOLD_CREDITS,
    startedAt,
    realtime: false,
    ...(connectGrace ? { connectGraceSeconds: VOICE_CONNECT_GRACE_SECONDS } : {}),
    ...(conversationId ? { providerConversationId: conversationId } : {}),
    unaffordable: () => new Error('insufficient credits'),
    organizationId: null,
    spendFreezes: { findActiveForSubject: async () => null },
  });
  expect(opened).toBe(true);
  if (connect) await sessionRepository.recordVoiceActivity(id, startedAt, startedAt);
  return {
    id,
    userId,
    voiceReservedCredits: HOLD_CREDITS,
    voiceSessionStartedAt: startedAt,
    voiceConnectedAt: connect ? startedAt : null,
    voiceLastActivityAt: connect ? startedAt : null,
    voiceProviderConversationId: conversationId ?? null,
  };
}

/** A provider whose one conversation started at `startedAt`. */
const provider = (status: ProviderConversationStatus, startedAt: Date, durationSeconds = 0) =>
  vi.fn<ProviderConversationReader>(async () => ({
    kind: 'found',
    conversation: { status, startedAt, durationSeconds },
  }));

/** Four minutes finished today, and a call open for the last three. */
async function useSevenMinutes(userId: string) {
  const finished = await openCall(userId, minutesBefore(60));
  expect(await settleVoiceHold(finished, minutesBefore(56), 'end', minutesBefore(56))).toMatchObject({
    settled: true,
    connected: true,
  });
  return openCall(userId, minutesBefore(3));
}

const check = async (
  user: Awaited<ReturnType<typeof createCaller>>,
  limitMinutes: number,
  now = NOW,
  readConversation?: ProviderConversationReader,
  route: 'realtime' | 'v2' = 'realtime'
) => {
  const { release } = await admitFreeVoiceCall({
    user: user as never,
    limitMinutes,
    enforceCredits: true,
    store: cacheRepository,
    logger,
    route,
    now,
    readConversation,
  });
  await release();
};

const refused = { statusCode: 429, additionalInfo: { errorCode: 'voice_free_daily_limit' } };
const balance = async (userId: string) => (await userRepository.findById(userId))?.currentCredits;

describe('admitFreeVoiceCall on real holds', () => {
  it('counts a settled call and an open one, and counts the open one once after it settles', async () => {
    const user = await createCaller();
    const open = await useSevenMinutes(user.id);
    await sessionRepository.recordVoiceActivity(open.id, NOW, open.voiceSessionStartedAt);

    await expect(check(user, 8)).resolves.toBeUndefined();
    await expect(check(user, 7)).rejects.toMatchObject({
      statusCode: 429,
      additionalInfo: { errorCode: 'voice_free_daily_limit' },
    });

    await settleVoiceHold(open, NOW, 'end', NOW);
    await expect(check(user, 8)).resolves.toBeUndefined();
    await expect(check(user, 7)).rejects.toMatchObject({ statusCode: 429 });
  });

  it('starts over at the next UTC midnight', async () => {
    const user = await createCaller();
    await settleVoiceHold(await useSevenMinutes(user.id), NOW, 'end', NOW);
    await expect(check(user, 1)).rejects.toMatchObject({ statusCode: 429 });
    await expect(check(user, 1, new Date('2026-12-19T00:00:00Z'))).resolves.toBeUndefined();
  });

  it('counts the part of a capped local call after midnight when settlement arrives late', async () => {
    const user = await createCaller();
    const startedAt = new Date('2026-12-18T23:58:00Z');
    const endedAt = new Date('2026-12-19T00:08:00Z');
    const hold = await openCall(user.id, startedAt);

    await expect(settleVoiceHold(hold, endedAt, 'end', endedAt)).resolves.toMatchObject({
      settled: true,
      chargedCredits: HOLD_CREDITS,
    });
    expect(await VoiceCall.findOne({ userId: user.id }).lean()).toMatchObject({
      endedAt,
      usageEndedAt: new Date('2026-12-19T00:03:00Z'),
    });
    await expect(check(user, 3, endedAt)).rejects.toMatchObject(refused);
    await expect(check(user, 4, endedAt)).resolves.toBeUndefined();
  });

  it("leaves out another account's calls", async () => {
    await useSevenMinutes((await createCaller()).id);
    await expect(check(await createCaller(), 1)).resolves.toBeUndefined();
  });

  it('realtime: counts a call its notebook restarted over for as long as the provider runs it', async () => {
    const user = await createCaller();
    const startedAt = minutesBefore(3);
    const hold = await openCall(user.id, startedAt, { conversationId: 'conv_1' });
    const running = provider('in-progress', startedAt);

    const deps = { readConversation: running };
    expect(await settleVoiceHold(hold, lastSeenAt(hold), 'bootstrap', NOW, deps)).toMatchObject({ settled: true });
    const billed = await balance(user.id);
    await expect(check(user, 3, NOW, running)).rejects.toMatchObject(refused);
    await expect(check(user, 4, NOW, running)).resolves.toBeUndefined();
    await expect(check(user, 4, new Date(NOW.getTime() + 60_000), running)).rejects.toMatchObject(refused);

    // Finished at 3.5 minutes: the record is read once more, then kept.
    const done = provider('done', startedAt, 210);
    const later = new Date(NOW.getTime() + 600_000);
    await expect(check(user, 4, later, done)).resolves.toBeUndefined();
    await expect(check(user, 3, later, done)).rejects.toMatchObject(refused);
    expect(done).toHaveBeenCalledTimes(1);
    expect(await balance(user.id)).toBe(billed);
  });

  it('realtime: counts a call ended before it reported a connect, charging it nothing', async () => {
    const user = await createCaller();
    const startedAt = minutesBefore(4);
    const hold = await openCall(user.id, startedAt, { connect: false, conversationId: 'conv_1' });
    const endedAt = new Date(startedAt.getTime() + 1000);

    const settlement = await settleVoiceHold(hold, endedAt, 'end', endedAt, {
      readConversation: provider('initiated', startedAt),
    });
    expect(settlement).toMatchObject({ settled: true, chargedCredits: 0 });
    expect(await balance(user.id)).toBe(10 * HOLD_CREDITS);

    await expect(check(user, 4, NOW, provider('in-progress', startedAt))).rejects.toMatchObject(refused);
    await expect(check(user, 1, NOW, provider('initiated', startedAt))).resolves.toBeUndefined();
  });

  it('v2: counts a restarted call to the restart, and bills it to its last beat', async () => {
    const user = await createCaller();
    const hold = await openCall(user.id, new Date(NOW.getTime() - 90_000));
    // The heartbeat arrived after the settling caller read the hold.
    await sessionRepository.recordVoiceActivity(hold.id, new Date(NOW.getTime() - 30_000), hold.voiceSessionStartedAt);

    // The gate runs before the notebook's open hold is settled, and counts it as running.
    await expect(check(user, 1, NOW, undefined, 'v2')).rejects.toMatchObject(refused);
    await settleVoiceHold(hold, lastSeenAt(hold), 'bootstrap', NOW);
    expect(await balance(user.id)).toBe(10 * HOLD_CREDITS);
    await expect(check(user, 1, NOW, undefined, 'v2')).rejects.toMatchObject(refused);
    await expect(check(user, 2, NOW, undefined, 'v2')).resolves.toBeUndefined();
  });

  it('v2: counts a call to its end when a new one follows, and lets no turn reopen the ended hold', async () => {
    const user = await createCaller();
    const hold = await openCall(user.id, minutesBefore(2));
    await settleVoiceHold(hold, NOW, 'end', NOW);
    expect(await sessionRepository.recordVoiceActivity(hold.id, NOW, hold.voiceSessionStartedAt)).toBe(false);
    await expect(check(user, 2, NOW, undefined, 'v2')).rejects.toMatchObject(refused);

    await openCall(user.id, NOW, { sessionId: hold.id });
    await expect(check(user, 3, NOW, undefined, 'v2')).resolves.toBeUndefined();
  });

  it('counts a crashed call to its last sign of life, and a call that never connected not at all', async () => {
    const user = await createCaller();
    await openCall(user.id, minutesBefore(6), { connect: false });
    const crashed = await openCall(user.id, minutesBefore(5));
    await sessionRepository.recordVoiceActivity(crashed.id, minutesBefore(4), crashed.voiceSessionStartedAt);

    await expect(check(user, 1.5, NOW, undefined, 'v2')).resolves.toBeUndefined();
    await expect(check(user, 1, NOW, undefined, 'v2')).rejects.toMatchObject(refused);
  });

  describe('a call billed from its connect deadline', () => {
    const startedAt = minutesBefore(10);
    const afterStart = (seconds: number) => new Date(startedAt.getTime() + seconds * 1000);
    const endedAt = afterStart(VOICE_CONNECT_GRACE_SECONDS + 90);
    const billedNinetySeconds = { settled: true, connected: true, chargedCredits: creditsForElapsed(HOLD_CREDITS, 90) };

    it('counts only its 30 connected seconds when it connected late', async () => {
      const user = await createCaller();
      const hold = await openCall(user.id, startedAt, { connect: false, connectGrace: true });
      const connectedAt = afterStart(VOICE_CONNECT_GRACE_SECONDS + 60);
      expect(await sessionRepository.recordVoiceActivity(hold.id, connectedAt, startedAt)).toBe(true);

      expect(await settleVoiceHold(hold, endedAt, 'end', endedAt)).toMatchObject(billedNinetySeconds);
      await expect(check(user, 0.6, NOW, undefined, 'v2')).resolves.toBeUndefined();
      await expect(check(user, 0.5, NOW, undefined, 'v2')).rejects.toMatchObject(refused);
    });

    it('counts nothing when no connect was observed', async () => {
      const user = await createCaller();
      const hold = await openCall(user.id, startedAt, { connect: false, connectGrace: true });

      expect(await settleVoiceHold(hold, endedAt, 'end', endedAt)).toMatchObject(billedNinetySeconds);
      await expect(check(user, 0.1, NOW, undefined, 'v2')).resolves.toBeUndefined();
    });

    it("gives way to the provider's record once it can be read", async () => {
      const user = await createCaller();
      const hold = await openCall(user.id, startedAt, { connect: false, conversationId: 'conv_1' });

      const settlement = await settleVoiceHold(hold, endedAt, 'end', endedAt, {
        readConversation: async () => ({ kind: 'unavailable', reason: 'timeout' }),
      });
      expect(settlement).toMatchObject(billedNinetySeconds);
      const done = provider('done', afterStart(150), 60);
      await expect(check(user, 1.1, NOW, done)).resolves.toBeUndefined();
      await expect(check(user, 1, NOW, done)).rejects.toMatchObject(refused);
      expect(done).toHaveBeenCalledTimes(1);
    });
  });

  it('admits one of two starts made together, and the next once its hold is open', async () => {
    // One lease row per account rests on the unique key, which the drop between tests takes away.
    await Cache.createIndexes();
    const user = await createCaller();
    const start = () =>
      admitFreeVoiceCall({
        user: user as never,
        limitMinutes: 10,
        enforceCredits: true,
        store: cacheRepository,
        logger,
        route: 'v2',
        now: NOW,
      });
    const results = await Promise.allSettled([start(), start()]);
    const admitted = results.filter(result => result.status === 'fulfilled');
    expect(admitted).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')?.reason).toMatchObject({ statusCode: 409 });

    await admitted[0].value.release();
    await expect(check(user, 10)).resolves.toBeUndefined();
    expect(await VoiceCall.countDocuments({ userId: user.id })).toBe(0);
  });
});
