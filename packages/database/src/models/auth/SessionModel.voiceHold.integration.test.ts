import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import { Session, sessionRepository } from './SessionModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await Session.deleteMany({});
});

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000);

async function seed(
  name: string,
  voiceReservedCredits: number | null,
  voiceSessionStartedAt: Date | null,
  voiceBilledCredits?: number
) {
  const now = new Date();
  const doc = await Session.create({
    name,
    userId: 'user-1',
    firstCreated: now,
    lastUpdated: now,
    voiceReservedCredits,
    voiceSessionStartedAt,
    ...(voiceBilledCredits === undefined ? {} : { voiceBilledCredits }),
  });
  return doc.id as string;
}

describe('sessionRepository voice holds', () => {
  it('finds only live holds started before the cutoff, oldest first and bounded', async () => {
    const oldest = await seed('oldest', 100, minutesAgo(90));
    const older = await seed('older', 100, minutesAgo(60));
    await seed('third', 100, minutesAgo(45));
    await seed('recent', 100, minutesAgo(1));
    await seed('no-reservation', null, minutesAgo(60));
    await seed('settled', null, null);

    const holds = await sessionRepository.findStaleVoiceHolds(minutesAgo(30), minutesAgo(30), 2);

    expect(holds.map(h => h.id)).toEqual([oldest, older]);
    expect(holds[0]).toMatchObject({ userId: 'user-1', voiceReservedCredits: 100, realtime: false });
    expect(holds[0].voiceSessionStartedAt).toBeInstanceOf(Date);
  });

  it('counts only live holds started after the cutoff', async () => {
    // beforeEach only soft-deletes, and countDocuments is not filtered by softDeletePlugin.
    await Session.collection.deleteMany({});
    await seed('recent', 100, minutesAgo(1));
    await seed('recent-realtime', 100, minutesAgo(5), 0);
    await seed('old', 100, minutesAgo(30));
    await seed('no-reservation', null, minutesAgo(1));
    await seed('zero-reservation', 0, minutesAgo(1));
    await seed('settled', null, null);

    expect(await sessionRepository.countOpenVoiceHolds(minutesAgo(10))).toBe(2);
  });

  it("returns only the user's own open agent holds started after the cutoff", async () => {
    // beforeEach only soft-deletes, and this query includes deleted notebooks.
    await Session.collection.deleteMany({});
    const connectedAt = minutesAgo(2);
    const startedAt = minutesAgo(3);
    const live = await seed('live', 100, startedAt);
    await Session.updateOne({ _id: live }, { $set: { voiceProviderConversationId: 'conv_1' } });
    await sessionRepository.recordVoiceActivity(live, connectedAt, startedAt);
    await seed('realtime', 100, minutesAgo(2), 0);
    await seed('no-reservation', null, minutesAgo(2));
    await seed('older', 100, minutesAgo(20));
    const claimedStart = minutesAgo(4);
    await sessionRepository.claimVoiceHold(await seed('claimed', 100, claimedStart), claimedStart);
    const other = await seed('other-user', 100, minutesAgo(2));
    await Session.updateOne({ _id: other }, { $set: { userId: 'user-2' } });

    expect(await sessionRepository.findOpenAgentVoiceHoldsByUserId('user-1', minutesAgo(10))).toEqual([
      {
        sessionId: live,
        voiceSessionStartedAt: startedAt,
        voiceConnectedAt: connectedAt,
        voiceLastActivityAt: connectedAt,
        voiceProviderConversationId: 'conv_1',
      },
    ]);
  });

  it('still returns an open agent hold after its notebook is deleted', async () => {
    await Session.collection.deleteMany({});
    const startedAt = minutesAgo(3);
    const id = await seed('deleted', 100, startedAt);
    await Session.deleteOne({ _id: id });

    expect(await Session.findById(id)).toBeNull();
    expect(await sessionRepository.findOpenAgentVoiceHoldsByUserId('user-1', minutesAgo(10))).toMatchObject([
      { voiceSessionStartedAt: startedAt, voiceConnectedAt: null, voiceProviderConversationId: null },
    ]);
  });

  it('holds a realtime hold (billed per response) to its own, later cutoff', async () => {
    const elevenLabs = await seed('elevenlabs', 100, minutesAgo(45));
    await seed('live-realtime', 100, minutesAgo(45), 30);
    const staleRealtime = await seed('stale-realtime', 100, minutesAgo(90), 0);

    const holds = await sessionRepository.findStaleVoiceHolds(minutesAgo(30), minutesAgo(70), 10);

    expect(holds.map(h => [h.id, h.realtime])).toEqual([
      [staleRealtime, true],
      [elevenLabs, false],
    ]);
  });

  it('lets exactly one concurrent claim win and clears the hold', async () => {
    const startedAt = minutesAgo(60);
    const id = await seed('call', 100, startedAt);

    const results = await Promise.all([
      sessionRepository.claimVoiceHold(id, startedAt),
      sessionRepository.claimVoiceHold(id, startedAt),
    ]);

    expect(results.filter(Boolean)).toEqual([
      { billedCredits: null, payerId: null, apiKeyId: null, minimumCredits: null },
    ]);
    const after = await Session.findById(id).lean();
    expect(after).toMatchObject({ voiceReservedCredits: null, voiceSessionStartedAt: null });
  });

  it('with realtimeOnly, claims a realtime hold but leaves an ElevenLabs hold untouched', async () => {
    const startedAt = minutesAgo(5);
    const elevenLabs = await seed('elevenlabs', 100, startedAt);
    const realtime = await seed('realtime', 100, startedAt, 30);

    expect(await sessionRepository.claimVoiceHold(elevenLabs, startedAt, { realtimeOnly: true })).toBeNull();
    expect(await Session.findById(elevenLabs).lean()).toMatchObject({
      voiceReservedCredits: 100,
      voiceSessionStartedAt: startedAt,
    });

    expect(await sessionRepository.claimVoiceHold(realtime, startedAt, { realtimeOnly: true })).toEqual({
      billedCredits: 30,
      payerId: null,
      apiKeyId: null,
      minimumCredits: null,
    });
    expect(await Session.findById(realtime).lean()).toMatchObject({
      voiceReservedCredits: null,
      voiceSessionStartedAt: null,
    });
  });

  it('lets exactly one of two concurrent bootstraps open its hold over the same prior state', async () => {
    const id = await seed('call', null, null);
    const first = minutesAgo(0);
    const second = new Date(first.getTime() + 1);

    const results = await Promise.all([
      sessionRepository.openVoiceHold(id, null, {
        voiceReservedCredits: 100,
        voiceSessionStartedAt: first,
        realtime: false,
        payerId: 'u1',
      }),
      sessionRepository.openVoiceHold(id, null, {
        voiceReservedCredits: 100,
        voiceSessionStartedAt: second,
        realtime: false,
        payerId: 'u1',
      }),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    const after = await Session.findById(id).lean();
    expect(after?.voiceSessionStartedAt).toEqual(results[0] ? first : second);
  });

  it('does not open over a reserved hold restored at the start the bootstrap read', async () => {
    const prior = minutesAgo(5);
    const id = await seed('call', 100, prior);

    expect(
      await sessionRepository.openVoiceHold(id, prior, {
        voiceReservedCredits: 100,
        voiceSessionStartedAt: minutesAgo(0),
        realtime: false,
        payerId: 'u1',
      })
    ).toBe(false);
    const after = await Session.findById(id).lean();
    expect(after).toMatchObject({ voiceReservedCredits: 100, voiceSessionStartedAt: prior });
  });

  it('opens over an unclaimed no-reserve prior hold, and drops its realtime marker for an ElevenLabs hold', async () => {
    const prior = minutesAgo(5);
    const id = await seed('call', null, prior, 0);
    const startedAt = minutesAgo(0);

    expect(
      await sessionRepository.openVoiceHold(id, prior, {
        voiceReservedCredits: 100,
        voiceSessionStartedAt: startedAt,
        realtime: false,
        payerId: 'u1',
      })
    ).toBe(true);
    const after = await Session.findById(id).lean();
    expect(after).toMatchObject({
      voiceReservedCredits: 100,
      voiceSessionStartedAt: startedAt,
      voiceConnectedAt: null,
    });
    expect(after).not.toHaveProperty('voiceBilledCredits');
  });

  it('gives a realtime hold the billed-credits marker, and never opens over a newer hold', async () => {
    const id = await seed('call', 100, minutesAgo(1));

    expect(
      await sessionRepository.openVoiceHold(id, null, {
        voiceReservedCredits: 100,
        voiceSessionStartedAt: new Date(),
        realtime: true,
        payerId: 'u1',
      })
    ).toBe(false);
    await Session.updateOne({ _id: id }, { $set: { voiceSessionStartedAt: null } });
    expect(
      await sessionRepository.openVoiceHold(id, null, {
        voiceReservedCredits: 50,
        voiceSessionStartedAt: new Date(),
        realtime: true,
        payerId: 'u1',
      })
    ).toBe(true);
    expect(await Session.findById(id).lean()).toMatchObject({ voiceReservedCredits: 50, voiceBilledCredits: 0 });
  });

  it("never claims a newer call's hold with a stale start time", async () => {
    const id = await seed('call', 100, minutesAgo(1));

    expect(await sessionRepository.claimVoiceHold(id, minutesAgo(60))).toBeNull();
    expect(await Session.findById(id).lean()).toMatchObject({ voiceReservedCredits: 100 });
  });

  it('records who paid a hold when it opens, and hands it to the one claim that settles it', async () => {
    const id = await seed('call', null, null);
    const startedAt = minutesAgo(0);

    await sessionRepository.openVoiceHold(id, null, {
      voiceReservedCredits: 100,
      voiceSessionStartedAt: startedAt,
      realtime: false,
      payerId: 'payer-1',
    });
    expect(await Session.findById(id).lean()).toMatchObject({ voiceHoldUserId: 'payer-1' });

    expect(await sessionRepository.claimVoiceHold(id, startedAt)).toEqual({
      billedCredits: null,
      payerId: 'payer-1',
      apiKeyId: null,
      minimumCredits: null,
    });
    expect(await Session.findById(id).lean()).not.toHaveProperty('voiceHoldUserId');
  });

  it('opens an agent call not yet connected, and hands its minimum charge to the one claim', async () => {
    const id = await seed('call', null, null);
    const startedAt = minutesAgo(0);

    await sessionRepository.openVoiceHold(id, null, {
      voiceReservedCredits: 100,
      voiceSessionStartedAt: startedAt,
      realtime: false,
      payerId: 'payer-1',
      minimumCredits: 20,
    });
    // Only the call's first activity signal marks it connected, so time before it is never billed.
    expect(await Session.findById(id).lean()).toMatchObject({ voiceConnectedAt: null, voiceMinimumCredits: 20 });

    expect(await sessionRepository.claimVoiceHold(id, startedAt)).toEqual({
      billedCredits: null,
      payerId: 'payer-1',
      apiKeyId: null,
      minimumCredits: 20,
    });
    expect(await Session.findById(id).lean()).not.toHaveProperty('voiceMinimumCredits');
  });

  it('records the API key that opened a hold, and hands it to the one claim that settles it', async () => {
    const id = await seed('call', null, null);
    const startedAt = minutesAgo(0);

    await sessionRepository.openVoiceHold(id, null, {
      voiceReservedCredits: 100,
      voiceSessionStartedAt: startedAt,
      realtime: true,
      payerId: 'payer-1',
      apiKeyId: 'key-1',
    });
    expect(await Session.findById(id).lean()).toMatchObject({ voiceHoldApiKeyId: 'key-1' });

    expect(await sessionRepository.claimVoiceHold(id, startedAt)).toEqual({
      billedCredits: 0,
      payerId: 'payer-1',
      apiKeyId: 'key-1',
      minimumCredits: null,
    });
    expect(await Session.findById(id).lean()).not.toHaveProperty('voiceHoldApiKeyId');
  });

  it("stores the call's slot lease with its hold, drops it when a call without one opens over it, and clears it on claim", async () => {
    const id = await seed('call', null, null);
    const first = minutesAgo(1);
    // No reserve (credits off), so this hold is never claimed before the next call opens over it.
    await sessionRepository.openVoiceHold(id, null, {
      voiceReservedCredits: null,
      voiceSessionStartedAt: first,
      realtime: false,
      payerId: 'payer-1',
      callSlotId: 'slot-1',
    });
    expect(await Session.findById(id).lean()).toMatchObject({ voiceCallSlotId: 'slot-1' });

    const second = minutesAgo(0);
    await sessionRepository.openVoiceHold(id, first, {
      voiceReservedCredits: 100,
      voiceSessionStartedAt: second,
      realtime: false,
      payerId: 'payer-1',
    });
    expect(await Session.findById(id).lean()).not.toHaveProperty('voiceCallSlotId');

    await Session.updateOne({ _id: id }, { $set: { voiceCallSlotId: 'slot-2' } });
    await sessionRepository.claimVoiceHold(id, second);
    expect(await Session.findById(id).lean()).not.toHaveProperty('voiceCallSlotId');
  });

  it("binds the provider's conversation id to a hold, hands it to the one claim, and drops it after", async () => {
    const id = await seed('call', null, null);
    const first = minutesAgo(1);
    await sessionRepository.openVoiceHold(id, null, {
      voiceReservedCredits: null,
      voiceSessionStartedAt: first,
      realtime: false,
      payerId: 'payer-1',
      providerConversationId: 'conv_1',
    });
    expect(await Session.findById(id).lean()).toMatchObject({ voiceProviderConversationId: 'conv_1' });
    const [stale] = await sessionRepository.findStaleVoiceHolds(minutesAgo(-1), minutesAgo(-1), 10);
    // A no-reserve hold is not swept; the stale query is checked on a reserved one below.
    expect(stale).toBeUndefined();

    // A call opened over an unclaimed hold without an id of its own never inherits the old one.
    const second = minutesAgo(0);
    await sessionRepository.openVoiceHold(id, first, {
      voiceReservedCredits: 100,
      voiceSessionStartedAt: second,
      realtime: false,
      payerId: 'payer-1',
    });
    expect(await Session.findById(id).lean()).not.toHaveProperty('voiceProviderConversationId');

    const other = await seed('other', null, null);
    const startedAt = minutesAgo(30);
    await sessionRepository.openVoiceHold(other, null, {
      voiceReservedCredits: 100,
      voiceSessionStartedAt: startedAt,
      realtime: false,
      payerId: 'payer-1',
      providerConversationId: 'conv_2',
    });
    const swept = await sessionRepository.findStaleVoiceHolds(minutesAgo(15), minutesAgo(15), 10);
    expect(swept).toEqual([expect.objectContaining({ id: other, voiceProviderConversationId: 'conv_2' })]);
    expect(await sessionRepository.claimVoiceHold(other, startedAt)).toMatchObject({
      providerConversationId: 'conv_2',
    });
    expect(await Session.findById(other).lean()).not.toHaveProperty('voiceProviderConversationId');
  });

  it('drops the key of an unclaimed hold when a JWT call opens over it', async () => {
    const id = await seed('call', null, null);
    const first = minutesAgo(1);
    // No reserve (credits off), so the key-opened hold is never claimed before the next call.
    await sessionRepository.openVoiceHold(id, null, {
      voiceReservedCredits: null,
      voiceSessionStartedAt: first,
      realtime: false,
      payerId: 'payer-1',
      apiKeyId: 'key-1',
    });

    expect(
      await sessionRepository.openVoiceHold(id, first, {
        voiceReservedCredits: null,
        voiceSessionStartedAt: minutesAgo(0),
        realtime: false,
        payerId: 'payer-1',
      })
    ).toBe(true);
    expect(await Session.findById(id).lean()).not.toHaveProperty('voiceHoldApiKeyId');
  });

  it('marks a hold connected once and keeps its latest activity', async () => {
    const id = await seed('call', 100, minutesAgo(10));
    const first = minutesAgo(9);
    const later = minutesAgo(5);

    await sessionRepository.recordVoiceActivity(id, first);
    await sessionRepository.recordVoiceActivity(id, later);
    // A delayed report from earlier must not move either marker back.
    await sessionRepository.recordVoiceActivity(id, minutesAgo(8));

    const after = await Session.findById(id).lean();
    expect(after?.voiceConnectedAt).toEqual(first);
    expect(after?.voiceLastActivityAt).toEqual(later);
    const [stale] = await sessionRepository.findStaleVoiceHolds(new Date(), new Date(), 1);
    expect(stale).toMatchObject({ voiceConnectedAt: first, voiceLastActivityAt: later });
  });

  it('leaves a newer hold untouched by activity from the hold it replaced', async () => {
    const oldStart = minutesAgo(10);
    const newStart = minutesAgo(2);
    const id = await seed('call', 100, newStart);

    // A reconnect's token names the replaced hold, so the proxy sees no match and refuses the turn (402).
    expect(await sessionRepository.recordVoiceActivity(id, minutesAgo(1), oldStart)).toBe(false);
    expect(await Session.findById(id).lean()).toMatchObject({ voiceConnectedAt: null, voiceLastActivityAt: null });

    const at = minutesAgo(1);
    await sessionRepository.recordVoiceActivity(id, at, newStart);
    expect(await Session.findById(id).lean()).toMatchObject({ voiceConnectedAt: at, voiceLastActivityAt: at });
  });

  it('reports whether it matched an open hold with the named start', async () => {
    const startedAt = minutesAgo(10);
    const id = await seed('call', 100, startedAt);

    expect(await sessionRepository.recordVoiceActivity(id, minutesAgo(9), startedAt)).toBe(true);
    expect(await sessionRepository.recordVoiceActivity(id, minutesAgo(8))).toBe(true);
    expect(await sessionRepository.recordVoiceActivity(id, minutesAgo(8), minutesAgo(20))).toBe(false);

    await sessionRepository.claimVoiceHold(id, startedAt);
    expect(await sessionRepository.recordVoiceActivity(id, minutesAgo(1), startedAt)).toBe(false);
    expect(await sessionRepository.recordVoiceActivity(id, minutesAgo(1))).toBe(false);
  });

  it('marks only a realtime hold when asked for realtimeOnly', async () => {
    const elevenLabs = await seed('elevenlabs', 100, minutesAgo(10));
    const realtime = await seed('realtime', 100, minutesAgo(10), 0);
    const at = minutesAgo(1);

    expect(await sessionRepository.recordVoiceActivity(elevenLabs, at, null, { realtimeOnly: true })).toBe(false);
    expect(await sessionRepository.recordVoiceActivity(realtime, at, null, { realtimeOnly: true })).toBe(true);

    expect(await Session.findById(elevenLabs).lean()).toMatchObject({
      voiceConnectedAt: null,
      voiceLastActivityAt: null,
    });
    expect(await Session.findById(realtime).lean()).toMatchObject({ voiceConnectedAt: at, voiceLastActivityAt: at });
  });

  it('records no activity without an open hold, and a claim clears the markers', async () => {
    const startedAt = minutesAgo(10);
    const id = await seed('call', 100, startedAt);
    await sessionRepository.recordVoiceActivity(id, minutesAgo(9));

    await sessionRepository.claimVoiceHold(id, startedAt);
    await sessionRepository.recordVoiceActivity(id, minutesAgo(1));

    expect(await Session.findById(id).lean()).toMatchObject({ voiceConnectedAt: null, voiceLastActivityAt: null });
  });
});

describe('stale voice hold sweep index', () => {
  it('can serve the real findStaleVoiceHolds query from the partial open-hold index', async () => {
    await Session.init();
    for (let i = 0; i < 40; i++) {
      await seed(`idle-${i}`, null, null);
      await seed(`unreserved-${i}`, null, minutesAgo(60 + i));
      await seed(`hold-${i}`, 100, minutesAgo(60 + i), i % 2 === 0 ? 0 : undefined);
    }

    // Capture the filter the repository actually sends (soft-delete plugin included), so the
    // assertion cannot drift from the query it is meant to pin.
    let filter: Record<string, unknown> | undefined;
    let holdIds: string[] = [];
    mongoose.set('debug', (_collection: string, method: string, query: Record<string, unknown>) => {
      if (method === 'find') filter = query;
    });
    try {
      const holds = await sessionRepository.findStaleVoiceHolds(minutesAgo(30), minutesAgo(30), 200);
      holdIds = holds.map(hold => hold.id);
    } finally {
      mongoose.set('debug', false);
    }
    expect(filter).toBeDefined();

    // Small fixtures can favor another index; pin this one to verify its results and plan.
    const indexedQuery = Session.collection
      .find(filter as Record<string, unknown>)
      .hint('voiceSessionStartedAt_1_openVoiceHold')
      .sort({ voiceSessionStartedAt: 1 })
      .limit(200);
    const indexedHolds = await indexedQuery.toArray();
    expect(holdIds).toHaveLength(40);
    expect(indexedHolds.map(hold => hold._id.toString())).toEqual(holdIds);

    const explain = await indexedQuery.explain('queryPlanner');
    const indexNames: string[] = [];
    const walk = (stage: { indexName?: string; inputStage?: unknown; inputStages?: unknown[] } | undefined) => {
      if (!stage) return;
      if (stage.indexName) indexNames.push(stage.indexName);
      walk(stage.inputStage as typeof stage);
      stage.inputStages?.forEach(child => walk(child as typeof stage));
    };
    walk(explain.queryPlanner.winningPlan);

    expect(indexNames.length).toBeGreaterThan(0);
    expect(new Set(indexNames)).toEqual(new Set(['voiceSessionStartedAt_1_openVoiceHold']));
  });
});
