import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelBackend, type ModelInfo } from '@bike4mind/common';
import { createMementoFailureObserver, mementoFailureFact } from './mementoFailureObserver';
import { recordMementoFailureUsage } from './mementoFailureUsage';

vi.mock('./mementoFailureUsage', () => ({ recordMementoFailureUsage: vi.fn() }));

const modelInfo = {
  id: 'test-model',
  backend: ModelBackend.Anthropic,
  pricing: { 1000: { input: 0.000001, output: 0.000002 } },
} as unknown as ModelInfo;
const failure = () => ({
  modelInfo,
  completionInfo: { inputTokens: 100, outputTokens: 4 },
  startTime: Date.now() - 10,
  status: 'error' as const,
});

describe('memento failure-only fact projection', () => {
  it('projects only known counts and frozen catalog pricing without financial inputs', () => {
    const fact = mementoFailureFact(failure());
    expect(fact).toMatchObject({
      model: 'test-model',
      provider: ModelBackend.Anthropic,
      costUsd: 0.000108,
      providerInputTokens: 100,
      providerOutputTokens: 4,
      status: 'error',
    });
    expect(fact).not.toHaveProperty('cachedInputTokens');
    expect(fact).not.toHaveProperty('creditsCharged');
    expect(fact).not.toHaveProperty('requestMeta');
  });

  it('keeps unreported timeout output absent while pricing reported input only', () => {
    const fact = mementoFailureFact({ ...failure(), status: 'timeout', completionInfo: { inputTokens: 100 } });
    expect(fact?.costUsd).toBeCloseTo(0.0001);
    expect(fact).not.toHaveProperty('providerOutputTokens');
  });

  it.each([
    {},
    { inputTokens: 0, outputTokens: 0 },
    { inputTokens: NaN },
    { outputTokens: 10 },
    { inputTokens: -1 },
    { inputTokens: 2, cacheCreationInputTokens: 1, cacheWrite1hInputTokens: 2 },
  ])('leaves unknown or invalid usage unresolved: %j', completionInfo => {
    expect(mementoFailureFact({ ...failure(), completionInfo })).toBeUndefined();
  });

  it('does not turn missing rates into zero cost', () => {
    expect(mementoFailureFact({ ...failure(), modelInfo: { ...modelInfo, pricing: {} } })).toBeUndefined();
  });

  it('accepts zero cost only for free-to-run models', () => {
    const zeroRate = { ...modelInfo, pricing: { 0: { input: 0, output: 0 } } } as unknown as ModelInfo;
    expect(
      mementoFailureFact({ ...failure(), modelInfo: { ...zeroRate, freeToRun: true } as ModelInfo })
    ).toMatchObject({
      costUsd: 0,
    });
    expect(mementoFailureFact({ ...failure(), modelInfo: zeroRate })).toBeUndefined();
  });

  it('does not apply catalog rates to native observations without their bound native contract', () => {
    expect(
      mementoFailureFact({
        ...failure(),
        completionInfo: {
          inputTokens: 100,
          openAiUsageObservations: {
            version: 1,
            coverage: 'app_visible_attempts',
            attempts: [],
            truncated: false,
            invalidCapture: false,
          },
        },
      })
    ).toBeUndefined();
  });

  it('prices per-turn tiers rather than a cumulative snapshot tier', () => {
    const fact = mementoFailureFact({
      ...failure(),
      completionInfo: {
        inputTokens: 1100,
        outputTokens: 2,
        turnUsage: [
          { inputTokens: 600, outputTokens: 1 },
          { inputTokens: 500, outputTokens: 1 },
        ],
      },
      modelInfo: { ...modelInfo, pricing: { 1000: { input: 1, output: 2 }, 2000: { input: 3, output: 4 } } },
    });
    expect(fact?.costUsd).toBe(1104);
  });
});

describe('memento failure observer isolation', () => {
  const logger = { warn: vi.fn() };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(recordMementoFailureUsage).mockResolvedValue({ status: 'recorded' });
  });

  it('awaits the dedicated zero-credit recorder with the actual remaining-time function', async () => {
    const remainingTimeInMillis = vi.fn(() => 3000);
    await createMementoFailureObserver({ userId: 'user', logger, remainingTimeInMillis })(failure());
    expect(recordMementoFailureUsage).toHaveBeenCalledTimes(1);
    expect(recordMementoFailureUsage).toHaveBeenCalledWith({
      userId: 'user',
      remainingTimeInMillis,
      usage: expect.objectContaining({ providerInputTokens: 100 }),
    });
  });

  it('skips missing budget and unknown facts without invoking the recorder', async () => {
    await createMementoFailureObserver({ userId: 'user', logger })(failure());
    await createMementoFailureObserver({ userId: 'user', logger, remainingTimeInMillis: () => 3000 })({
      ...failure(),
      completionInfo: {},
    });
    expect(recordMementoFailureUsage).not.toHaveBeenCalled();
    expect(logger.warn.mock.calls.map(call => call[1])).toEqual([
      { reason: 'missing_budget' },
      { reason: 'unresolved_usage' },
    ]);
  });

  it('isolates recording errors and logs no raw error', async () => {
    vi.mocked(recordMementoFailureUsage).mockRejectedValue(new Error('private error content'));
    await expect(
      createMementoFailureObserver({ userId: 'user', logger, remainingTimeInMillis: () => 3000 })(failure())
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith('Memento failure usage not recorded', {
      reason: 'observer_failed',
    });
  });
});
