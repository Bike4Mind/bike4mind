import { vi } from 'vitest';
import { ModelBackend, type ModelInfo, type IPlatformAttempt } from '@bike4mind/common';
import { PlatformAccounting, createPlatformAttribution } from '../billing/platformAccounting';
export function insightsHarness(provider = ModelBackend.OpenAI, id = 'test-model') {
  const model = {
    id: id as ModelInfo['id'],
    backend: provider,
    type: 'text',
    name: 'Test',
    contextWindow: 100000,
    max_tokens: 2000,
    pricing: { 100000: { input: 1e-6, output: 2e-6, cache_read: 0.1e-6, cache_write: 1.25e-6 } },
    supportsImageVariation: false,
  } satisfies ModelInfo;
  const attempts = new Map<string, IPlatformAttempt>();
  const repository = {
    get: vi.fn(async (key: string) => attempts.get(key) ?? null),
    register: vi.fn(async input => {
      const attempt = { ...input, state: 'registered', createdAt: new Date(), updatedAt: new Date() };
      attempts.set(input.providerCallId, attempt);
      return attempt;
    }),
    claimDispatch: vi.fn(async (key: string, dispatchedAt: Date) => {
      const attempt = attempts.get(key)!;
      if (attempt.state !== 'registered') return false;
      Object.assign(attempt, { state: 'dispatched', dispatchedAt });
      return true;
    }),
    diagnostics: vi.fn(async () => ({
      attempts: [...attempts.values()].filter(a => a.state !== 'recorded'),
      byState: {},
      total: 0,
    })),
    stageUsage: vi.fn(async (key, usage) => {
      Object.assign(attempts.get(key)!, { state: 'usage_known', usage });
      return attempts.get(key)!;
    }),
    markRecorded: vi.fn(async key => {
      attempts.get(key)!.state = 'recorded';
    }),
    markUnresolved: vi.fn(async key => {
      attempts.get(key)!.state = 'unresolved';
    }),
  };
  const usage = { findPlatformCall: vi.fn(async () => null), recordPlatform: vi.fn(async fact => fact) };
  const accounting = new PlatformAccounting(repository as never, usage as never);
  const context = {
    model,
    accounting: {
      accounting,
      attribution: createPlatformAttribution(
        { environment: 'test', operation: 'activity_insights' },
        { logicalJobId: 'job', executionId: 'execution' }
      ),
      deadlineAt: Date.now() + 60_000,
    },
    callKey: 'generate',
    onGenerated: vi.fn(async () => {}),
  };
  return { context, repository, usage, attempts };
}
