import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import type { IAttachmentDelivery, ITurnDiagnostics, ITurnStop, ITurnTiming } from '@bike4mind/common';
import { createMongoServer } from '../../__test__/createMongoServer';
import { Quest, questRepository } from './QuestModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  await Quest.deleteMany({}, { hardDelete: true } as Record<string, unknown>);
});

const makeQuest = (overrides: Record<string, unknown> = {}) =>
  Quest.create({
    sessionId: 'session-1',
    type: 'message',
    timestamp: new Date(),
    prompt: 'hello',
    ...overrides,
  });

const fullDelivery: IAttachmentDelivery = {
  requested: 3,
  delivered: 2,
  fullyDelivered: 1,
  dropped: 1,
  droppedIds: ['file-a', 'file-b'],
};

// Fresh read from the DB, not the in-memory doc a write just returned - the whole point of this
// suite is to catch a schema path that Mongoose accepts on write but silently drops on the way in.
const readRaw = async (id: string) => Quest.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });

describe('Quest.attachmentDelivery persistence', () => {
  it('round-trips every sub-field through a real write and a fresh read', async () => {
    const quest = await makeQuest({ attachmentDelivery: fullDelivery });

    const raw = await readRaw(quest._id.toString());

    // Deep equality against the literal covers every sub-field and its type: a dropped path reads
    // back as undefined, and a mis-declared droppedIds reads back as something other than an array.
    expect(raw?.attachmentDelivery).toEqual(fullDelivery);
  });
});

describe('Quest.turnTiming persistence', () => {
  const turnTiming: ITurnTiming = {
    queueMs: 120,
    contextBuildMs: 2400,
    semaphoreWaitMs: 35,
    totalMs: 415000,
    retries: [
      {
        reason: 'stream_idle_timeout',
        delayMs: 3500,
        model: 'model-a',
        at: new Date('2026-10-21T02:21:46Z'),
      },
      {
        reason: 'rate_limit',
        status: 429,
        retryAfterMs: 2000,
        requestId: 'req_123',
        delayMs: 2000,
        model: 'model-a',
        at: new Date('2026-10-21T02:23:20Z'),
      },
    ],
    fallbackHops: 1,
  };

  it('round-trips every sub-field, including the retries array, through a real write', async () => {
    const quest = await makeQuest({ turnTiming });

    const raw = await readRaw(quest._id.toString());

    expect(raw?.turnTiming).toEqual(turnTiming);
  });

  it('is kept by the findPageBySessionId projection, so it survives a reload', async () => {
    await makeQuest({ turnTiming });

    const page = await questRepository.findPageBySessionId('session-1', { limit: 10, page: 1 });

    expect(page.data[0]?.turnTiming).toMatchObject({ queueMs: 120, fallbackHops: 1 });
  });
});

describe('Quest.fallbackInfo persistence', () => {
  const fallbackInfo = {
    sessionId: 'session-1',
    primaryModel: 'claude-opus-4-8',
    primaryModelName: 'Claude Opus 4.8',
    fallbackModel: 'gpt-5',
    fallbackModelName: 'GPT-5',
    primaryModelBackend: 'anthropic',
    fallbackModelBackend: 'openai',
    reason: '429 rate limit exceeded',
    timestamp: 1_760_000_000_000,
  };

  it('round-trips through create and a fresh read', async () => {
    const quest = await makeQuest({ fallbackInfo });

    const raw = await readRaw(quest._id.toString());

    expect(raw?.fallbackInfo).toEqual(fallbackInfo);
  });

  // The completion pipeline writes through BaseRepository.update, not create.
  it('survives the update path the completion pipeline saves through', async () => {
    const quest = await makeQuest();

    await questRepository.update({ id: quest._id.toString(), fallbackInfo });

    const raw = await readRaw(quest._id.toString());
    expect(raw?.fallbackInfo).toEqual(fallbackInfo);
  });

  // `$set` drops undefined, so retries and switched-then-failed turns clear it with null.
  it('is cleared by an update that sets it to null', async () => {
    const quest = await makeQuest({ fallbackInfo });

    await questRepository.update({ id: quest._id.toString(), fallbackInfo: null });

    const raw = await readRaw(quest._id.toString());
    expect(raw?.fallbackInfo).toBeNull();
  });

  it('stays absent on a turn that did not fall back', async () => {
    const quest = await makeQuest();

    const raw = await readRaw(quest._id.toString());

    expect(raw && 'fallbackInfo' in raw).toBe(false);
  });
});

