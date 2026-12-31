import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ForbiddenError, insufficientCreditsError, ResearchTaskStatus, TooManyRequestsError } from '@bike4mind/common';
import { ACCOUNT_BANNED_MESSAGE } from '@bike4mind/services/userService/accountState';

vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger: (fn: (...args: unknown[]) => unknown) => fn,
}));

const h = vi.hoisted(() => ({
  userFindById: vi.fn(),
  findMembershipOrgIds: vi.fn(async (): Promise<string[]> => []),
  taskFindById: vi.fn(),
  taskUpdate: vi.fn(),
  getOperationsTextModel: vi.fn(),
  process: vi.fn(),
  processDiscoveredLinks: vi.fn(),
  downloadRelevantLinks: vi.fn(),
  meter: vi.fn(),
  createCompletionMeter: vi.fn(),
  jobsBilledTo: vi.fn(() => ({})),
  afford: vi.fn(),
  complete: vi.fn(),
  questFindById: vi.fn(),
  questUpdateIfUnfinished: vi.fn(),
  questSettle: vi.fn(),
  questRepositoryMock: {} as Record<string, unknown>,
  deepResearchIntoQuest: vi.fn(),
  resolveFollowedLakeIds: vi.fn(),
  recordFeatureUsed: vi.fn(),
  userRepository: { findById: vi.fn(), incrementCurrentStorage: vi.fn() },
  fabFileRepository: { commitContentRewrite: vi.fn(), findChargeState: vi.fn() },
}));

Object.assign(h.questRepositoryMock, {
  findById: h.questFindById,
  updateIfUnfinished: h.questUpdateIfUnfinished,
  settleIfUnfinished: h.questSettle,
});

// Every export the module reads at import time, declared because this mock replaces the whole module.
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  dataLakeAccessGrantRepository: {},
  dataLakeRepository: {},
  organizationRepository: { findMembershipOrgIds: h.findMembershipOrgIds },
  researchTaskRepository: { findById: h.taskFindById, update: h.taskUpdate },
  researchDataRepository: {},
  scopedSettingsRepository: {},
  withTransaction: vi.fn(),
  apiKeyRepository: {},
  userRepository: h.userRepository,
  User: { findById: h.userFindById },
  fabFileRepository: h.fabFileRepository,
  taskScheduleRepository: {},
  fileTagRepository: {},
  questRepository: h.questRepositoryMock,
  lakeFollowRepository: {},
}));
vi.mock('@bike4mind/services', async () => ({
  meterCompletionBackend: (await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services'))
    .meterCompletionBackend,
  researchTaskService: {
    process: h.process,
    processDiscoveredLinks: h.processDiscoveredLinks,
    downloadRelevantLinks: h.downloadRelevantLinks,
    deepResearchIntoQuest: h.deepResearchIntoQuest,
    DEEP_RESEARCH_FAILED_REPLY: 'research failed',
  },
  dataLakeService: { resolveFollowedLakeIds: h.resolveFollowedLakeIds },
}));
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({
  createCompletionMeter: (...args: unknown[]) => {
    h.createCompletionMeter(...args);
    return h.meter;
  },
  assertOwnerCanAfford: h.afford,
}));
vi.mock('@bike4mind/services/llm/tools/implementation/webfetch', () => ({ createFirecrawlApp: vi.fn() }));
vi.mock('@bike4mind/services/llm/tools/implementation/webfetch/scrapeWithRetry', () => ({ scrapeWithRetry: vi.fn() }));
vi.mock('@bike4mind/auth/apiKeyService', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/auth/apiKeyService')>()),
  getFirecrawlConfig: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getFilesStorage: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/researchTasks', () => ({ researchTaskJobsBilledTo: h.jobsBilledTo }));
vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordFeatureUsed: h.recordFeatureUsed }));
vi.mock('@bike4mind/server-utils/services/operationsModelService', () => ({
  OperationsModelService: { getOperationsTextModel: h.getOperationsTextModel },
}));

import { dispatch } from './researchEngineQueue';
import { commitContentRewrite } from '../../../../b4m-core/services/src/fabFileService/rewriteStorage';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  log: vi.fn(),
  updateMetadata: vi.fn(),
};

const makeEvent = (action: string, extra: Record<string, unknown> = {}) =>
  ({ Records: [{ body: JSON.stringify({ action, payload: { id: 'rt1', userId: 'u1', ...extra } }) }] }) as never;

