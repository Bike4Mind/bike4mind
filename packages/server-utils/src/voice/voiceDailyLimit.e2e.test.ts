import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';
import { Session, User, sessionRepository } from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import { reserveVoiceHold, settleVoiceHold } from './settleVoiceHold';
import { refuseFreeVoiceOverDailyLimit } from './voiceDailyLimit';
import { VOICE_CONNECT_GRACE_SECONDS } from './voiceSessionLimits';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

// The tier comes from subscription reads this suite is not about; the holds and finished calls are real.
vi.mock('../utils/userRateTier', () => ({ resolveUserRateTier: async () => 'free' }));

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

/** Opens a call as the realtime route does and connects it at once. */
async function openCall(userId: string, startedAt: Date) {
  const session = await Session.create({ name: 'Voice', userId, firstCreated: startedAt, lastUpdated: startedAt });
  const opened = await reserveVoiceHold({
    userId,
    sessionId: session.id,
    priorStartedAt: null,
    reservedCredits: HOLD_CREDITS,
    startedAt,
    realtime: false,
    connectGraceSeconds: VOICE_CONNECT_GRACE_SECONDS,
    unaffordable: () => new Error('insufficient credits'),
    organizationId: null,
    spendFreezes: { findActiveForSubject: async () => null },
  });
  expect(opened).toBe(true);
  await sessionRepository.recordVoiceActivity(session.id, startedAt, startedAt);
  return {
    id: session.id as string,
    userId,
    voiceReservedCredits: HOLD_CREDITS,
    voiceSessionStartedAt: startedAt,
    voiceConnectedAt: startedAt,
  };
}

/** Four minutes finished today, and a call open for the last three. */
async function useSevenMinutes(userId: string) {
  const finished = await openCall(userId, minutesBefore(60));
  expect(await settleVoiceHold(finished, minutesBefore(56), 'end', minutesBefore(56))).toMatchObject({
    settled: true,
    connected: true,
  });
  return openCall(userId, minutesBefore(3));
}

const check = (user: Awaited<ReturnType<typeof createCaller>>, limitMinutes: number, now = NOW) =>
  refuseFreeVoiceOverDailyLimit({
    user: user as never,
    limitMinutes,
    enforceCredits: true,
    logger,
    route: 'realtime',
    now,
  });

describe('refuseFreeVoiceOverDailyLimit on real holds', () => {
  it('counts a settled call and an open one, and counts the open one once after it settles', async () => {
    const user = await createCaller();
    const open = await useSevenMinutes(user.id);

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

  it("leaves out another account's calls", async () => {
    await useSevenMinutes((await createCaller()).id);
    await expect(check(await createCaller(), 1)).resolves.toBeUndefined();
  });
});