describe('QuestRepository.recordAttachmentOutcomeByAgentExecutionId', () => {
  it('writes both attachmentNotices and attachmentDelivery when notices are non-empty', async () => {
    const quest = await makeQuest({ agentExecutionId: 'exec-1' });

    await questRepository.recordAttachmentOutcomeByAgentExecutionId('exec-1', {
      notices: ['file-b could not be delivered'],
      delivery: fullDelivery,
    });

    const raw = await readRaw(quest._id.toString());

    expect(raw?.attachmentNotices).toEqual(['file-b could not be delivered']);
    expect(raw?.attachmentDelivery).toEqual(fullDelivery);
  });

  it('writes attachmentDelivery but leaves a pre-set attachmentNotices untouched when notices is empty', async () => {
    const quest = await makeQuest({
      agentExecutionId: 'exec-2',
      attachmentNotices: ['earlier writer left this notice'],
    });

    await questRepository.recordAttachmentOutcomeByAgentExecutionId('exec-2', {
      notices: [],
      delivery: fullDelivery,
    });

    const raw = await readRaw(quest._id.toString());

    expect(raw?.attachmentNotices).toEqual(['earlier writer left this notice']);
    expect(raw?.attachmentDelivery).toEqual(fullDelivery);
  });

  it('is a silent no-op when no quest matches the agentExecutionId', async () => {
    await expect(
      questRepository.recordAttachmentOutcomeByAgentExecutionId('no-such-execution', {
        notices: [],
        delivery: fullDelivery,
      })
    ).resolves.not.toThrow();
  });
});

describe('pendingAction.customConnector', () => {
  const customConnector = {
    connectionId: 'conn-1',
    slug: 'acme',
    displayName: 'Acme',
    urlHost: 'mcp.acme.test',
  };

  it('survives the repository save a chat turn uses, so Confirm can read it back', async () => {
    const quest = await makeQuest({ status: 'running' });

    await questRepository.updateIfUnfinished({
      id: quest._id.toString(),
      pendingAction: { tool: 'create', params: { title: 't' }, ts: 42, customConnector },
    });

    const raw = await Quest.collection.findOne({ _id: quest._id });
    expect(raw?.pendingAction).toMatchObject({ tool: 'create', params: { title: 't' }, ts: 42, customConnector });
  });

  it('refuses a connector ref missing a required field', async () => {
    const quest = await makeQuest();

    await expect(
      Quest.create({
        sessionId: 'session-1',
        type: 'message',
        timestamp: new Date(),
        prompt: quest.prompt,
        pendingAction: { tool: 'create', params: {}, ts: 1, customConnector: { connectionId: 'c1' } },
      })
    ).rejects.toThrow(/slug|displayName|urlHost/);
  });
});

describe('Quest turn stop and diagnostics persistence', () => {
  const turnDiagnostics: ITurnDiagnostics = {
    observedMs: 300_000,
    phase: 'thinking',
    phaseMs: { preparing: 1, waiting_for_model: 2, thinking: 3, writing: 4, tool_call: 5, finishing: 6 },
    attempts: 2,
    firstEventMs: 10,
    lastEventMs: 20,
    lastSignalMs: 30,
    quietMs: 40,
    reportsKeepalive: true,
    firstThinkingMs: 50,
    longestSignalGapMs: 60,
    longestSilenceMs: 70,
    charsShown: 0,
    delivery: { frames: 5, noConnectionFrames: 1, failedFrames: 2, maxFrameBytes: 900, lastDeliveredMs: 80 },
  };

  it('round-trips every sub-field through a real write', async () => {
    const turnStop: ITurnStop = { cause: 'credit_cap', at: new Date('2026-01-02T03:04:05Z') };
    const quest = await makeQuest({ turnStop, turnDiagnostics });

    const raw = await readRaw(quest._id.toString());

    expect(raw?.turnStop).toEqual(turnStop);
    expect(raw?.turnDiagnostics).toEqual(turnDiagnostics);
  });

  it('keeps the estimated share of the output it was charged for', async () => {
    const tokenUsage = { outputTokens: 1_300, estimatedThinkingTokens: 1_200 };
    const quest = await makeQuest({ promptMeta: { session: { id: 's1', userId: 'u1' }, tokenUsage } });

    const raw = await readRaw(quest._id.toString());

    expect(raw?.promptMeta?.tokenUsage).toMatchObject(tokenUsage);
  });

  it('records a voice cancel, readable by the running turn', async () => {
    const quest = await makeQuest({ status: 'running' });

    await questRepository.markStopped(quest._id.toString());

    expect(await questRepository.findByIdWithStatus(quest._id.toString())).toMatchObject({
      status: 'stopped',
      turnStop: { cause: 'voice_cancel', at: expect.any(Date) },
    });
  });
});
