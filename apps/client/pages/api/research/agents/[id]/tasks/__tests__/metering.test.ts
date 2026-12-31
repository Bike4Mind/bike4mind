// @vitest-environment node
/**
 * Creating or retrying a research task enqueues platform-key LLM work, so a caller who cannot pay
 * is refused (422) before the task is created or re-queued.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { insufficientCreditsError, ResearchTaskExecutionType } from '@bike4mind/common';

const m = vi.hoisted(() => ({
  assertOwnerCanAfford: vi.fn(),
  create: vi.fn(),
  retry: vi.fn(),
  admit: vi.fn(),
  startedFrom: vi.fn(),
  posts: [] as ((req: unknown, res: unknown) => unknown)[],
}));

vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({ admitRequestCompletion: m.admit }));

vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    get: () => chain,
    delete: () => chain,
    post: (fn: (req: unknown, res: unknown) => unknown) => (m.posts.push(fn), chain),
  };
  return { baseApi: () => chain };
});
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({
  assertOwnerCanAfford: m.assertOwnerCanAfford,
}));
vi.mock('@bike4mind/server-utils/utils/researchTasks', () => ({ researchTaskJobsStartedFrom: m.startedFrom }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findMembershipOrgIds: async () => [] },
}));
vi.mock('@bike4mind/services', () => ({ researchTaskService: { create: m.create, retry: m.retry } }));
vi.mock('@bike4mind/database', () => ({
  researchTaskRepository: {},
  researchAgentRepository: {},
  taskScheduleRepository: {},
  withTransaction: vi.fn(),
}));

await import('../index');
await import('../[taskId]/retry');
const [createHandler, retryHandler] = m.posts;

const AGENT = 'a'.repeat(24);

async function call(
  handler: (req: unknown, res: unknown) => unknown,
  query: Record<string, string>,
  body = {},
  auth: Record<string, unknown> = {}
) {
  const { req, res } = createMocks({ method: 'POST', query, body });
  Object.assign(req, { user: { id: 'u1' }, ...auth });
  await handler(req, res);
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  m.assertOwnerCanAfford.mockResolvedValue(undefined);
  m.create.mockResolvedValue({ id: 't1' });
  m.retry.mockResolvedValue({ id: 't1' });
});

describe('research task create/retry metering', () => {
  it('refuses an over-quota immediate task before creating it', async () => {
    const error = new Error('token quota exceeded');
    m.admit.mockRejectedValueOnce(error);

    await expect(
      call(createHandler, { id: AGENT }, { title: 'T', description: 'd', type: 'deepResearch', prompt: 'p' })
    ).rejects.toBe(error);
    expect(m.admit).toHaveBeenCalledWith(expect.objectContaining({ user: { id: 'u1' } }), { holdSlot: false });
    expect(m.create).not.toHaveBeenCalled();
  });

  it('refuses an over-quota retry before requeueing it', async () => {
    const error = new Error('token quota exceeded');
    m.admit.mockRejectedValueOnce(error);

    await expect(call(retryHandler, { id: AGENT, taskId: 't1' })).rejects.toBe(error);
    expect(m.retry).not.toHaveBeenCalled();
  });

  it.each([ResearchTaskExecutionType.SCHEDULED, ResearchTaskExecutionType.PERIODIC])(
    'does not apply request quotas when defining a %s task',
    async executionType => {
      await call(
        createHandler,
        { id: AGENT },
        { title: 'T', description: 'd', type: 'deepResearch', prompt: 'p', executionType }
      );
      expect(m.create).toHaveBeenCalledOnce();
      expect(m.admit).not.toHaveBeenCalled();
    }
  );
  it('refuses to create a task for a caller who cannot pay', async () => {
    m.assertOwnerCanAfford.mockRejectedValue(insufficientCreditsError('You do not have enough credits.'));

    await expect(
      call(createHandler, { id: AGENT }, { title: 'T', description: 'd', type: 'deepResearch', prompt: 'p' })
    ).rejects.toMatchObject({
      statusCode: 422,
    });
    expect(m.create).not.toHaveBeenCalled();
  });

  it('refuses to retry a task for a caller who cannot pay', async () => {
    m.assertOwnerCanAfford.mockRejectedValue(insufficientCreditsError('You do not have enough credits.'));

    await expect(call(retryHandler, { id: AGENT, taskId: 't1' })).rejects.toMatchObject({ statusCode: 422 });
    expect(m.retry).not.toHaveBeenCalled();
  });

  it('queues a created or retried task with the client it was started from', async () => {
    const jobs = { marker: 'jobs' };
    m.startedFrom.mockReturnValue(jobs);
    const body = { title: 'T', description: 'd', type: 'deepResearch', prompt: 'p' };

    await call(createHandler, { id: AGENT }, body);
    expect(m.startedFrom).toHaveBeenLastCalledWith({ client: 'web' }, undefined);
    expect(m.create.mock.calls[0][2].jobs.researchTasks).toBe(jobs);

    await call(retryHandler, { id: AGENT, taskId: 't1' }, {}, { apiKeyInfo: { keyId: 'k1' } });
    expect(m.startedFrom).toHaveBeenLastCalledWith({ client: 'api' }, undefined);
    expect(m.retry.mock.calls[0][1].jobs.researchTasks).toBe(jobs);
  });

  it('checks and queues the account selected in the web client, and stores it with a scheduled run', async () => {
    const personal = { headers: { 'x-billing-account': 'personal' } };
    const body = { title: 'T', description: 'd', type: 'deepResearch', prompt: 'p' };

    await call(createHandler, { id: AGENT }, body, personal);
    await call(retryHandler, { id: AGENT, taskId: 't1' }, {}, personal);
    expect(m.assertOwnerCanAfford.mock.calls.map(args => args[1])).toEqual([null, null]);
    expect(m.startedFrom.mock.calls.map(args => args[1])).toEqual([null, null]);

    await call(createHandler, { id: AGENT }, { ...body, executionType: ResearchTaskExecutionType.SCHEDULED }, personal);
    expect(m.assertOwnerCanAfford.mock.lastCall?.[1]).toBeNull();
    expect(m.create.mock.lastCall?.[0]).toMatchObject({ payerOrganizationId: null });
  });

  it('retries a task for a funded caller', async () => {
    const res = await call(retryHandler, { id: AGENT, taskId: 't1' });
    expect(res._getJSONData()).toEqual({ id: 't1' });
  });
});
