import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IGenerationJobDocument } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';

const m = vi.hoisted(() => ({
  recordFeatureUsed: vi.fn(),
  recordFeatureOutcome: vi.fn(),
  findOperation: vi.fn(),
  findQuest: vi.fn(),
}));
vi.mock('./featureUsed', () => ({ recordFeatureUsed: m.recordFeatureUsed }));
vi.mock('@bike4mind/database/uniqueIndexes', () => ({ assertUniqueIndexes: vi.fn() }));
vi.mock('@bike4mind/database/models/analytics/FeatureOperationModel', () => ({
  FeatureOperation: { findOne: (...args: unknown[]) => ({ lean: () => m.findOperation(...args) }) },
  FeatureOperationCoverage: {},
  markFeatureCoverage: vi.fn(),
  recordFeatureAttempt: vi.fn(),
  recordFeatureOutcome: m.recordFeatureOutcome,
}));
vi.mock('@bike4mind/database/models/content/QuestModel', () => ({
  Quest: { findById: () => ({ lean: () => m.findQuest() }) },
}));
vi.mock('@bike4mind/database/models/ai/GenerationJobModel', () => ({ generationJobRepository: {} }));

import {
  createTurnFeatureReporter,
  recordCompletionUsed,
  settleFeatureOperationFromJob,
  settleFeatureOperationFromQuest,
} from './featureOperations';

const logger = { warn: vi.fn() } as unknown as Logger;
const sent = () => m.recordFeatureUsed.mock.calls.map(([input]) => input);

beforeEach(() => {
  vi.clearAllMocks();
  m.recordFeatureUsed.mockResolvedValue(undefined);
  m.recordFeatureOutcome.mockResolvedValue(true);
  m.findQuest.mockResolvedValue({ status: 'done' });
});

describe('recordCompletionUsed', () => {
  it.each([
    ['web', 'chat'],
    ['desktop', 'chat'],
    ['cli', 'chat'],
    ['api', 'api_request'],
    ['mcp', 'api_request'],
  ] as const)('counts a %s completion only as %s', async (client, feature) => {
    await recordCompletionUsed({ userId: 'u1', client }, logger);
    expect(sent()).toEqual([{ feature, userId: 'u1', client }]);
  });
});

describe('settleFeatureOperationFromQuest', () => {
  const settle = async (row: Record<string, unknown> | null) => {
    m.findOperation.mockResolvedValue(row && { feature: 'chat', userId: 'u1', client: 'web', ...row });
    await settleFeatureOperationFromQuest('q1', logger);
    return sent();
  };

  it('counts a succeeded chat under its client', async () => {
    expect(await settle({})).toEqual([{ feature: 'chat', userId: 'u1', client: 'web' }]);
  });

  it('counts an api chat as an API request only', async () => {
    expect(await settle({ client: 'api' })).toEqual([{ feature: 'api_request', userId: 'u1', client: 'api' }]);
  });

  it('counts nothing for a chat its MCP tool call already counts, nor for an agent chat', async () => {
    expect(await settle({ client: 'mcp', countedByCaller: true })).toEqual([]);
    expect(await settle({ client: 'agent' })).toEqual([]);
  });

  it('counts an image whatever the client, with no client for an agent', async () => {
    await settle({ feature: 'image_generation', client: 'mcp', countedByCaller: true });
    await settle({ feature: 'image_edit', client: 'agent' });
    expect(sent()).toEqual([
      { feature: 'image_generation', userId: 'u1', client: 'mcp' },
      { feature: 'image_edit', userId: 'u1' },
    ]);
  });

  it.each([
    ['failed', { status: 'done', type: 'error' }],
    ['stopped', { status: 'stopped' }],
    ['running', { status: 'running' }],
  ])('counts nothing for a %s quest', async (_name, quest) => {
    m.findQuest.mockResolvedValue(quest);
    expect(await settle({})).toEqual([]);
  });

  it('counts nothing for a quest with no recorded attempt', async () => {
    m.recordFeatureOutcome.mockResolvedValue(false);
    expect(await settle({})).toEqual([]);
  });
});