describe('researchEngineQueue process - failure reset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getOperationsTextModel.mockResolvedValue({ modelId: 'm', llm: {} });
    h.userFindById.mockRejectedValue(new Error('boom'));
    h.taskFindById.mockResolvedValue({ id: 'rt1', status: ResearchTaskStatus.PROCESSING });
    h.taskUpdate.mockResolvedValue(undefined);
  });

  it('writes exactly { id, status, statusFailedMessage, statusFailedAt } and swallows the error at the outer catch', async () => {
    await expect(dispatch(makeEvent('process'), {} as never, logger as never)).resolves.toBeUndefined();

    expect(h.taskUpdate).toHaveBeenCalledTimes(1);
    expect(h.taskUpdate.mock.calls[0][0]).toStrictEqual({
      id: 'rt1',
      status: ResearchTaskStatus.FAILED,
      statusFailedMessage: 'boom',
      statusFailedAt: expect.any(Date),
    });
    expect(logger.warn).toHaveBeenCalledWith('Error processing research task', { error: expect.any(Error) });
  });

  it('does not write when the task no longer exists', async () => {
    h.taskFindById.mockResolvedValue(null);

    await dispatch(makeEvent('process'), {} as never, logger as never);

    expect(h.taskUpdate).not.toHaveBeenCalled();
  });
});

