import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@bike4mind/observability';

const recordFeatureUsed = vi.hoisted(() => vi.fn());
vi.mock('../analytics/featureUsed', () => ({ recordFeatureUsed }));

import { recordAgentRunUsed } from './recordAgentRunUsed';

const logger = new Logger();

beforeEach(() => {
  recordFeatureUsed.mockReset();
});

describe('recordAgentRunUsed', () => {
  it('counts a top-level run under its stored client', async () => {
    await recordAgentRunUsed({ userId: 'u1', client: 'desktop' }, logger);
    expect(recordFeatureUsed).toHaveBeenCalledExactlyOnceWith(
      { feature: 'agent_execution', userId: 'u1', client: 'desktop' },
      logger
    );
  });

  it('omits an unknown client', async () => {
    await recordAgentRunUsed({ userId: 'u1' }, logger);
    expect(recordFeatureUsed.mock.calls[0][0]).toStrictEqual({ feature: 'agent_execution', userId: 'u1' });
  });

  it.each([
    ['an impersonated run', { impersonated: true }],
    ['a child run', { parentExecutionId: 'parent-1' }],
    ['a background child run', { isBackgroundExecution: true }],
    ['an aborted run', { abortedAt: new Date() }],
  ])('skips %s', async (_name, over) => {
    await recordAgentRunUsed({ userId: 'u1', client: 'web', ...over }, logger);
    expect(recordFeatureUsed).not.toHaveBeenCalled();
  });
});
