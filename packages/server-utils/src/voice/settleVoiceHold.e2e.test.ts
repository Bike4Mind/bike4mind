import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';
import {
  CreditTransaction,
  Session,
  User,
  creditTransactionRepository,
  sessionRepository,
  userRepository,
} from '@bike4mind/database';
import {
  lastSeenAt,
  reserveVoiceHold,
  settleVoiceHold,
  voiceHoldSettleTransactionId,
  type VoiceHold,
} from './settleVoiceHold';
import { MAX_SESSION_SECONDS, VOICE_CONNECT_GRACE_SECONDS } from './voiceSessionLimits';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

// Voice hold balance moves against a real replica set: each one commits with its hold and ledger
// row, or not at all.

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

// The unique transactionId index is what rejects a second settlement row, and dropDatabase removes it.
beforeEach(async () => {
  await CreditTransaction.createIndexes();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await mongoose.connection.dropDatabase();
});

const HOLD_CREDITS = 600;
const STARTING_BALANCE = 1000;
const STARTED = new Date(Date.now() - 2 * MAX_SESSION_SECONDS * 1000);

async function seedHold(): Promise<VoiceHold> {
  const user = await User.create({
    name: 'Caller',
    username: `caller-${Math.random().toString(36).slice(2, 10)}`,
    password: null,
    hasUsablePassword: false,
    // The bootstrap already took the hold out of the balance.
    currentCredits: STARTING_BALANCE - HOLD_CREDITS,
  });
  const connectedAt = new Date(STARTED.getTime() + 5_000);
  // Last seen a third of the longest call after connecting: a third of the hold is charged.
  const lastActivityAt = new Date(connectedAt.getTime() + (MAX_SESSION_SECONDS / 3) * 1000);
  const session = await Session.create({
    name: 'Voice',
    userId: user.id,
    firstCreated: STARTED,
    lastUpdated: STARTED,
    voiceReservedCredits: HOLD_CREDITS,
    voiceSessionStartedAt: STARTED,
    voiceConnectedAt: connectedAt,
    voiceLastActivityAt: lastActivityAt,
  });
  return {
    id: session.id,
    userId: user.id,
    voiceReservedCredits: HOLD_CREDITS,
    voiceSessionStartedAt: STARTED,
    voiceConnectedAt: connectedAt,
    voiceLastActivityAt: lastActivityAt,
  };
}

const endOf = (hold: VoiceHold) => lastSeenAt(hold);
const balanceOf = async (userId: string) => (await User.findById(userId).lean())?.currentCredits;
const ledgerRows = (hold: VoiceHold) =>
  CreditTransaction.countDocuments({
    transactionId: voiceHoldSettleTransactionId(hold.id, hold.voiceSessionStartedAt),
  });
const openHold = async (hold: VoiceHold) => (await Session.findById(hold.id).lean())?.voiceSessionStartedAt ?? null;