describe('researchEngineQueue metering', () => {
  const runLlm = async (_a: unknown, _b: unknown, deps: { llm: { complete: (...a: unknown[]) => unknown } }) => {
    await deps.llm.complete('m', [{ role: 'user', content: 'q' }], {}, async () => {});
    return { completedDeepResearch: false };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    h.getOperationsTextModel.mockResolvedValue({ modelId: 'm', llm: { complete: h.complete }, modelInfo: { id: 'm' } });
    h.userFindById.mockResolvedValue({ id: 'u1' });
    h.taskFindById.mockResolvedValue({ id: 'rt1', status: ResearchTaskStatus.PROCESSING });
    h.complete.mockImplementation(async (_m, _msgs, _o, cb) => cb(['ok'], { inputTokens: 10, outputTokens: 5 }));
    h.process.mockImplementation(runLlm);
    h.processDiscoveredLinks.mockImplementation((a: unknown, deps: Parameters<typeof runLlm>[2]) => runLlm(a, a, deps));
  });

  it('settles each research LLM call against the task owner', async () => {
    const settle = vi.fn().mockResolvedValue(1);
    h.meter.mockResolvedValue({ settle, refund: vi.fn() });

    await dispatch(makeEvent('process'), {} as never, logger as never);

    expect(h.complete).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledWith({ inputTokens: 10, outputTokens: 5 });
  });

  it.each([
    ['personal credits', null],
    ['a selected organization', 'org-2'],
  ])('checks, meters and queues follow-up jobs against %s', async (_label, billingOrganizationId) => {
    h.meter.mockResolvedValue({ settle: vi.fn().mockResolvedValue(1), refund: vi.fn() });

    for (const action of ['process', 'processDiscoveredLinks']) {
      h.createCompletionMeter.mockClear();
      h.jobsBilledTo.mockClear();
      h.afford.mockClear();
      await dispatch(makeEvent(action, { billingOrganizationId }), {} as never, logger as never);

      expect(h.afford).toHaveBeenCalledWith(expect.anything(), billingOrganizationId);
      expect(h.createCompletionMeter.mock.calls[0][3]).toMatchObject({ organizationId: billingOrganizationId });
      expect(h.jobsBilledTo).toHaveBeenCalledWith(billingOrganizationId);
    }
  });

  describe('a run the scheduler started', () => {
    const scheduled = (accounts: Record<string, unknown>) =>
      h.taskFindById.mockResolvedValue({ id: 'rt1', executionType: 'scheduled', ...accounts });

    it.each([
      ['the account stored on the task', { payerOrganizationId: 'org-1' }, 'org-1'],
      ['personal credits when the task was stored with them', { payerOrganizationId: null }, null],
      ["the owner's saved payer when the task stores none", {}, 'org-2'],
    ])('bills %s', async (_label, accounts, expected) => {
      h.userFindById.mockResolvedValue({ id: 'u1', organizationId: 'org-2' });
      h.findMembershipOrgIds.mockResolvedValueOnce(['org-1', 'org-2']);
      scheduled(accounts);
      await dispatch(makeEvent('process'), {} as never, logger as never);
      expect(h.afford).toHaveBeenCalledWith(expect.anything(), expected);
      expect(h.jobsBilledTo).toHaveBeenCalledWith(expected);
    });

    it.each([
      ['payer', { payerOrganizationId: 'org-1' }],
      ['working organization', { payerOrganizationId: null, organizationId: 'org-1' }],
    ])('runs nothing once the owner left its %s, and bills nobody', async (_label, accounts) => {
      h.findMembershipOrgIds.mockResolvedValueOnce([]);
      scheduled(accounts);
      await dispatch(makeEvent('process'), {} as never, logger as never);
      expect(h.afford).not.toHaveBeenCalled();
      expect(h.process).not.toHaveBeenCalled();
      expect(h.taskUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          status: ResearchTaskStatus.FAILED,
          statusFailedMessage: expect.stringContaining('no longer a member'),
        })
      );
    });
  });

  it('fails a task for an owner out of credits before the service scrapes anything', async () => {
    h.afford.mockRejectedValueOnce(insufficientCreditsError('Not enough credits'));

    await dispatch(makeEvent('process'), {} as never, logger as never);

    expect(h.process).not.toHaveBeenCalled();
    expect(h.taskUpdate).toHaveBeenCalledWith(expect.objectContaining({ status: ResearchTaskStatus.FAILED }));
  });

  it('fails a discovered-links run for an owner out of credits without calling the provider or rethrowing', async () => {
    h.meter.mockRejectedValue(insufficientCreditsError('Not enough credits'));

    await expect(dispatch(makeEvent('processDiscoveredLinks'), {} as never, logger as never)).resolves.toBeUndefined();

    expect(h.complete).not.toHaveBeenCalled();
    expect(h.taskUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'rt1',
        status: ResearchTaskStatus.FAILED,
        statusFailedMessage: 'Not enough credits',
      })
    );
  });

  it('fails a discovered-links run on the free-tier daily cap without rethrowing', async () => {
    const message = 'Daily free limit reached';
    h.meter.mockRejectedValue(
      new TooManyRequestsError(message, { errorCode: 'daily_free_limit_reached', retryAfter: 3600 })
    );

    await expect(dispatch(makeEvent('processDiscoveredLinks'), {} as never, logger as never)).resolves.toBeUndefined();

    expect(h.complete).not.toHaveBeenCalled();
    expect(h.taskUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'rt1', status: ResearchTaskStatus.FAILED, statusFailedMessage: message })
    );
  });

  it('fails a discovered-links run for a suspended owner without rethrowing', async () => {
    h.meter.mockRejectedValue(new ForbiddenError(ACCOUNT_BANNED_MESSAGE));

    await expect(dispatch(makeEvent('processDiscoveredLinks'), {} as never, logger as never)).resolves.toBeUndefined();

    expect(h.complete).not.toHaveBeenCalled();
    expect(h.taskUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'rt1',
        status: ResearchTaskStatus.FAILED,
        statusFailedMessage: ACCOUNT_BANNED_MESSAGE,
      })
    );
  });

  it('logs a Firecrawl failure with its status, code and details', async () => {
    h.meter.mockRejectedValue(
      Object.assign(new Error('gone'), { status: 410, code: 'ENDPOINT_REMOVED', details: { hint: 'use v2' } })
    );

    await expect(dispatch(makeEvent('process'), {} as never, logger as never)).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('rt1'),
      expect.objectContaining({ statusCode: 410, errorCode: 'ENDPOINT_REMOVED', errorDetails: { hint: 'use v2' } })
    );
  });

  it('still rethrows an unrelated forbidden error from a discovered-links run', async () => {
    h.meter.mockRejectedValue(new ForbiddenError('Unauthorized. Admin access required.'));

    await expect(dispatch(makeEvent('processDiscoveredLinks'), {} as never, logger as never)).rejects.toThrow(
      'Unauthorized. Admin access required.'
    );
    expect(h.taskUpdate).not.toHaveBeenCalled();
  });
});

describe('researchEngineQueue downloadRelevantLinks - storage adapters', () => {
  beforeEach(() => vi.clearAllMocks());

  // A re-crawl rewrite commits through these adapters; a hand-built `users` once lacked
  // incrementCurrentStorage, so the commit threw after the upload and the counter drifted.
  it('gives the re-crawl commit a users adapter that can move the storage counter', async () => {
    h.fabFileRepository.commitContentRewrite.mockResolvedValue({
      userId: 'u1',
      fileSize: 100,
      storageChargedAt: new Date(),
    });
    h.downloadRelevantLinks.mockImplementation(async (_params, adapters) => {
      await commitContentRewrite({ fabFileId: 'f1', newSize: 250 }, adapters.db);
    });

    await dispatch(makeEvent('downloadRelevantLinks'), {} as never, logger as never);

    expect(h.downloadRelevantLinks).toHaveBeenCalledTimes(1);
    expect(h.userRepository.incrementCurrentStorage).toHaveBeenCalledWith('u1', 150);
  });
});

