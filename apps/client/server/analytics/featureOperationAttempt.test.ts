import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markInProcessDispatch } from '@bike4mind/server-utils/auth/dispatchMarker';

const m = vi.hoisted(() => ({ attempt: vi.fn(async (_input: unknown, _logger: unknown) => undefined) }));
vi.mock('@bike4mind/server-utils/analytics/featureOperations', () => ({
  recordFeatureOperationAttempt: m.attempt,
  settleFeatureOperationFromJobs: vi.fn(),
  settleFeatureOperationFromQuest: vi.fn(),
}));

import { recordRequestFeatureAttempt } from './featureOperationAttempt';

type AttemptRequest = Parameters<typeof recordRequestFeatureAttempt>[0];

describe('recordRequestFeatureAttempt', () => {
  beforeEach(() => m.attempt.mockClear());

  it('marks only a request an MCP tool call dispatched as counted by its caller', async () => {
    const request = () =>
      ({ user: { id: 'u1' }, headers: {}, logger: {}, apiKeyInfo: { keyId: 'k1' } }) as unknown as AttemptRequest;
    const input = { feature: 'chat', operationId: 'q1', outcomeSource: 'quest' } as const;
    const dispatched = request();
    markInProcessDispatch(dispatched);

    await recordRequestFeatureAttempt(dispatched, input);
    await recordRequestFeatureAttempt(request(), input);

    expect(m.attempt.mock.calls[0][0]).toMatchObject({ client: 'api', countedByCaller: true });
    expect(m.attempt.mock.calls[1][0]).not.toHaveProperty('countedByCaller');
  });
});