describe('settleFeatureOperationFromJob', () => {
  const settle = async (over: Record<string, unknown>) => {
    const job = {
      id: 'j1',
      kind: 'image',
      state: 'succeeded',
      requestedBy: 'u1',
      payload: { request: { mode: 'generate' } },
      ...over,
    };
    await settleFeatureOperationFromJob(job as unknown as IGenerationJobDocument, logger);
    return sent();
  };

  it('counts a recorded operation once, from its row', async () => {
    m.findOperation.mockResolvedValue({ feature: 'image_generation', userId: 'u1', client: 'web' });
    expect(await settle({ questId: 'q1', client: 'web' })).toEqual([
      { feature: 'image_generation', userId: 'u1', client: 'web' },
    ]);
  });

  it('counts a job with no recorded operation from the job itself', async () => {
    m.recordFeatureOutcome.mockResolvedValue(false);
    await settle({ questId: 'q1', client: 'desktop', payload: { request: { mode: 'edit' } } });
    await settle({});
    expect(sent()).toEqual([
      { feature: 'image_edit', userId: 'u1', client: 'desktop' },
      { feature: 'image_generation', userId: 'u1' },
    ]);
  });

  it('counts an agent image with an unknown client once, with the client omitted', async () => {
    m.recordFeatureOutcome.mockResolvedValue(false);
    expect(await settle({ questId: 'q1', source: 'agent', idempotencyKey: 'k1:0/1' })).toStrictEqual([
      { feature: 'image_generation', userId: 'u1' },
    ]);
  });

  it('counts a chat image whose job finished before its attempt row exactly once, from the row', async () => {
    const job = { questId: 'q1', source: 'agent' };
    m.recordFeatureOutcome.mockResolvedValue(false);
    expect(await settle(job)).toEqual([]);
    m.recordFeatureOutcome.mockResolvedValue(true);
    m.findOperation.mockResolvedValue({ feature: 'image_generation', userId: 'u1', client: 'web' });
    expect(await settle(job)).toEqual([{ feature: 'image_generation', userId: 'u1', client: 'web' }]);
  });

  it('counts nothing for a notCounted job that has a recorded operation', async () => {
    m.findOperation.mockResolvedValue({ feature: 'image_generation', userId: 'u1', client: 'web' });
    expect(await settle({ questId: 'q1', notCounted: true })).toEqual([]);
  });

  it.each([
    ['a quest job that may be ahead of its attempt row', { questId: 'q1' }],
    ['an impersonated job', { client: 'web', impersonated: true }],
    ['a notCounted job', { questId: 'q1', idempotencyKey: 'k1:0/1', notCounted: true }],
    ['a failed job', { client: 'web', state: 'failed' }],
    ['a blocked job', { client: 'web', state: 'blocked' }],
    ['a cancelled job', { client: 'web', state: 'cancelled' }],
    ['a job of another kind', { client: 'web', kind: 'video' }],
  ])('counts nothing for %s', async (_name, over) => {
    m.recordFeatureOutcome.mockResolvedValue(false);
    expect(await settle(over)).toEqual([]);
  });
});

describe('createTurnFeatureReporter', () => {
  it('sends under the turn client, and flush waits for the send', async () => {
    let finish: () => void = () => {};
    m.recordFeatureUsed.mockReturnValue(new Promise<void>(resolve => (finish = resolve)));
    const { onFeatureUsed, flush } = createTurnFeatureReporter({ userId: 'u1', client: 'cli' }, logger);
    void onFeatureUsed('skill_used');
    let flushed = false;
    const done = flush().then(() => (flushed = true));
    await new Promise(resolve => setImmediate(resolve));
    expect(flushed).toBe(false);
    finish();
    await done;
    expect(sent()).toEqual([{ feature: 'skill_used', userId: 'u1', client: 'cli' }]);
  });

  it('sends no client when it is unknown, and nothing for an impersonated turn', async () => {
    void createTurnFeatureReporter({ userId: 'u1' }, logger).onFeatureUsed('deep_research');
    void createTurnFeatureReporter({ userId: 'u1', client: 'web', impersonated: true }, logger).onFeatureUsed(
      'deep_research'
    );
    expect(sent()).toEqual([{ feature: 'deep_research', userId: 'u1' }]);
  });
});