describe('settleVoiceHold on a real replica set', () => {
  it('settling the same hold twice moves the balance once', async () => {
    const hold = await seedHold();

    const first = await settleVoiceHold(hold, endOf(hold), 'end');
    const second = await settleVoiceHold(hold, endOf(hold), 'sweep');

    expect(first).toMatchObject({ settled: true, chargedCredits: 200, refundedCredits: 400 });
    expect(second).toEqual({ settled: false });
    expect(await balanceOf(hold.userId)).toBe(STARTING_BALANCE - 200);
    expect(await ledgerRows(hold)).toBe(1);
    expect(await openHold(hold)).toBeNull();
  });

  it('settling the same hold concurrently moves the balance once', async () => {
    const hold = await seedHold();

    const results = await Promise.all([
      settleVoiceHold(hold, endOf(hold), 'end'),
      settleVoiceHold(hold, endOf(hold), 'sweep'),
      settleVoiceHold(hold, endOf(hold), 'bootstrap'),
    ]);

    expect(results.filter(r => r.settled)).toHaveLength(1);
    expect(await balanceOf(hold.userId)).toBe(STARTING_BALANCE - 200);
    expect(await ledgerRows(hold)).toBe(1);
  });

  it('a retry after a committed settlement does not move the balance again', async () => {
    const hold = await seedHold();
    const realTransaction = mongoose.connection.transaction.bind(mongoose.connection);
    // The commit lands but its acknowledgement never reaches the caller.
    vi.spyOn(mongoose.connection, 'transaction').mockImplementationOnce(async (fn, options) => {
      await realTransaction(fn, options);
      throw new Error('connection reset after commit');
    });

    await expect(settleVoiceHold(hold, endOf(hold), 'end')).rejects.toThrow('connection reset after commit');
    expect(await settleVoiceHold(hold, endOf(hold), 'end')).toEqual({ settled: false });

    expect(await balanceOf(hold.userId)).toBe(STARTING_BALANCE - 200);
    expect(await ledgerRows(hold)).toBe(1);
  });

  it('a failure inside settlement leaves balance, hold and ledger unchanged', async () => {
    const hold = await seedHold();
    // Fails after the claim and the refund have both been written inside the transaction.
    vi.spyOn(creditTransactionRepository, 'createTransaction').mockRejectedValueOnce(new Error('ledger write failed'));

    await expect(settleVoiceHold(hold, endOf(hold), 'end')).rejects.toThrow('ledger write failed');

    expect(await balanceOf(hold.userId)).toBe(STARTING_BALANCE - HOLD_CREDITS);
    expect(await ledgerRows(hold)).toBe(0);
    expect(await openHold(hold)).toEqual(STARTED);

    // The sweep still finds the hold and settles it, exactly once.
    const [stale] = await sessionRepository.findStaleVoiceHolds(new Date(), new Date(), 10);
    expect(stale).toMatchObject({ id: hold.id, voiceReservedCredits: HOLD_CREDITS });
    expect(await settleVoiceHold(stale, lastSeenAt(stale), 'sweep')).toMatchObject({ settled: true });
    expect(await balanceOf(hold.userId)).toBe(STARTING_BALANCE - 200);
    expect(await ledgerRows(hold)).toBe(1);
    expect(await openHold(hold)).toBeNull();
  });
});

