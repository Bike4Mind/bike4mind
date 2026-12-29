// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ delete: vi.fn() }));

vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    get: () => chain,
    post: () => chain,
    delete: (...a: unknown[]) => (m.delete(...a), chain),
  };
  return { baseApi: () => chain };
});
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({ admitRequestCompletion: vi.fn() }));
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({ assertOwnerCanAfford: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/researchTasks', () => ({ researchTaskJobsStartedFrom: vi.fn() }));
vi.mock('@bike4mind/services', () => ({ researchTaskService: {} }));
vi.mock('@bike4mind/database', () => ({
  researchTaskRepository: {},
  researchAgentRepository: {},
  taskScheduleRepository: {},
  withTransaction: vi.fn(),
}));

await import('../index');

describe('/api/research/agents/[id]/tasks', () => {
  // Tasks are deleted one at a time through /tasks/[taskId]; this path answers DELETE with 405.
  it('registers no DELETE handler', () => {
    expect(m.delete).not.toHaveBeenCalled();
  });
});
