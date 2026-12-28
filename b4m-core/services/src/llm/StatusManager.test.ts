import { describe, it, expect, vi } from 'vitest';
import { CHAT_MESSAGE_WITHHELD_FIELDS, type IChatHistoryItemDocument, type ITurnTiming } from '@bike4mind/common';
import { StreamedChatCompletionAction } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import type { ClientMessageSender } from '@bike4mind/utils';
import { StatusManager } from './StatusManager';

function setup() {
  const sendToClient = vi.fn().mockResolvedValue(undefined);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() } as unknown as Logger;
  const manager = new StatusManager(
    { sendToClient } as unknown as ClientMessageSender,
    logger,
    'https://ws.example.test',
    'user-1'
  );
  return { manager, sendToClient, logger };
}

const makeQuest = (overrides: Partial<IChatHistoryItemDocument> = {}) => ({
  id: 'q1',
  sessionId: 's1',
  ...overrides,
});

describe('StatusManager minimal payload', () => {
  it.each([false, true])('withholds server-only fields with full payload mode %s', async skipPayloadOptimization => {
    const { manager, sendToClient } = setup();
    const quest = makeQuest({
      reply: 'Visible answer',
      ...Object.fromEntries(CHAT_MESSAGE_WITHHELD_FIELDS.map(field => [field, { privateValue: field }])),
    });
    await manager.sendStatusUpdate(quest, 'done', { skipPayloadOptimization });
    const sentQuest = sendToClient.mock.calls[0][2].quest as Record<string, unknown>;
    expect(sentQuest.reply).toBe('Visible answer');
    for (const field of CHAT_MESSAGE_WITHHELD_FIELDS) {
      expect(sentQuest).not.toHaveProperty(field);
      expect(quest).toHaveProperty(field);
    }
  });
  it('carries videoJobIds so the client can render a card per job', async () => {
    const { manager, sendToClient } = setup();
    await manager.sendStatusUpdate(makeQuest({ videoJobIds: ['a'] }), 'working');
    expect(sendToClient.mock.calls[0][2].quest.videoJobIds).toEqual(['a']);
  });

  it('carries generationJobs so the client can render a card per job', async () => {
    const { manager, sendToClient } = setup();
    await manager.sendStatusUpdate(makeQuest({ generationJobs: [{ id: 'm', kind: 'music' }] }), 'working');
    expect(sendToClient.mock.calls[0][2].quest.generationJobs).toEqual([{ id: 'm', kind: 'music' }]);
  });

  it('omits videoJobIds and generationJobs when the quest has none', async () => {
    const { manager, sendToClient } = setup();
    await manager.sendStatusUpdate(makeQuest(), 'working');
    expect(sendToClient.mock.calls[0][2].quest).not.toHaveProperty('videoJobIds');
    expect(sendToClient.mock.calls[0][2].quest).not.toHaveProperty('generationJobs');
  });

  it('carries an empty citables array so withdrawn source chips clear mid-stream', async () => {
    const { manager, sendToClient } = setup();
    const quest = makeQuest({ promptMeta: { citables: [] } } as Partial<IChatHistoryItemDocument>);
    await manager.sendStatusUpdate(quest, 'working');
    // An omitted promptMeta would leave the client's last non-empty chips in place for the stream.
    expect(sendToClient.mock.calls[0][2].quest.promptMeta).toEqual({ citables: [] });
  });

  it('omits promptMeta when the quest carries neither citables nor artifacts', async () => {
    const { manager, sendToClient } = setup();
    await manager.sendStatusUpdate(makeQuest({ promptMeta: {} } as Partial<IChatHistoryItemDocument>), 'working');
    expect(sendToClient.mock.calls[0][2].quest).not.toHaveProperty('promptMeta');
  });

  it('carries turnTiming so a retried reply shows its footnote mid-stream', async () => {
    const { manager, sendToClient } = setup();
    const turnTiming: ITurnTiming = {
      queueMs: 120,
      semaphoreWaitMs: 0,
      retries: [{ reason: 'stream_idle_timeout', delayMs: 3000, model: 'm', at: new Date() }],
      fallbackHops: 0,
    };
    await manager.sendStatusUpdate(makeQuest({ turnTiming }), 'working');

    expect(sendToClient.mock.calls[0][2].quest.turnTiming).toMatchObject({
      queueMs: 120,
      retries: [expect.any(Object)],
    });
  });

  it('omits turnTiming when the quest has none', async () => {
    const { manager, sendToClient } = setup();
    await manager.sendStatusUpdate(makeQuest(), 'working');

    expect(sendToClient.mock.calls[0][2].quest).not.toHaveProperty('turnTiming');
  });
});

describe('StatusManager prompt', () => {
  const prompt = 'a long prompt';
  const promptMeta = { prompt, warnings: ['kept'] } as unknown as IChatHistoryItemDocument['promptMeta'];
  const delivered = { connections: 1, delivered: 1, failures: [] };
  const sentQuests = (sendToClient: ReturnType<typeof vi.fn>) => sendToClient.mock.calls.map(call => call[2].quest);

  it('is on the first delivered frame only, and in neither place on the closing full frame', async () => {
    const { manager, sendToClient } = setup();
    sendToClient.mockResolvedValue(delivered);
    const quest = makeQuest({ prompt, promptMeta });
    await manager.sendStatusUpdate(quest, 'Processing', { skipPayloadOptimization: true });
    await manager.sendStatusUpdate({ ...quest, replies: ['Hi'] }, null);
    await manager.sendStatusUpdate({ ...quest, status: 'done' }, null, { skipPayloadOptimization: true });

    const [first, running, closing] = sentQuests(sendToClient);
    expect(first.prompt).toBe(prompt);
    expect(running).not.toHaveProperty('prompt');
    expect(closing).not.toHaveProperty('prompt');
    expect(closing.promptMeta).toEqual({ warnings: ['kept'] });
    expect(quest.promptMeta).toEqual({ prompt, warnings: ['kept'] });
  });

  it('is repeated until a socket takes it, and again for another quest', async () => {
    const { manager, sendToClient } = setup();
    sendToClient
      .mockResolvedValueOnce({ connections: 0, delivered: 0, failures: [] })
      .mockResolvedValueOnce({ connections: 1, delivered: 0, failures: ['throttled'] })
      .mockResolvedValue(delivered);
    for (const reply of ['a', 'ab', 'abc', 'abcd']) await manager.sendStatusUpdate(makeQuest({ prompt, reply }), null);
    await manager.sendStatusUpdate(makeQuest({ id: 'q2', prompt }), null);

    expect(sentQuests(sendToClient).map(quest => quest.prompt)).toEqual([prompt, prompt, prompt, undefined, prompt]);
  });
});