describe('reserveVoiceHold on a real replica set', () => {
  const seedSession = async () => {
    const user = await User.create({
      name: 'Caller',
      username: `caller-${Math.random().toString(36).slice(2, 10)}`,
      password: null,
      hasUsablePassword: false,
      currentCredits: STARTING_BALANCE,
    });
    const now = new Date();
    const session = await Session.create({ name: 'Voice', userId: user.id, firstCreated: now, lastUpdated: now });
    return { userId: user.id as string, sessionId: session.id as string };
  };
  const reserve = (ids: { userId: string; sessionId: string }) =>
    reserveVoiceHold({
      ...ids,
      priorStartedAt: null,
      reservedCredits: HOLD_CREDITS,
      startedAt: new Date(),
      realtime: false,
      unaffordable: () => new Error('insufficient credits'),
      organizationId: null,
      spendFreezes: { findActiveForSubject: async () => null },
    });

  // An agent call as its route opens it: a reserve, a one-minute minimum, and no connect yet.
  const AGENT_MINIMUM = HOLD_CREDITS / 5;
  const openAgentCall = async (startedAt: Date, providerConversationId?: string) => {
    const ids = await seedSession();
    expect(
      await reserveVoiceHold({
        ...ids,
        priorStartedAt: null,
        reservedCredits: HOLD_CREDITS,
        startedAt,
        realtime: false,
        minimumCredits: AGENT_MINIMUM,
        connectGraceSeconds: VOICE_CONNECT_GRACE_SECONDS,
        ...(providerConversationId ? { providerConversationId } : {}),
        unaffordable: () => new Error('insufficient credits'),
        organizationId: null,
        spendFreezes: { findActiveForSubject: async () => null },
      })
    ).toBe(true);
    return ids;
  };
  const readHold = async (ids: { userId: string; sessionId: string }, startedAt: Date): Promise<VoiceHold> => {
    const opened = await Session.findById(ids.sessionId).lean();
    return {
      id: ids.sessionId,
      userId: ids.userId,
      voiceReservedCredits: HOLD_CREDITS,
      voiceSessionStartedAt: startedAt,
      voiceConnectedAt: opened?.voiceConnectedAt ?? null,
      voiceLastActivityAt: opened?.voiceLastActivityAt ?? null,
      voiceProviderConversationId: opened?.voiceProviderConversationId ?? null,
    };
  };
  const secondsAfter = (from: Date, seconds: number) => new Date(from.getTime() + seconds * 1000);
  // Credits for `seconds` of connected time at the hold's rate (the hold covers MAX_SESSION_SECONDS).
  const creditsFor = (seconds: number) => (HOLD_CREDITS * seconds) / MAX_SESSION_SECONDS;

  it('bills a call that waited minutes for the microphone from the end of the grace, not the hold', async () => {
    const startedAt = new Date(Date.now() - 10 * 60 * 1000);
    const ids = await openAgentCall(startedAt);
    const connectedAt = secondsAfter(startedAt, 4 * 60);
    // The browser's connect beat, once the microphone is allowed and the provider answered.
    await sessionRepository.recordVoiceActivity(ids.sessionId, connectedAt, null);
    const hold = await readHold(ids, startedAt);
    expect(hold.voiceConnectedAt).toEqual(connectedAt);

    // Hung up 45 s after connecting: billed from the grace's end, 2 min in, to 4 min 45 s.
    const billed = 4 * 60 + 45 - VOICE_CONNECT_GRACE_SECONDS;
    expect(await settleVoiceHold(hold, secondsAfter(connectedAt, 45), 'end')).toMatchObject({
      settled: true,
      connected: true,
      chargedCredits: creditsFor(billed),
      refundedCredits: HOLD_CREDITS - creditsFor(billed),
    });
    expect(await balanceOf(ids.userId)).toBe(STARTING_BALANCE - creditsFor(billed));
    expect(await ledgerRows(hold)).toBe(1);
  });

  it('bills from a connect report that landed after the settler read the hold, before its claim', async () => {
    const startedAt = new Date(Date.now() - 10 * 60 * 1000);
    const ids = await openAgentCall(startedAt);
    // The end route read the hold while the connect report was still in flight.
    const staleRead = await readHold(ids, startedAt);
    expect(staleRead.voiceConnectedAt).toBeNull();
    const connectedAt = secondsAfter(startedAt, 20);
    await sessionRepository.recordVoiceActivity(ids.sessionId, connectedAt, null);

    expect(await settleVoiceHold(staleRead, secondsAfter(connectedAt, 90), 'end')).toMatchObject({
      connected: true,
      chargedCredits: creditsFor(90),
    });
    expect(await balanceOf(ids.userId)).toBe(STARTING_BALANCE - creditsFor(90));
  });

  it('bills a call whose connect is never reported from the end of the grace to its end', async () => {
    const startedAt = new Date(Date.now() - 10 * 60 * 1000);
    const ids = await openAgentCall(startedAt);
    const hold = await readHold(ids, startedAt);
    expect(hold.voiceConnectedAt).toBeNull();

    const graceEnds = secondsAfter(startedAt, VOICE_CONNECT_GRACE_SECONDS);
    expect(await settleVoiceHold(hold, secondsAfter(graceEnds, 3 * 60), 'end')).toMatchObject({
      settled: true,
      connected: true,
      chargedCredits: creditsFor(3 * 60),
      refundedCredits: HOLD_CREDITS - creditsFor(3 * 60),
    });
    expect(await balanceOf(ids.userId)).toBe(STARTING_BALANCE - creditsFor(3 * 60));
  });

  it('bills a short call after a short wait at its one-minute minimum', async () => {
    const startedAt = new Date(Date.now() - 10 * 60 * 1000);
    const ids = await openAgentCall(startedAt);
    const connectedAt = secondsAfter(startedAt, 20);
    await sessionRepository.recordVoiceActivity(ids.sessionId, connectedAt, null);

    const hold = await readHold(ids, startedAt);
    expect(await settleVoiceHold(hold, secondsAfter(connectedAt, 45), 'end')).toMatchObject({
      chargedCredits: AGENT_MINIMUM,
      refundedCredits: HOLD_CREDITS - AGENT_MINIMUM,
    });
    expect(await balanceOf(ids.userId)).toBe(STARTING_BALANCE - AGENT_MINIMUM);
  });

  it('charges nothing and refunds the whole hold for a call that ends unconnected within the grace', async () => {
    const startedAt = new Date(Date.now() - 10 * 60 * 1000);
    const ids = await openAgentCall(startedAt);
    const hold = await readHold(ids, startedAt);

    // The caller refused the microphone a minute in.
    expect(await settleVoiceHold(hold, secondsAfter(startedAt, 60), 'end')).toMatchObject({
      settled: true,
      connected: false,
      chargedCredits: 0,
      refundedCredits: HOLD_CREDITS,
    });
    expect(await balanceOf(ids.userId)).toBe(STARTING_BALANCE);
    expect(await ledgerRows(hold)).toBe(0);
  });

  it('the sweep bills a call that reported no connect in the grace from the deadline to its last beat', async () => {
    const startedAt = new Date(Date.now() - 30 * 60 * 1000);
    const ids = await openAgentCall(startedAt);
    // Silent through the grace; beats only from 3 min in, the last 3 min past the deadline.
    const deadline = secondsAfter(startedAt, VOICE_CONNECT_GRACE_SECONDS);
    for (const seconds of [60, 120, 180]) {
      await sessionRepository.recordVoiceActivity(ids.sessionId, secondsAfter(deadline, seconds), null);
    }

    const hold = await readHold(ids, startedAt);
    expect(lastSeenAt(hold)).toEqual(secondsAfter(deadline, 180));
    expect(await settleVoiceHold(hold, lastSeenAt(hold), 'sweep')).toMatchObject({
      connected: true,
      chargedCredits: creditsFor(180),
      refundedCredits: HOLD_CREDITS - creditsFor(180),
    });
    expect(await balanceOf(ids.userId)).toBe(STARTING_BALANCE - creditsFor(180));
  });

  it('the sweep bills a call whose only beat came before the deadline at its minimum', async () => {
    const startedAt = new Date(Date.now() - 30 * 60 * 1000);
    const ids = await openAgentCall(startedAt);
    await sessionRepository.recordVoiceActivity(ids.sessionId, secondsAfter(startedAt, 90), null);

    const hold = await readHold(ids, startedAt);
    expect(await settleVoiceHold(hold, lastSeenAt(hold), 'sweep')).toMatchObject({
      connected: true,
      chargedCredits: creditsFor(60),
      refundedCredits: HOLD_CREDITS - creditsFor(60),
    });
    expect(await balanceOf(ids.userId)).toBe(STARTING_BALANCE - creditsFor(60));
  });

  it('the sweep bills a call that sent nothing at all at its minimum, as its end was never seen', async () => {
    const startedAt = new Date(Date.now() - 30 * 60 * 1000);
    const ids = await openAgentCall(startedAt);

    const hold = await readHold(ids, startedAt);
    expect(await settleVoiceHold(hold, lastSeenAt(hold), 'sweep')).toMatchObject({
      connected: true,
      chargedCredits: creditsFor(60),
      refundedCredits: HOLD_CREDITS - creditsFor(60),
    });
    expect(await balanceOf(ids.userId)).toBe(STARTING_BALANCE - creditsFor(60));
  });

  it('the sweep bills a call nobody ended from its connect to its last beat', async () => {
    const startedAt = new Date(Date.now() - 30 * 60 * 1000);
    const ids = await openAgentCall(startedAt);
    const connectedAt = secondsAfter(startedAt, 60);
    await sessionRepository.recordVoiceActivity(ids.sessionId, connectedAt, null);
    await sessionRepository.recordVoiceActivity(ids.sessionId, secondsAfter(connectedAt, 120), null);

    const hold = await readHold(ids, startedAt);
    expect(await settleVoiceHold(hold, lastSeenAt(hold), 'sweep')).toMatchObject({
      chargedCredits: creditsFor(120),
      refundedCredits: HOLD_CREDITS - creditsFor(120),
    });
    expect(await balanceOf(ids.userId)).toBe(STARTING_BALANCE - creditsFor(120));
  });

  it("the sweep bills a call for the provider's recorded 3 minutes", async () => {
    const startedAt = new Date(Date.now() - 30 * 60 * 1000);
    const ids = await openAgentCall(startedAt, 'conv_e2e');
    const readConversation = vi.fn(async () => ({
      kind: 'found' as const,
      conversation: { status: 'done' as const, startedAt: secondsAfter(startedAt, 20), durationSeconds: 180 },
    }));

    const hold = await readHold(ids, startedAt);
    expect(hold.voiceProviderConversationId).toBe('conv_e2e');
    expect(await settleVoiceHold(hold, lastSeenAt(hold), 'sweep', new Date(), { readConversation })).toMatchObject({
      connected: true,
      chargedCredits: creditsFor(180),
      refundedCredits: HOLD_CREDITS - creditsFor(180),
    });
    expect(readConversation).toHaveBeenCalledWith('conv_e2e', expect.anything());
    expect(await balanceOf(ids.userId)).toBe(STARTING_BALANCE - creditsFor(180));
  });

  it('falls back to the connect-beat rule when the provider record cannot be read', async () => {
    const startedAt = new Date(Date.now() - 30 * 60 * 1000);
    const ids = await openAgentCall(startedAt, 'conv_e2e');
    const connectedAt = secondsAfter(startedAt, 60);
    await sessionRepository.recordVoiceActivity(ids.sessionId, connectedAt, null);
    await sessionRepository.recordVoiceActivity(ids.sessionId, secondsAfter(connectedAt, 120), null);

    const hold = await readHold(ids, startedAt);
    const readConversation = vi.fn(async () => ({ kind: 'unavailable' as const, reason: 'status 503' }));
    expect(await settleVoiceHold(hold, lastSeenAt(hold), 'sweep', new Date(), { readConversation })).toMatchObject({
      chargedCredits: creditsFor(120),
    });
  });

  it('a late settler of a replaced hold claims nothing, whatever the provider says about its conversation', async () => {
    const startedAt = new Date(Date.now() - 30 * 60 * 1000);
    const ids = await openAgentCall(startedAt, 'conv_old');
    const staleRead = await readHold(ids, startedAt);
    const readConversation = vi.fn(async () => ({
      kind: 'found' as const,
      conversation: { status: 'done' as const, startedAt: secondsAfter(startedAt, 20), durationSeconds: 180 },
    }));
    // A fresh call settles the old hold, then opens its own with a new start and conversation.
    expect(await settleVoiceHold(staleRead, new Date(), 'bootstrap', new Date(), { readConversation })).toMatchObject({
      settled: true,
    });
    const replacedAt = new Date();
    expect(
      await reserveVoiceHold({
        ...ids,
        priorStartedAt: null,
        reservedCredits: HOLD_CREDITS,
        startedAt: replacedAt,
        realtime: false,
        minimumCredits: AGENT_MINIMUM,
        connectGraceSeconds: VOICE_CONNECT_GRACE_SECONDS,
        providerConversationId: 'conv_new',
        unaffordable: () => new Error('insufficient credits'),
        organizationId: null,
        spendFreezes: { findActiveForSubject: async () => null },
      })
    ).toBe(true);
    const balanceAfterReplace = await balanceOf(ids.userId);

    // The sweep or a repeat /end still holding the old read: its claim on the old start finds nothing.
    expect(await settleVoiceHold(staleRead, lastSeenAt(staleRead), 'sweep', new Date(), { readConversation })).toEqual({
      settled: false,
    });
    expect(await balanceOf(ids.userId)).toBe(balanceAfterReplace);
    expect((await readHold(ids, replacedAt)).voiceProviderConversationId).toBe('conv_new');
  });

  it('opens the hold and takes the reserve together', async () => {
    const ids = await seedSession();

    expect(await reserve(ids)).toBe(true);

    expect(await balanceOf(ids.userId)).toBe(STARTING_BALANCE - HOLD_CREDITS);
    expect((await Session.findById(ids.sessionId).lean())?.voiceReservedCredits).toBe(HOLD_CREDITS);
  });

  it('a failed reserve leaves no open hold and no balance change', async () => {
    const ids = await seedSession();
    vi.spyOn(userRepository, 'incrementCredits').mockRejectedValueOnce(new Error('balance write failed'));

    await expect(reserve(ids)).rejects.toThrow('balance write failed');

    expect(await balanceOf(ids.userId)).toBe(STARTING_BALANCE);
    const session = await Session.findById(ids.sessionId).lean();
    expect(session?.voiceSessionStartedAt ?? null).toBeNull();
    expect(session?.voiceReservedCredits ?? null).toBeNull();
  });

  it('of two concurrent bootstraps, only the one that opens the hold takes a reserve', async () => {
    const ids = await seedSession();

    const results = await Promise.all([reserve(ids), reserve(ids)]);

    expect(results.sort()).toEqual([false, true]);
    expect(await balanceOf(ids.userId)).toBe(STARTING_BALANCE - HOLD_CREDITS);
  });

  it('a reserve the balance no longer covers leaves no open hold and no balance change', async () => {
    const ids = await seedSession();
    await User.updateOne({ _id: ids.userId }, { $set: { currentCredits: HOLD_CREDITS - 1 } });

    await expect(reserve(ids)).rejects.toThrow('insufficient credits');

    expect(await balanceOf(ids.userId)).toBe(HOLD_CREDITS - 1);
    const session = await Session.findById(ids.sessionId).lean();
    expect(session?.voiceSessionStartedAt ?? null).toBeNull();
    expect(session?.voiceReservedCredits ?? null).toBeNull();
  });

  it.each([
    ['the API key that opened the hold', 'key-1'],
    ['no API key for a JWT caller', undefined],
  ])('stamps %s on the settlement ledger row', async (_label, apiKeyId) => {
    const ids = await seedSession();
    const startedAt = new Date(Date.now() - 120_000);
    const opened = await reserveVoiceHold({
      ...ids,
      priorStartedAt: null,
      reservedCredits: HOLD_CREDITS,
      startedAt,
      realtime: false,
      apiKeyId,
      unaffordable: () => new Error('insufficient credits'),
      organizationId: null,
      spendFreezes: { findActiveForSubject: async () => null },
    });
    expect(opened).toBe(true);
    const connectedAt = new Date(startedAt.getTime() + 5_000);
    await Session.updateOne({ _id: ids.sessionId }, { $set: { voiceConnectedAt: connectedAt } });

    const hold: VoiceHold = {
      id: ids.sessionId,
      userId: ids.userId,
      voiceReservedCredits: HOLD_CREDITS,
      voiceSessionStartedAt: startedAt,
      voiceConnectedAt: connectedAt,
    };
    expect(await settleVoiceHold(hold, new Date(), 'end')).toMatchObject({ settled: true });

    const row = await CreditTransaction.findOne({
      transactionId: voiceHoldSettleTransactionId(hold.id, startedAt),
    }).lean<{ apiKeyId?: string }>();
    expect(row).not.toBeNull();
    expect(row?.apiKeyId).toBe(apiKeyId);
    // The key leaves the session with the hold, so a later JWT call on it is not attributed to the key.
    const session = await Session.findById(ids.sessionId).lean<{ voiceHoldApiKeyId?: string }>();
    expect(session?.voiceHoldApiKeyId).toBeUndefined();
  });

  it('of two concurrent calls the balance covers once, only one takes a reserve', async () => {
    const first = await seedSession();
    await User.updateOne({ _id: first.userId }, { $set: { currentCredits: HOLD_CREDITS + 1 } });
    const now = new Date();
    const second = await Session.create({ name: 'Voice', userId: first.userId, firstCreated: now, lastUpdated: now });

    const results = await Promise.allSettled([
      reserve(first),
      reserve({ userId: first.userId, sessionId: second.id as string }),
    ]);

    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(await balanceOf(first.userId)).toBe(1);
    const open = await Session.countDocuments({ userId: first.userId, voiceSessionStartedAt: { $ne: null } });
    expect(open).toBe(1);
  });
});