const researchEvent = (payload: Record<string, unknown>, receiveCount = '1') =>
  ({
    Records: [
      {
        body: JSON.stringify({ action: 'deepResearchIntoQuest', payload }),
        attributes: { ApproximateReceiveCount: receiveCount },
      },
    ],
  }) as never;
const job = { questId: 'q1', sessionId: 's1', userId: 'u1', topic: 'Solar panel recycling' };

describe('deep research feature use', () => {
  const runProcess = (extra?: Record<string, unknown>) =>
    dispatch(makeEvent('process', extra), {} as never, logger as never);

  beforeEach(() => {
    vi.clearAllMocks();
    h.userFindById.mockResolvedValue({ id: 'u1' });
    h.taskFindById.mockResolvedValue({ id: 'rt1', status: ResearchTaskStatus.PROCESSING });
    h.getOperationsTextModel.mockResolvedValue({ modelId: 'ops', llm: { complete: h.complete }, modelInfo: {} });
    h.process.mockReset().mockResolvedValue({ completedDeepResearch: true });
    h.deepResearchIntoQuest.mockReset().mockResolvedValue(true);
  });

  it('counts a completed task a person started, under the client it was started from', async () => {
    await runProcess({ startedBy: { client: 'desktop' } });
    expect(h.recordFeatureUsed).toHaveBeenCalledExactlyOnceWith(
      { feature: 'deep_research', userId: 'u1', client: 'desktop' },
      logger
    );
  });

  it('does not count a scheduled run', async () => {
    await runProcess();
    expect(h.process).toHaveBeenCalledTimes(1);
    expect(h.recordFeatureUsed).not.toHaveBeenCalled();
  });

  it('does not count a run that completed no deep research', async () => {
    h.process.mockResolvedValue({ completedDeepResearch: false });
    await runProcess({ startedBy: { client: 'web' } });
    expect(h.recordFeatureUsed).not.toHaveBeenCalled();
  });

  it('does not count a failed run', async () => {
    h.process.mockRejectedValue(new Error('boom'));
    await runProcess({ startedBy: { client: 'web' } });
    expect(h.recordFeatureUsed).not.toHaveBeenCalled();
  });

  it('counts research reported into a quest only when it finished', async () => {
    await dispatch(researchEvent({ ...job, client: 'web' }), {} as never, logger as never);
    expect(h.recordFeatureUsed).toHaveBeenCalledExactlyOnceWith(
      { feature: 'deep_research', userId: 'u1', client: 'web' },
      logger
    );

    h.recordFeatureUsed.mockClear();
    h.deepResearchIntoQuest.mockResolvedValue(false);
    await dispatch(researchEvent(job), {} as never, logger as never);
    expect(h.recordFeatureUsed).not.toHaveBeenCalled();
  });
});