describe('StatusManager live tool steps', () => {
  const step = { id: 't1', name: 'web_search', parameters: { query: 'lakes' }, status: 'running' as const };
  const stored = [{ name: 'web_search', parameters: { query: 'lakes' }, returnValue: 'private result', success: true }];
  const promptMeta = { functionCalls: stored } as unknown as IChatHistoryItemDocument['promptMeta'];

  it('carries the steps while the turn runs, with no citables or artifacts, and no stored results', async () => {
    const { manager, sendToClient } = setup();
    manager.setLiveToolSteps(() => [step]);
    await manager.sendStatusUpdate(makeQuest({ status: 'running', promptMeta }), null);
    expect(sendToClient.mock.calls[0][2].quest.promptMeta).toEqual({ functionCalls: [step] });
  });

  it.each(['done', 'stopped'] as const)('leaves the steps out of a slim %s frame', async status => {
    const { manager, sendToClient } = setup();
    manager.setLiveToolSteps(() => [step]);
    await manager.sendStatusUpdate(makeQuest({ status, promptMeta }), null);
    expect(sendToClient.mock.calls[0][2].quest).not.toHaveProperty('promptMeta');
  });

  it('keeps the full steps on the full final frame', async () => {
    const { manager, sendToClient } = setup();
    manager.setLiveToolSteps(() => [step]);
    await manager.sendStatusUpdate(makeQuest({ status: 'done', promptMeta }), null, { skipPayloadOptimization: true });
    expect(sendToClient.mock.calls[0][2].quest.promptMeta.functionCalls).toEqual(stored);
  });
});

describe('StatusManager turn progress', () => {
  it('is on running frames only, and passes the wire schema', async () => {
    const { manager, sendToClient } = setup();
    manager.setTurnProgress(() => ({ phase: 'thinking' }));
    await manager.sendStatusUpdate(makeQuest({ status: 'running' }), null);
    await manager.sendStatusUpdate(makeQuest({ status: 'done' }), null);
    expect(sendToClient.mock.calls[0][2].turnProgress).toEqual({ phase: 'thinking' });
    expect(StreamedChatCompletionAction.parse(sendToClient.mock.calls[0][2]).turnProgress).toEqual({
      phase: 'thinking',
    });
    expect(sendToClient.mock.calls[1][2]).not.toHaveProperty('turnProgress');
  });
});

describe('StatusManager delivery record', () => {
  const failed = (reason: string) => ({ connections: 1, delivered: 0, failures: [reason] });

  it('counts delivered, unconnected and failed frames, and warns once per reason', async () => {
    const { manager, sendToClient, logger } = setup();
    const startedAt = Date.now() - 1_000;
    sendToClient
      .mockResolvedValueOnce({ connections: 1, delivered: 1, failures: [] })
      .mockResolvedValueOnce({ connections: 0, delivered: 0, failures: [] })
      .mockResolvedValueOnce(failed('gone'))
      .mockResolvedValueOnce(failed('too_large'))
      .mockResolvedValueOnce(failed('too_large'));
    for (const reply of ['a', 'ab', 'abc', 'abcd', 'abcde']) {
      await manager.sendStatusUpdate(makeQuest({ reply }), null, { skipPayloadOptimization: true });
    }

    expect(manager.deliverySnapshot(startedAt)).toEqual({
      frames: 5,
      noConnectionFrames: 2,
      failedFrames: 2,
      maxFrameBytes: expect.any(Number),
      lastDeliveredMs: expect.any(Number),
    });
    const failures = vi.mocked(logger.warn).mock.calls.filter(([line]) => String(line).includes('not delivered'));
    expect(failures).toEqual([
      [expect.any(String), { questId: 'q1', reason: 'too_large', frameBytes: expect.any(Number) }],
    ]);
  });

  it('warns once near and once over the socket size limit, still sending the frame', async () => {
    const { manager, sendToClient, logger } = setup();
    // Two bytes per character: the limit is on bytes, not string length.
    for (const length of [10, 60_000, 60_001, 70_000, 70_001]) {
      await manager.sendStatusUpdate(makeQuest({ reply: '\u00e9'.repeat(length) }), null, {
        skipPayloadOptimization: true,
      });
    }
    const sizeWarnings = vi.mocked(logger.warn).mock.calls.filter(([line]) => String(line).includes('size limit'));
    expect(sizeWarnings.map(([line]) => line)).toEqual([
      '[WebSocket] Chat frame near the size limit',
      '[WebSocket] Chat frame over the size limit',
    ]);
    expect(JSON.stringify(sizeWarnings)).not.toContain('\u00e9');
    expect(sendToClient).toHaveBeenCalledTimes(5);
  });
});
