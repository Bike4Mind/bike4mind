import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sst', () => ({ Resource: {} }));
vi.mock('@server/queueHandlers/questProcessor', () => ({ processQuest: vi.fn() }));
vi.mock('@bike4mind/server-utils/analytics/featureOperations', () => ({
  settleFeatureOperationFromQuest: vi.fn(),
}));
const emitProcessingFailed = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../processingFailedMetric', () => ({ emitProcessingFailed }));
vi.mock('@bike4mind/database', () => ({
  questRepository: {
    findById: vi.fn().mockResolvedValue(null),
    settleIfUnfinished: vi.fn().mockResolvedValue(true),
  },
}));

import { ModerationThrottleError, TooManyRequestsError } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { handleQuestProcessingFailure } from './route';

const makeLogger = () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() });

const run = async (err: unknown) => {
  const logger = makeLogger();
  await handleQuestProcessingFailure(err, {
    questId: 'q1',
    logger: logger as unknown as Logger,
    track: () => undefined,
    surface: '/process',
  });
  return logger;
};

describe('handleQuestProcessingFailure: 429 classification', () => {
  beforeEach(() => {
    emitProcessingFailed.mockClear();
  });

  it('logs the moderation throttle 429 at warn and emits no failure', async () => {
    const logger = await run(new ModerationThrottleError('rate-limited'));

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalledWith('Quest processing failed', expect.anything());
    expect(emitProcessingFailed).not.toHaveBeenCalled();
  });

  it('keeps treating a provider 429 as a processing failure', async () => {
    const logger = await run(new TooManyRequestsError('provider rate limit'));

    expect(logger.error).toHaveBeenCalledWith('Quest processing failed', expect.anything());
    expect(emitProcessingFailed).toHaveBeenCalledTimes(1);
  });
});