describe('deepResearchIntoQuest action', () => {
  const refusal = () =>
    Object.assign(new Error('Not enough credits'), { additionalInfo: { errorCode: 'insufficient_credits' } });
  const patch = { status: 'done', type: 'error', reply: 'Not enough credits', replies: ['Not enough credits'] };

  beforeEach(() => {
    vi.clearAllMocks();
    h.userFindById.mockResolvedValue({ id: 'u1' });
    h.getOperationsTextModel.mockResolvedValue({ modelId: 'ops', llm: { complete: h.complete }, modelInfo: {} });
  });

  it('runs research for the quest on the metered operations model', async () => {
    await dispatch(researchEvent(job), {} as never, logger as never);
    expect(h.afford).toHaveBeenCalled();
    expect(h.deepResearchIntoQuest).toHaveBeenCalledTimes(1);
    const [params, adapters] = h.deepResearchIntoQuest.mock.calls[0];
    expect(params).toStrictEqual({ questId: 'q1', topic: 'Solar panel recycling' });
    expect(adapters.quests).toBe(h.questRepositoryMock);
    expect(adapters.toolContext).toMatchObject({
      userId: 'u1',
      sessionId: 's1',
      questId: 'q1',
      authOrigin: 'internal',
    });
    expect(adapters.llm.complete).toEqual(expect.any(Function));
    expect(adapters.llm.complete).not.toBe(h.complete);
  });

  it.each([['org-2'], [null], [undefined]])('checks the job against the payer %s it was queued with', async payer => {
    await dispatch(researchEvent({ ...job, billingOrganizationId: payer }), {} as never, logger as never);
    expect(h.afford).toHaveBeenCalledWith(expect.anything(), payer);
    expect(h.createCompletionMeter.mock.calls[0][3]).toMatchObject({ organizationId: payer });
  });

  it("hands the research tools the owner's follow set, resolved for the job's user", async () => {
    h.resolveFollowedLakeIds.mockResolvedValue(['lake-1']);
    await dispatch(researchEvent(job), {} as never, logger as never);
    expect(h.deepResearchIntoQuest.mock.calls[0][1].toolContext.followedLakeIds).toEqual(['lake-1']);
    expect(h.resolveFollowedLakeIds).toHaveBeenCalledWith(
      expect.objectContaining({ adminSettings: expect.anything(), lakeFollows: expect.anything() }),
      'u1'
    );
  });

  it('gives the service no status push adapter', async () => {
    await dispatch(researchEvent(job), {} as never, logger as never);
    expect(h.deepResearchIntoQuest.mock.calls[0][1]).not.toHaveProperty('push');
  });

  it('settles the refusal when the owner cannot pay, without rethrowing', async () => {
    h.questSettle.mockResolvedValue(true);
    h.afford.mockRejectedValueOnce(refusal());
    await expect(dispatch(researchEvent(job), {} as never, logger as never)).resolves.toBeUndefined();
    expect(h.deepResearchIntoQuest).not.toHaveBeenCalled();
    expect(h.questSettle).toHaveBeenCalledWith('q1', patch);
  });

  it('does not rethrow the refusal when the quest was already settled', async () => {
    h.questSettle.mockResolvedValue(false);
    h.afford.mockRejectedValueOnce(refusal());
    await expect(dispatch(researchEvent(job), {} as never, logger as never)).resolves.toBeUndefined();
    expect(h.questSettle).toHaveBeenCalledWith('q1', patch);
  });

  it('settles the refusal when the owner account is suspended, without rethrowing', async () => {
    h.questSettle.mockResolvedValue(true);
    h.afford.mockRejectedValueOnce(new ForbiddenError(ACCOUNT_BANNED_MESSAGE));
    await expect(dispatch(researchEvent(job), {} as never, logger as never)).resolves.toBeUndefined();
    expect(h.deepResearchIntoQuest).not.toHaveBeenCalled();
    expect(h.questSettle).toHaveBeenCalledWith('q1', {
      status: 'done',
      type: 'error',
      reply: ACCOUNT_BANNED_MESSAGE,
      replies: [ACCOUNT_BANNED_MESSAGE],
    });
  });

  it('rethrows an unrelated forbidden error so the message is redelivered', async () => {
    h.afford.mockRejectedValueOnce(new ForbiddenError('Unauthorized. Admin access required.'));
    await expect(dispatch(researchEvent(job), {} as never, logger as never)).rejects.toThrow('Unauthorized');
    expect(h.questSettle).not.toHaveBeenCalled();
  });

  it('settles a redelivered message as failed without loading the model or researching', async () => {
    h.questSettle.mockResolvedValue(true);
    await expect(dispatch(researchEvent(job, '2'), {} as never, logger as never)).resolves.toBeUndefined();
    expect(h.questSettle).toHaveBeenCalledWith('q1', {
      status: 'done',
      type: 'error',
      reply: 'research failed',
      replies: ['research failed'],
    });
    expect(h.afford).not.toHaveBeenCalled();
    expect(h.getOperationsTextModel).not.toHaveBeenCalled();
    expect(h.deepResearchIntoQuest).not.toHaveBeenCalled();
  });

  it('rethrows a non-refusal billing error so the message is redelivered', async () => {
    h.afford.mockRejectedValueOnce(new Error('db down'));
    await expect(dispatch(researchEvent(job), {} as never, logger as never)).rejects.toThrow('db down');
    expect(h.deepResearchIntoQuest).not.toHaveBeenCalled();
    expect(h.questSettle).not.toHaveBeenCalled();
  });

  it('rejects a topic that is empty or longer than 2000 characters', async () => {
    await expect(dispatch(researchEvent({ ...job, topic: '' }), {} as never, logger as never)).rejects.toThrow();
    await expect(
      dispatch(researchEvent({ ...job, topic: 'x'.repeat(2001) }), {} as never, logger as never)
    ).rejects.toThrow();
    expect(h.deepResearchIntoQuest).not.toHaveBeenCalled();
  });
});
