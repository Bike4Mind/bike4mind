import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  emptyResearchRunTotals,
  researchFeedFingerprint,
  RESEARCH_FEED_MAX_BYTES,
  PLATFORM_LAKES_SYSTEM_USER_ID,
  spendFrozenError,
} from '@bike4mind/common';
import type { ResearchFeedCursor } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  claimForExecution: vi.fn(),
  settleRun: vi.fn(),
  recordProgress: vi.fn(),
  findLakeById: vi.fn(),
  findUserById: vi.fn(),
  findOrgById: vi.fn(),
  findActiveFreeze: vi.fn(),
  resolveWebSearchProviders: vi.fn(),
  resolveSearchRedirect: vi.fn(),
  executeResearchRun: vi.fn(),
  getEffectiveLLMApiKeys: vi.fn(),
  getAvailableModels: vi.fn(),
  judge: vi.fn(),
  evaluateRules: vi.fn(),
  fetchAndParseURL: vi.fn(),
  proposeDataLakeContent: vi.fn(),
  recordResearchRunOutcome: vi.fn(),
  recordOperationalUsage: vi.fn(),
  autoApprove: vi.fn(),
  loadActiveLakeGrants: vi.fn(),
  resolveEffectiveOwnerIds: vi.fn(),
  findIdsWithAdminRights: vi.fn(),
  findMembershipOrgIds: vi.fn(),
  findConfig: vi.fn(),
  recordFeedCursor: vi.fn(),
  ssrfSafeDownload: vi.fn(),
  assertPlatformBudget: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  apiKeyRepository: {},
  dataLakeProposalRepository: {},
  fabFileRepository: {},
  dataLakeAccessGrantRepository: {},
  dataLakeResearchConfigRepository: { findByIdInLake: h.findConfig, recordFeedCursor: h.recordFeedCursor },
  lakeConfigChangeEventRepository: {},
  usageEventRepository: {},
  creditTransactionRepository: {},
  userRepository: { findById: h.findUserById },
  organizationRepository: {
    findById: h.findOrgById,
    findIdsWithAdminRights: h.findIdsWithAdminRights,
    findMembershipOrgIds: h.findMembershipOrgIds,
  },
  spendFreezeRepository: { findActiveForSubject: h.findActiveFreeze },
  dataLakeRepository: { findById: h.findLakeById },
  dataLakeResearchRunRepository: {
    claimForExecution: h.claimForExecution,
    settleRun: h.settleRun,
    recordProgress: h.recordProgress,
  },
}));
// Modules that import these from the subpath have to see the same mocks as the root importers.
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    adminSettingsRepository: root.adminSettingsRepository,
  };
});
vi.mock('@bike4mind/database/models/ai/LakeConfigChangeEventModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    lakeConfigChangeEventRepository: root.lakeConfigChangeEventRepository,
  };
});
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services')>();
  const real = actual.dataLakeResearchService;
  return {
    // Real: the run must refuse with the shared spend_frozen error and subject.
    spendFreezeService: actual.spendFreezeService,
    apiKeyService: { getEffectiveLLMApiKeys: h.getEffectiveLLMApiKeys },
    dataLakeService: {
      proposeDataLakeContent: h.proposeDataLakeContent,
      autoApproveDataLakeProposal: h.autoApprove,
      loadActiveLakeGrants: h.loadActiveLakeGrants,
      resolveEffectiveOwnerIds: h.resolveEffectiveOwnerIds,
      // Real: the author check is the manage rule itself.
      canManageLake: actual.dataLakeService.canManageLake,
      isPlatformLake: actual.dataLakeService.isPlatformLake,
    },
    dataLakeResearchService: {
      executeResearchRun: h.executeResearchRun,
      recordResearchRunOutcome: h.recordResearchRunOutcome,
      RelevanceJudgeService: class {
        judge = h.judge;
      },
      ItemRuleService: class {
        evaluate = h.evaluateRules;
      },
      RELEVANCE_JUDGE_DEFAULT_MODEL: 'default-judge-model',
      assertPlatformResearchBudget: h.assertPlatformBudget,
      isPlatformBudgetExhaustedError: real.isPlatformBudgetExhaustedError,
      // Real: the live source rules are what these tests exercise.
      normalizeResearchLevers: real.normalizeResearchLevers,
      feedFingerprintLevers: real.feedFingerprintLevers,
      matchSource: real.matchSource,
      FeedUnavailableError: real.FeedUnavailableError,
      parseFeed: real.parseFeed,
      trustedEntryForUrl: real.trustedEntryForUrl,
      resolveSearchRedirect: (url: string, opts?: unknown) => h.resolveSearchRedirect(url, opts),
      isRetryableUnresolved: real.isRetryableUnresolved,
      displayHostDropVerdict: real.displayHostDropVerdict,
    },
    recordOperationalUsage: h.recordOperationalUsage,
  };
});
// The real searchWithHedge runs, so the failover test exercises the same hedge chat uses.
vi.mock('@bike4mind/services/llm', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services/llm')>()),
  resolveWebSearchProviders: h.resolveWebSearchProviders,
}));
vi.mock('@bike4mind/llm-adapters', () => ({ getAvailableModels: h.getAvailableModels }));
// fetchAndParseURL comes from fab-pipeline, not utils: the lint rule `no-restricted-imports` routes
// every caller there, and mocking the wrong module leaves the REAL fetcher in place - which fails
// closed to null and reads as a broken extraction contract rather than a broken mock.
vi.mock('@bike4mind/fab-pipeline', () => ({
  fetchAndParseURL: h.fetchAndParseURL,
  ssrfSafeDownload: h.ssrfSafeDownload,
}));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  getSettingsByNames: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/dataLakes/proposalAdmissionDeps', () => ({ admitProposedSource: vi.fn() }));
vi.mock('@bike4mind/server-utils/dataLakes/serializeLakeClaim', () => ({ serializeLakeClaim: vi.fn() }));
vi.mock('@bike4mind/server-utils/billing/keySpendMeter', () => ({ keySpendMeterDb: { meter: 'keys' } }));

import { getSettingsByNames } from '@bike4mind/utils';
import { runLakeResearch } from './runLakeResearch';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  log: vi.fn(),
  error: vi.fn(),
  updateMetadata: vi.fn(),
} as never;

const levers = (overrides: Record<string, unknown> = {}) => ({
  query: 'coastal erosion',
  maxResults: 10,
  maxProposals: 5,
  allowedDomains: [],
  blockedDomains: [],
  minRelevance: 0.6,
  costCeilingMicroUsd: 50_000,
  proposedTags: [],
  ...overrides,
});

const claimedRun = (overrides: Record<string, unknown> = {}) => ({
  id: 'run-1',
  dataLakeId: 'lake-1',
  configId: 'config-1',
  levers: levers(),
  totals: emptyResearchRunTotals(),
  ...overrides,
});

const liveConfig = (overrides: Record<string, unknown> = {}) => ({
  name: 'Weekly filings',
  query: 'coastal erosion',
  autoAdmitTrusted: true,
  trustedDomains: ['example.com'],
  createdByUserId: 'owner-1',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSettingsByNames).mockResolvedValue({});
  h.claimForExecution.mockResolvedValue(claimedRun());
  h.recordProgress.mockResolvedValue(undefined);
  h.findLakeById.mockResolvedValue({ id: 'lake-1', createdByUserId: 'owner-1' });
  h.findUserById.mockResolvedValue({ id: 'owner-1', organizationId: null });
  h.findOrgById.mockResolvedValue(null);
  h.findActiveFreeze.mockResolvedValue(null);
  h.resolveWebSearchProviders.mockResolvedValue([{ name: 'serpapi', search: vi.fn(async () => []) }, null]);
  h.resolveSearchRedirect.mockImplementation(async (url: string) => ({ url, resolved: 'not_redirect' }));
  h.getEffectiveLLMApiKeys.mockResolvedValue({ openai: 'k' });
  h.getAvailableModels.mockResolvedValue([{ id: 'gpt-4.1-mini', backend: 'openai' }]);
  h.executeResearchRun.mockResolvedValue({
    totals: { ...emptyResearchRunTotals(), searchHits: 3, proposed: 1 },
    spentMicroUsd: 800,
    stopReason: 'exhausted',
    judgeStepFailed: false,
  });
  h.recordResearchRunOutcome.mockResolvedValue(undefined);
  h.recordOperationalUsage.mockResolvedValue(undefined);
  h.loadActiveLakeGrants.mockResolvedValue([]);
  h.resolveEffectiveOwnerIds.mockReturnValue(['owner-1']);
  h.findIdsWithAdminRights.mockResolvedValue(['org-7']);
  h.findMembershipOrgIds.mockResolvedValue(['org-1', 'org-7']);
  h.findConfig.mockResolvedValue(liveConfig());
  h.autoApprove.mockResolvedValue({ outcome: 'admitted' });
  h.recordFeedCursor.mockResolvedValue(true);
  h.assertPlatformBudget.mockResolvedValue(undefined);
});

describe('runLakeResearch', () => {
  // The claim is the at-least-once guard. SQS redelivers, and a second pass would not merely write a
  // duplicate - it would spend a second cost ceiling.
  it('does nothing when the run is not claimable', async () => {
    h.claimForExecution.mockResolvedValue(null);

    expect(await runLakeResearch('run-1', logger)).toEqual({ claimed: false });
    expect(h.executeResearchRun).not.toHaveBeenCalled();
    expect(h.settleRun).not.toHaveBeenCalled();
  });

  it.each([
    ['banned', { isBanned: true }],
    ['dispute-pending', { disputePending: true }],
    ['suspended', { moderation: { status: 'suspended' } }],
  ])('fails a run whose lake owner is %s before any search, judgment or charge', async (_label, state) => {
    h.findUserById.mockResolvedValue({ id: 'owner-1', organizationId: null, ...state });

    expect(await runLakeResearch('run-1', logger)).toEqual({ claimed: true });

    expect(h.executeResearchRun).not.toHaveBeenCalled();
    expect(h.recordOperationalUsage).not.toHaveBeenCalled();
    expect(h.settleRun).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'failed', spentMicroUsd: 0, error: expect.stringMatching(/owner account/) })
    );
  });

  it('fails a run whose billed org has spending paused before any search, judgment or charge', async () => {
    h.findUserById.mockResolvedValue({ id: 'owner-1', organizationId: 'org-7' });
    h.findOrgById.mockResolvedValue({ id: 'org-7' });
    h.findActiveFreeze.mockResolvedValue({ scopeType: 'Organization', frozenAt: new Date() });

    expect(await runLakeResearch('run-1', logger)).toEqual({ claimed: true });

    expect(h.findActiveFreeze).toHaveBeenCalledWith({ userId: 'owner-1', organizationId: 'org-7', apiKeyId: null });
    expect(h.executeResearchRun).not.toHaveBeenCalled();
    expect(h.recordOperationalUsage).not.toHaveBeenCalled();
    expect(h.settleRun).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({
        status: 'failed',
        spentMicroUsd: 0,
        error: spendFrozenError({ scopeType: 'Organization', frozenAt: new Date() }).message,
      })
    );
  });

  it('checks the owner personally when their home org does not resolve, as the charge does', async () => {
    h.findUserById.mockResolvedValue({ id: 'owner-1', organizationId: 'org-gone' });
    h.findOrgById.mockResolvedValue(null);

    await runLakeResearch('run-1', logger);

    expect(h.findActiveFreeze).toHaveBeenCalledWith({ userId: 'owner-1', organizationId: null, apiKeyId: null });
    expect(h.executeResearchRun).toHaveBeenCalled();
  });

  it.each([
    ['its owner left the paying organization', [], { id: 'org-7' }],
    ['the paying organization is gone', ['org-7'], null],
  ])('fails with nothing spent, never on personal credits, when %s', async (_label, memberOrgIds, organization) => {
    h.claimForExecution.mockResolvedValue(claimedRun({ payerOrganizationId: 'org-7' }));
    h.findUserById.mockResolvedValue({ id: 'owner-1', organizationId: 'org-1' });
    h.findMembershipOrgIds.mockResolvedValue(memberOrgIds);
    h.findOrgById.mockResolvedValue(organization);

    expect(await runLakeResearch('run-1', logger)).toEqual({ claimed: true });

    expect(h.executeResearchRun).not.toHaveBeenCalled();
    expect(h.recordOperationalUsage).not.toHaveBeenCalled();
    expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ status: 'failed', spentMicroUsd: 0 }));
  });

  it('bills personal credits stored on the run over the saved payer', async () => {
    h.claimForExecution.mockResolvedValue(claimedRun({ payerOrganizationId: null }));
    h.findUserById.mockResolvedValue({ id: 'owner-1', organizationId: 'org-7' });
    await runLakeResearch('run-1', logger);
    expect(h.findActiveFreeze).toHaveBeenCalledWith({ userId: 'owner-1', organizationId: null, apiKeyId: null });
  });

  it('settles and rethrows when the billed org read fails, without searching', async () => {
    h.findUserById.mockResolvedValue({ id: 'owner-1', organizationId: 'org-7' });
    h.findOrgById.mockRejectedValue(new Error('org read down'));

    await expect(runLakeResearch('run-1', logger)).rejects.toThrow('org read down');

    expect(h.findActiveFreeze).not.toHaveBeenCalled();
    expect(h.executeResearchRun).not.toHaveBeenCalled();
    expect(h.settleRun).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'failed', error: 'org read down' })
    );
  });

  it('settles and rethrows when the spend freeze read fails, without searching', async () => {
    h.findActiveFreeze.mockRejectedValue(new Error('db down'));

    await expect(runLakeResearch('run-1', logger)).rejects.toThrow('db down');

    expect(h.executeResearchRun).not.toHaveBeenCalled();
    expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ status: 'failed', error: 'db down' }));
  });

  it('settles a finished run with its stop reason, spend and totals', async () => {
    await runLakeResearch('run-1', logger);

    expect(h.settleRun).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'completed', stopReason: 'exhausted', spentMicroUsd: 800, error: undefined })
    );
  });

  // "Default" leaves `levers.model` unset, so without this a run cannot be traced to the model that
  // judged it, and changing the default would silently rewrite its history.
  it('records the resolved default judge model on the run', async () => {
    await runLakeResearch('run-1', logger);

    expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ judgeModel: 'default-judge-model' }));
  });

  // The settle is too late for a run still in flight: its card names the judge from the progress
  // write, so that write has to carry the resolved model.
  describe('the mid-run progress write', () => {
    const progressOnce = () =>
      h.executeResearchRun.mockImplementation(
        async (_l: unknown, _r: string, ports: { onProgress: (s: number, t: unknown) => Promise<void> }) => {
          await ports.onProgress(10, { ...emptyResearchRunTotals(), searchHits: 2 });
          return { totals: emptyResearchRunTotals(), spentMicroUsd: 10, stopReason: 'exhausted' };
        }
      );

    it('stamps the resolved default judge model', async () => {
      progressOnce();

      await runLakeResearch('run-1', logger);

      expect(h.recordProgress).toHaveBeenCalledWith(
        'run-1',
        10,
        expect.objectContaining({ searchHits: 2 }),
        'default-judge-model'
      );
    });

    it('stamps the configured judge model when the deployment offers it', async () => {
      h.claimForExecution.mockResolvedValue(claimedRun({ levers: levers({ model: 'gpt-4.1-mini' }) }));
      progressOnce();

      await runLakeResearch('run-1', logger);

      expect(h.recordProgress).toHaveBeenCalledWith('run-1', 10, expect.anything(), 'gpt-4.1-mini');
    });
  });

  it('records the judge model on a run that dies mid-flight too', async () => {
    h.executeResearchRun.mockRejectedValue(new Error('boom'));

    await expect(runLakeResearch('run-1', logger)).rejects.toThrow(/boom/);

    expect(h.settleRun).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'failed', judgeModel: 'default-judge-model' })
    );
  });

  describe('a failing judge', () => {
    it('settles as failed, naming the model and its error, when every judgment failed', async () => {
      h.executeResearchRun.mockResolvedValue({
        totals: { ...emptyResearchRunTotals(), searchHits: 10, judgeFailed: 10 },
        spentMicroUsd: 0,
        stopReason: 'exhausted',
        judgeStepFailed: true,
        judgeError: 'model access denied',
      });

      await runLakeResearch('run-1', logger);

      expect(h.settleRun).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          status: 'failed',
          totals: expect.objectContaining({ judgeFailed: 10, belowRelevance: 0 }),
          error:
            'The relevance judge (default-judge-model) failed on every candidate it tried (10), so nothing was proposed: model access denied',
        })
      );
    });

    it('settles a run the judge breaker stopped as failed, persisting the not-judged count', async () => {
      h.executeResearchRun.mockResolvedValue({
        totals: { ...emptyResearchRunTotals(), searchHits: 10, judgeFailed: 3, notJudged: 7 },
        spentMicroUsd: 0,
        stopReason: 'judge_unavailable',
        judgeStepFailed: true,
        judgeError: 'model access denied',
      });

      await runLakeResearch('run-1', logger);

      expect(h.settleRun).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          status: 'failed',
          stopReason: 'judge_unavailable',
          totals: expect.objectContaining({ judgeFailed: 3, notJudged: 7 }),
          error:
            'The relevance judge (default-judge-model) failed on every candidate it tried (3), so nothing was proposed: model access denied',
        })
      );
    });

    it('completes a partly-failed run but carries the judge error, so the card shows it as degraded', async () => {
      h.executeResearchRun.mockResolvedValue({
        totals: { ...emptyResearchRunTotals(), searchHits: 3, judgeFailed: 1, proposed: 2 },
        spentMicroUsd: 500,
        stopReason: 'exhausted',
        judgeStepFailed: false,
        judgeError: 'rate limited',
      });

      await runLakeResearch('run-1', logger);

      expect(h.settleRun).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          status: 'completed',
          error: 'The relevance judge (default-judge-model) failed on 1 candidate: rate limited',
        })
      );
    });
  });

  // A run reaching an outcome left no trace in the lake's History tab.
  it('records the completed outcome against the resolved lake and the run query', async () => {
    await runLakeResearch('run-1', logger);

    expect(h.recordResearchRunOutcome).toHaveBeenCalledWith(
      { id: 'lake-1', createdByUserId: 'owner-1' },
      'coastal erosion',
      'completed',
      'run-1',
      expect.anything()
    );
  });

  // Follow-up: a fault in the audit write used to reject `recordRunEffects`'s `Promise.all`
  // AFTER `settle('completed')` had already landed, which re-ran the pair as `'failed'` (a second
  // ledger row plus an overwritten, incorrect run status) instead of just logging the failure.
  it('is best-effort: a failed outcome write does not re-settle an already-completed run', async () => {
    h.recordResearchRunOutcome.mockRejectedValue(new Error('replica set stepped down'));

    await expect(runLakeResearch('run-1', logger)).resolves.toEqual({ claimed: true });

    expect(h.settleRun).toHaveBeenCalledTimes(1);
    expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ status: 'completed' }));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/outcome record failed/));
  });

  // Round-2 finding: round-1's fix for this was never actually exercised either - same commit,
  // same +3 -0 diff, no test that ever made `settleRun` itself reject. The run succeeded and spent
  // money; what threw was the terminal settle write. Re-settling or re-recording `failed` here
  // would either overwrite a real `completed` row or lie about an outcome that never happened.
  it('leaves the run unresolved - no re-settle, no re-record - when the terminal settle write itself rejects', async () => {
    h.settleRun.mockRejectedValueOnce(new Error('replica set stepped down'));

    await expect(runLakeResearch('run-1', logger)).rejects.toThrow(/replica set stepped down/);

    expect(h.settleRun).toHaveBeenCalledTimes(1);
    expect(h.recordResearchRunOutcome).not.toHaveBeenCalled();
    expect(h.recordOperationalUsage).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/run completed but recording its outcome failed/),
      expect.anything()
    );
  });

  describe('judge-cost usage recording (the runs API reported spend the Spend tab never showed)', () => {
    it.each(['complete', 'failure', 'free'] as const)('records every judgment token once after %s', async outcome => {
      h.judge
        .mockResolvedValueOnce({
          outcome: 'judged',
          relevance: 0.9,
          inputTokens: 100,
          outputTokens: 10,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 5,
        })
        .mockResolvedValueOnce({
          outcome: 'failed',
          error: 'invalid JSON',
          inputTokens: 40,
          outputTokens: 4,
          cacheReadInputTokens: 3,
          cacheCreationInputTokens: 2,
        });
      h.executeResearchRun.mockImplementationOnce(
        async (
          _levers: unknown,
          _runId: string,
          ports: {
            judge: (candidate: unknown) => Promise<unknown>;
            onProgress: (cost: number, totals: unknown) => Promise<void>;
          }
        ) => {
          const candidate = { title: 'T', url: 'https://example.com', snippet: 'S' };
          await ports.judge(candidate);
          await ports.judge(candidate);
          const spentMicroUsd = outcome === 'free' ? 0 : 650;
          await ports.onProgress(spentMicroUsd, emptyResearchRunTotals());
          if (outcome === 'failure') throw new Error('run failed');
          return { totals: emptyResearchRunTotals(), spentMicroUsd, stopReason: 'exhausted' };
        }
      );

      const run = runLakeResearch('run-1', logger);
      if (outcome === 'failure') await expect(run).rejects.toThrow('run failed');
      else await run;

      expect(h.recordOperationalUsage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ inputTokens: 140, outputTokens: 14, cachedInputTokens: 23, cacheWriteTokens: 7 }),
        expect.anything()
      );
      h.claimForExecution.mockResolvedValueOnce(null);
      await runLakeResearch('run-1', logger);
      expect(h.recordOperationalUsage).toHaveBeenCalledOnce();
    });

    it('wires the item-rule port only when the config has rules, and adds its usage beside the judge', async () => {
      type RulePorts = { evaluateItemRules?: (rules: unknown[], item: unknown) => Promise<unknown> };
      const rule = { condition: 'is a press release', action: 'block' };
      h.evaluateRules.mockResolvedValue({
        status: 'evaluated',
        answers: ['no_match'],
        costMicroUsd: 300,
        inputTokens: 7,
        outputTokens: 3,
        cacheReadInputTokens: 2,
        cacheCreationInputTokens: 1,
      });
      let wired: RulePorts | undefined;
      h.executeResearchRun.mockImplementationOnce(async (_l: unknown, _r: string, ports: RulePorts) => {
        wired = ports;
        return { totals: emptyResearchRunTotals(), spentMicroUsd: 0, stopReason: 'exhausted' };
      });
      await runLakeResearch('run-1', logger);
      expect(wired?.evaluateItemRules).toBeUndefined();

      h.recordOperationalUsage.mockClear();
      h.claimForExecution.mockResolvedValue(
        claimedRun({ levers: levers({ itemRules: [rule], model: 'gpt-4.1-mini' }) })
      );
      h.executeResearchRun.mockImplementationOnce(async (_l: unknown, _r: string, ports: RulePorts) => {
        await ports.evaluateItemRules!([rule], { title: 'T', url: 'https://example.com', snippet: 'S' });
        return { totals: emptyResearchRunTotals(), spentMicroUsd: 300, stopReason: 'exhausted' };
      });
      await runLakeResearch('run-1', logger);
      expect(h.evaluateRules).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-4.1-mini', rules: [rule], endUserId: 'owner-1' })
      );
      expect(h.recordOperationalUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'gpt-4.1-mini',
          inputTokens: 7,
          outputTokens: 3,
          cachedInputTokens: 2,
          cacheWriteTokens: 1,
        }),
        expect.anything()
      );
    });

    it('records one UsageEvent for the run, attributed to the lake and the resolved judge model', async () => {
      h.claimForExecution.mockResolvedValue(claimedRun({ levers: levers({ model: 'gpt-4.1-mini' }) }));

      await runLakeResearch('run-1', logger);

      expect(h.findUserById).toHaveBeenCalledWith('owner-1');
      expect(h.recordOperationalUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 'run-1',
          dataLakeId: 'lake-1',
          feature: 'operations',
          provider: 'openai',
          model: 'gpt-4.1-mini',
          // The ACTUAL spend, not the run's ceiling.
          costUsd: 800 / 1_000_000,
          forceCreditBilling: true,
        }),
        expect.anything()
      );
      // The deduct path is all-or-nothing on these three: without them wired, recordOperationalUsage
      // silently degrades to recorded-only and the owner's balance never moves.
      expect(h.recordOperationalUsage.mock.calls[0][1]).toMatchObject({
        db: {
          creditTransactions: expect.anything(),
          users: expect.anything(),
          organizations: expect.anything(),
        },
      });
    });

    // The debit alone cannot cover the balance - a run started below its ceiling must not debit at
    // all, which is what makes the startResearchRun pre-flight the thing that bounds cross-run spend.
    it('meters the spend on the key that started the run', async () => {
      h.claimForExecution.mockResolvedValue(claimedRun({ apiKeyId: 'key-1' }));

      await runLakeResearch('run-1', logger);

      expect(h.recordOperationalUsage.mock.calls[0][0].apiKeyId).toBe('key-1');
      expect(h.recordOperationalUsage.mock.calls[0][1].db.keySpend).toEqual({ meter: 'keys' });
    });

    it('meters no key for a run started without one', async () => {
      await runLakeResearch('run-1', logger);

      expect(h.recordOperationalUsage.mock.calls[0][0].apiKeyId).toBeUndefined();
    });

    it('no longer bypasses credit billing', async () => {
      await runLakeResearch('run-1', logger);

      expect(h.recordOperationalUsage.mock.calls[0][0].bypassCreditBilling).toBeUndefined();
    });

    // The fallback default model is not necessarily in the deployment's own catalog (it is a
    // platform-wide constant, not per-deployment) - the provider degrades to 'unknown' rather
    // than the ledger write failing or reporting a wrong backend.
    it('falls back to an unknown provider when the resolved model is not in the catalog', async () => {
      await runLakeResearch('run-1', logger);

      expect(h.recordOperationalUsage).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'default-judge-model', provider: 'unknown' }),
        expect.anything()
      );
    });

    it("rolls the spend up to the owner's organization when they belong to one", async () => {
      h.findUserById.mockResolvedValue({ id: 'owner-1', organizationId: 'org-1' });
      h.findOrgById.mockResolvedValue({ id: 'org-1' });

      await runLakeResearch('run-1', logger);

      expect(h.findOrgById).toHaveBeenCalledWith('org-1');
      expect(h.recordOperationalUsage).toHaveBeenCalledWith(
        expect.objectContaining({ organization: { id: 'org-1' } }),
        expect.anything()
      );
    });

    // Round-2 finding: round-1's fix for this was never actually exercised - the commit claiming
    // to cover it only added a `runId` argument to unrelated expectations. A lake whose creator
    // account was deleted must not vanish research spend silently a second time.
    it('logs and skips the ledger write when the lake creator cannot be resolved', async () => {
      h.findUserById.mockResolvedValue(null);

      await runLakeResearch('run-1', logger);

      expect(h.recordOperationalUsage).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/research spend not recorded: the lake creator could not be resolved/),
        expect.anything()
      );
    });

    // `.catch(() => null)` on the creator lookup means a rejection and a null resolution must
    // behave identically from the caller's side - pinned so that equivalence cannot silently drift.
    it('logs and skips the ledger write when the creator lookup itself rejects', async () => {
      // The pre-execution account gate reads the owner first; it is the settlement read that rejects.
      h.findUserById
        .mockResolvedValueOnce({ id: 'owner-1', organizationId: null })
        .mockRejectedValue(new Error('connection reset'));

      await runLakeResearch('run-1', logger);

      expect(h.recordOperationalUsage).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/research spend not recorded: the lake creator could not be resolved/),
        expect.anything()
      );
    });

    // A run that judged nothing (e.g. the search provider returned zero hits) spent nothing -
    // writing a $0 ledger row would be noise, not signal, on the Spend tab.
    it('skips the ledger write entirely when the run spent nothing', async () => {
      h.executeResearchRun.mockResolvedValue({
        totals: emptyResearchRunTotals(),
        spentMicroUsd: 0,
        stopReason: 'exhausted',
      });

      await runLakeResearch('run-1', logger);

      expect(h.recordOperationalUsage).not.toHaveBeenCalled();
    });

    it('records the spend already reported when the run dies mid-flight, not zero', async () => {
      h.executeResearchRun.mockImplementation(
        async (_levers: unknown, _runId: string, ports: { onProgress: (s: number, t: unknown) => Promise<void> }) => {
          await ports.onProgress(650, emptyResearchRunTotals());
          throw new Error('the provider exploded');
        }
      );

      await expect(runLakeResearch('run-1', logger)).rejects.toThrow(/exploded/);

      expect(h.recordOperationalUsage).toHaveBeenCalledWith(
        expect.objectContaining({ costUsd: 650 / 1_000_000 }),
        expect.anything()
      );
    });

    // Best-effort like every other audit write in this file - a ledger failure must never turn
    // an otherwise-real run outcome into a reported failure.
    it('is best-effort: a failed usage write does not fail the run', async () => {
      h.recordOperationalUsage.mockRejectedValue(new Error('replica set stepped down'));

      await expect(runLakeResearch('run-1', logger)).resolves.toEqual({ claimed: true });
    });
  });

  it('executes the levers snapshotted on the run row', async () => {
    h.claimForExecution.mockResolvedValue(claimedRun({ levers: levers({ maxProposals: 2 }) }));

    await runLakeResearch('run-1', logger);

    expect(h.executeResearchRun).toHaveBeenCalledWith(
      expect.objectContaining({ maxProposals: 2 }),
      'run-1',
      expect.anything(),
      null,
      'config-1'
    );
  });

  describe('web search failover', () => {
    const searchOnce = () => {
      let hits: unknown;
      h.executeResearchRun.mockImplementation(
        async (_l: unknown, _r: string, ports: { search: (q: string, n: number, d?: number) => Promise<unknown> }) => {
          hits = await ports.search('q', 5, 30);
          return { totals: emptyResearchRunTotals(), spentMicroUsd: 0, stopReason: 'exhausted' };
        }
      );
      return () => hits;
    };
    const timedOutLead = () => ({
      name: 'serpapi',
      search: vi.fn(async () => {
        throw new Error('Web search timed out: SerpAPI did not respond within 10s (tried 2 times)');
      }),
    });

    it('takes candidates from the backup when the lead times out', async () => {
      const backup = {
        name: 'searxng',
        search: vi.fn(async () => [{ title: 'Backup', url: 'https://backup.example', snippet: 's' }]),
      };
      h.resolveWebSearchProviders.mockResolvedValue([timedOutLead(), backup]);
      const hits = searchOnce();

      await runLakeResearch('run-1', logger);

      expect(hits()).toEqual([{ title: 'Backup', url: 'https://backup.example', snippet: 's' }]);
      expect(backup.search).toHaveBeenCalledWith('q', 5, expect.objectContaining({ recencyDays: 30 }));
      expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ status: 'completed' }));
    });

    it('pages a larger request through the provider and returns every page once', async () => {
      const lead = {
        name: 'serpapi',
        search: vi.fn(async (_q: string, _n?: number, options?: { pageOffset?: number }) => {
          const offset = options?.pageOffset ?? 0;
          return Array.from({ length: 10 }, (_, i) => ({
            title: 't',
            url: `https://paged.example/${offset + i}`,
            snippet: 's',
          }));
        }),
      };
      h.resolveWebSearchProviders.mockResolvedValue([lead, null]);
      let hits: unknown[] = [];
      h.executeResearchRun.mockImplementation(
        async (_l: unknown, _r: string, ports: { search: (q: string, n: number) => Promise<unknown[]> }) => {
          hits = await ports.search('q', 30);
          return { totals: emptyResearchRunTotals(), spentMicroUsd: 0, stopReason: 'exhausted' };
        }
      );

      await runLakeResearch('run-1', logger);

      expect(lead.search).toHaveBeenCalledTimes(3);
      expect(hits).toHaveLength(30);
    });

    it('maps lead hits to candidates when no backup is configured', async () => {
      const lead = {
        name: 'searxng',
        search: vi.fn(async () => [
          { title: 'Lead', url: 'https://lead.example', snippet: 's', thumbnail: 'https://lead.example/t.png' },
        ]),
      };
      h.resolveWebSearchProviders.mockResolvedValue([lead, null]);
      const hits = searchOnce();

      await runLakeResearch('run-1', logger);

      expect(lead.search).toHaveBeenCalledWith('q', 5, { recencyDays: 30 });
      expect(hits()).toEqual([{ title: 'Lead', url: 'https://lead.example', snippet: 's' }]);
    });

    it('classifies on the resolved url, keeps unresolved hits as-is, drops duplicates and counts resolutions', async () => {
      const goto = 'https://www.google.com/goto?url=tok-1';
      const stuck = 'https://www.google.com/goto?url=tok-2';
      const lead = {
        name: 'serpapi',
        search: vi.fn(async () => [
          { title: 'Wiki', url: goto, snippet: 's' },
          { title: 'Wiki again', url: 'https://en.wikipedia.org/wiki/Qubit', snippet: 's' },
          { title: 'Stuck', url: stuck, snippet: 's' },
        ]),
      };
      h.resolveWebSearchProviders.mockResolvedValue([lead, null]);
      let inFlight = 0;
      let maxInFlight = 0;
      h.resolveSearchRedirect.mockImplementation(async (url: string) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 1));
        inFlight -= 1;
        if (url === goto) return { url: 'https://en.wikipedia.org/wiki/Qubit', resolved: 'followed', via: 'script' };
        if (url === stuck) return { url, resolved: 'unresolved', detail: { reason: 'status', status: 429 } };
        return { url, resolved: 'not_redirect' };
      });
      const hits = searchOnce();

      await runLakeResearch('run-1', logger);

      expect(hits()).toEqual([
        { title: 'Wiki', url: 'https://en.wikipedia.org/wiki/Qubit', snippet: 's' },
        { title: 'Stuck', url: stuck, snippet: 's', unresolvedRedirect: true },
      ]);
      expect((logger as unknown as { log: ReturnType<typeof vi.fn> }).log).toHaveBeenCalledWith(
        '[lakeResearch] search',
        expect.objectContaining({
          hits: 2,
          redirects: { decoded: 0, followed: 1, unresolved: 1 },
          followedVia: { script: 1 },
          unresolvedDetails: [{ reason: 'status', status: 429, position: 3 }],
          hosts: ['en.wikipedia.org', 'www.google.com'],
        })
      );
      expect(h.resolveSearchRedirect).toHaveBeenCalledTimes(3);
      expect(maxInFlight).toBe(1);
    });

    describe('deferred retry of unresolved redirect links', () => {
      const link = (n: number) => `https://www.google.com/goto?url=tok-${n}`;
      const waitingDetail = { reason: 'no_meta_refresh', status: 200, bodyHint: 'verifying' };
      const waiting = (url: string, retryCookies?: string[]) => ({
        url,
        resolved: 'unresolved',
        detail: waitingDetail,
        ...(retryCookies ? { retryCookies } : {}),
      });
      const followed = (to: string) => ({ url: to, resolved: 'followed', via: 'location' });
      const provide = (urls: string[]) =>
        h.resolveWebSearchProviders.mockResolvedValue([
          { name: 'serpapi', search: vi.fn(async () => urls.map((url, i) => ({ title: `T${i}`, url, snippet: 's' }))) },
          null,
        ]);
      const logged = () =>
        (logger as unknown as { log: ReturnType<typeof vi.fn> }).log.mock.calls.find(
          call => call[0] === '[lakeResearch] search'
        )?.[1] as Record<string, unknown>;
      const run = (options: { remainingTimeMs?: () => number } = {}) => {
        const sleep = vi.fn(async (_ms: number) => undefined);
        return { sleep, done: runLakeResearch('run-1', logger, { ...options, sleep }) };
      };

      it('resolves a link on the second retry round and logs the retry summary', async () => {
        provide([link(1)]);
        const hits = searchOnce();
        let calls = 0;
        h.resolveSearchRedirect.mockImplementation(async (url: string) => {
          calls += 1;
          return calls < 3 ? waiting(url) : followed('https://arxiv.org/abs/1');
        });
        const { sleep, done } = run();
        await done;

        expect(hits()).toEqual([{ title: 'T0', url: 'https://arxiv.org/abs/1', snippet: 's' }]);
        expect(logged()).toMatchObject({
          redirects: { decoded: 0, followed: 1, unresolved: 0 },
          followedVia: { location: 1 },
          unresolvedDetails: [],
          retry: {
            eligible: 1,
            rounds: 2,
            waitedMs: 120_000,
            resolvedOnRetry: 1,
            stillUnresolved: 0,
            skippedForTime: false,
          },
        });
        expect(sleep.mock.calls.map(c => c[0])).toEqual([60_000, 60_000]);
      });

      it('retries nothing and sleeps never when nothing is retryable', async () => {
        provide([link(1), link(2), 'https://arxiv.org/abs/9']);
        searchOnce();
        h.resolveSearchRedirect.mockImplementation(async (url: string) => {
          if (url === link(1)) return followed('https://arxiv.org/abs/1');
          if (url === link(2)) return { url, resolved: 'unresolved', detail: { reason: 'status', status: 429 } };
          return { url, resolved: 'not_redirect' };
        });
        const { sleep, done } = run();
        await done;

        expect(sleep).not.toHaveBeenCalled();
        expect(h.resolveSearchRedirect).toHaveBeenCalledTimes(3);
        expect(logged()).not.toHaveProperty('retry');
      });

      it.each(['captcha', 'consent'])('does not retry a %s page', async bodyHint => {
        provide([link(1)]);
        searchOnce();
        h.resolveSearchRedirect.mockImplementation(async (url: string) => ({
          url,
          resolved: 'unresolved',
          detail: { ...waitingDetail, bodyHint },
        }));
        const { sleep, done } = run();
        await done;

        expect(sleep).not.toHaveBeenCalled();
        expect(h.resolveSearchRedirect).toHaveBeenCalledTimes(1);
      });

      it('skips the wait when time is short, flags the hits and leaves them unresolved', async () => {
        provide([link(1)]);
        const hits = searchOnce();
        h.resolveSearchRedirect.mockImplementation(async (url: string) => waiting(url));
        const { sleep, done } = run({ remainingTimeMs: () => 300_000 });
        await done;

        expect(sleep).not.toHaveBeenCalled();
        expect(h.resolveSearchRedirect).toHaveBeenCalledTimes(1);
        expect(hits()).toEqual([{ title: 'T0', url: link(1), snippet: 's', unresolvedRedirect: true }]);
        expect(logged()).toMatchObject({ retry: { eligible: 1, rounds: 0, skippedForTime: true } });
      });

      it('stops a round mid-way at the floor and keeps what it resolved', async () => {
        provide([link(1), link(2)]);
        const hits = searchOnce();
        h.resolveSearchRedirect.mockImplementation(async (url: string, opts?: unknown) =>
          opts && url === link(1) ? followed('https://arxiv.org/abs/1') : waiting(url)
        );
        const remaining = vi.fn<() => number>();
        remaining.mockReturnValueOnce(1_000_000).mockReturnValueOnce(1_000_000).mockReturnValue(100_000);
        const { done } = run({ remainingTimeMs: remaining });
        await done;

        expect(hits()).toEqual([
          { title: 'T0', url: 'https://arxiv.org/abs/1', snippet: 's' },
          { title: 'T1', url: link(2), snippet: 's', unresolvedRedirect: true },
        ]);
        expect(logged()).toMatchObject({
          retry: { rounds: 1, resolvedOnRetry: 1, stillUnresolved: 1, skippedForTime: true },
        });
      });

      it('retries only the first 15 retryable links', async () => {
        const urls = Array.from({ length: 20 }, (_v, i) => link(i));
        provide(urls);
        searchOnce();
        h.resolveSearchRedirect.mockImplementation(async (url: string, opts?: unknown) =>
          opts ? followed(`https://arxiv.org/abs/${url.slice(-2)}`) : waiting(url)
        );
        const { done } = run();
        await done;

        const retried = h.resolveSearchRedirect.mock.calls.filter(call => call[1]);
        expect(retried).toHaveLength(15);
        expect(retried.map(call => call[0])).toEqual(urls.slice(0, 15));
        expect(logged()).toMatchObject({ retry: { eligible: 20, resolvedOnRetry: 15, stillUnresolved: 5 } });
      });

      it('drops a retried link that resolves to a url already present', async () => {
        provide([link(1), 'https://arxiv.org/abs/1']);
        const hits = searchOnce();
        h.resolveSearchRedirect.mockImplementation(async (url: string, opts?: unknown) => {
          if (url === link(1)) return opts ? followed('https://arxiv.org/abs/1') : waiting(url);
          return { url, resolved: 'not_redirect' };
        });
        const { done } = run();
        await done;

        expect(hits()).toEqual([{ title: 'T0', url: 'https://arxiv.org/abs/1', snippet: 's' }]);
      });

      describe('display host from the provider', () => {
        const provideWithHosts = (hosts: Array<string | undefined>) =>
          h.resolveWebSearchProviders.mockResolvedValue([
            {
              name: 'serpapi',
              search: vi.fn(async () =>
                hosts.map((displayHost, i) => ({
                  title: `T${i}`,
                  url: link(i + 1),
                  snippet: 's',
                  ...(displayHost ? { displayHost } : {}),
                }))
              ),
            },
            null,
          ]);

        it('makes no retry wait when every display host would be dropped, and passes the host on', async () => {
          h.claimForExecution.mockResolvedValue(
            claimedRun({ levers: levers({ blockedDomains: ['spam.net'], unlistedSources: 'drop' }) })
          );
          provideWithHosts(['spam.net', 'other.com']);
          const hits = searchOnce();
          h.resolveSearchRedirect.mockImplementation(async (url: string) => waiting(url));
          const { sleep, done } = run();
          await done;

          expect(sleep).not.toHaveBeenCalled();
          expect(h.resolveSearchRedirect).toHaveBeenCalledTimes(2);
          expect(hits()).toEqual([
            { title: 'T0', url: link(1), snippet: 's', unresolvedRedirect: true, displayHost: 'spam.net' },
            { title: 'T1', url: link(2), snippet: 's', unresolvedRedirect: true, displayHost: 'other.com' },
          ]);
        });

        it('still retries a link whose display host is trusted, and does not trust it by that host', async () => {
          h.claimForExecution.mockResolvedValue(
            claimedRun({ levers: levers({ trustedDomains: ['example.com'], unlistedSources: 'drop' }) })
          );
          provideWithHosts(['example.com', undefined]);
          const hits = searchOnce();
          h.resolveSearchRedirect.mockImplementation(async (url: string) => waiting(url));
          const { sleep, done } = run();
          await done;

          expect(sleep.mock.calls.map(c => c[0])).toContain(60_000);
          expect(hits()[0]).toMatchObject({ unresolvedRedirect: true, displayHost: 'example.com' });
          expect(hits()[0].url).toBe(link(1));
          expect(h.resolveSearchRedirect.mock.calls.filter(c => c[0] === link(1)).length).toBeGreaterThan(1);
        });
      });

      it('sleeps the wait before the round and the spacing between links', async () => {
        provide([link(1), link(2), link(3)]);
        searchOnce();
        h.resolveSearchRedirect.mockImplementation(async (url: string, opts?: unknown) =>
          opts ? followed(`https://arxiv.org/abs/${url.slice(-1)}`) : waiting(url)
        );
        const { sleep, done } = run();
        await done;

        expect(sleep.mock.calls.map(c => c[0])).toEqual([60_000, 2_000, 2_000]);
      });

      it('records the position of each unresolved link', async () => {
        provide(['https://arxiv.org/abs/1', link(2), link(3)]);
        searchOnce();
        h.resolveSearchRedirect.mockImplementation(async (url: string) =>
          url.includes('goto') ? waiting(url) : { url, resolved: 'not_redirect' }
        );
        const { done } = run({ remainingTimeMs: () => 0 });
        await done;

        expect(logged()).toMatchObject({
          unresolvedDetails: [
            { ...waitingDetail, position: 2 },
            { ...waitingDetail, position: 3 },
          ],
        });
      });

      it('stops after three retry rounds for a link that never resolves', async () => {
        provide([link(1)]);
        const hits = searchOnce();
        h.resolveSearchRedirect.mockImplementation(async (url: string) => waiting(url));
        const { sleep, done } = run();
        await done;

        expect(h.resolveSearchRedirect.mock.calls.filter(call => call[1])).toHaveLength(3);
        expect(sleep.mock.calls.map(c => c[0])).toEqual([60_000, 60_000, 60_000]);
        expect(hits()).toEqual([{ title: 'T0', url: link(1), snippet: 's', unresolvedRedirect: true }]);
        expect(logged()).toMatchObject({ retry: { eligible: 1, rounds: 3, resolvedOnRetry: 0, stillUnresolved: 1 } });
      });

      it('checks the time floor before each link in a round, not only before the round', async () => {
        provide([link(1), link(2)]);
        searchOnce();
        h.resolveSearchRedirect.mockImplementation(async (url: string) => waiting(url));
        const remaining = vi.fn<() => number>();
        remaining.mockReturnValueOnce(400_000).mockReturnValueOnce(400_000).mockReturnValue(200_000);
        const { done } = run({ remainingTimeMs: remaining });
        await done;

        const retried = h.resolveSearchRedirect.mock.calls.filter(call => call[1]);
        expect(retried.map(call => call[0])).toEqual([link(1)]);
        expect(logged()).toMatchObject({ retry: { rounds: 1, skippedForTime: true } });
      });

      it('carries the cookies returned by one retry into the next round', async () => {
        provide([link(1)]);
        searchOnce();
        h.resolveSearchRedirect.mockImplementation(async (url: string, opts?: { cookies?: string[] }) => {
          if (!opts) return waiting(url, ['a=1']);
          return opts.cookies?.[0] === 'a=1' ? waiting(url, ['b=2']) : followed('https://arxiv.org/abs/1');
        });
        const { done } = run();
        await done;

        const retries = h.resolveSearchRedirect.mock.calls.filter(call => call[1]);
        expect(retries).toEqual([
          [link(1), { cookies: ['a=1'] }],
          [link(1), { cookies: ['b=2'] }],
        ]);
      });

      it('passes each link its own cookies on retry and never logs them', async () => {
        provide([link(1), link(2)]);
        searchOnce();
        h.resolveSearchRedirect.mockImplementation(async (url: string, opts?: { cookies?: string[] }) => {
          if (opts) return followed(`https://arxiv.org/abs/${url.slice(-1)}`);
          return waiting(url, [`SECRETNAME${url.slice(-1)}=secretvalue${url.slice(-1)}`]);
        });
        const { done } = run();
        await done;

        const retries = h.resolveSearchRedirect.mock.calls.filter(call => call[1]);
        expect(retries).toEqual([
          [link(1), { cookies: ['SECRETNAME1=secretvalue1'] }],
          [link(2), { cookies: ['SECRETNAME2=secretvalue2'] }],
        ]);
        const everyLog = JSON.stringify(
          Object.values(logger as unknown as Record<string, ReturnType<typeof vi.fn>>)
            .filter(fn => typeof fn === 'function' && 'mock' in fn)
            .flatMap(fn => fn.mock.calls)
        );
        expect(everyLog).not.toMatch(/SECRETNAME|secretvalue/);
      });
    });

    it('logs the query, serving provider, levers, hit count and hostnames for the run', async () => {
      const backup = {
        name: 'searxng',
        search: vi.fn(async () => [
          { title: 'A', url: 'https://arxiv.org/abs/1', snippet: 's' },
          { title: 'B', url: 'https://www.ieee.org/x', snippet: 's' },
        ]),
      };
      h.resolveWebSearchProviders.mockResolvedValue([timedOutLead(), backup]);
      searchOnce();

      await runLakeResearch('run-1', logger);

      expect((logger as unknown as { log: ReturnType<typeof vi.fn> }).log).toHaveBeenCalledWith(
        '[lakeResearch] search',
        {
          runId: 'run-1',
          provider: 'searxng',
          searchCalls: 1,
          query: 'q',
          maxResults: 5,
          recencyDays: 30,
          hits: 2,
          redirects: { decoded: 0, followed: 0, unresolved: 0 },
          followedVia: {},
          unresolvedDetails: [],
          hosts: ['arxiv.org', 'www.ieee.org'],
        }
      );
    });

    it('logs at most ten hostnames, passes an unparseable url through raw, and names the lead when it serves', async () => {
      const lead = {
        name: 'serpapi',
        search: vi.fn(async () =>
          Array.from({ length: 12 }, (_, i) => ({
            title: `T${i}`,
            url: i === 2 ? 'not a url' : `https://h${i}.example/p`,
            snippet: 's',
          }))
        ),
      };
      h.resolveWebSearchProviders.mockResolvedValue([lead, null]);
      searchOnce();

      await runLakeResearch('run-1', logger);

      const call = (logger as unknown as { log: ReturnType<typeof vi.fn> }).log.mock.calls.find(
        ([msg]) => msg === '[lakeResearch] search'
      );
      expect(call?.[1]).toMatchObject({ provider: 'serpapi', hits: 12 });
      const hosts = (call?.[1] as { hosts: string[] }).hosts;
      expect(hosts).toHaveLength(10);
      expect(hosts[2]).toBe('not a url');
      expect(hosts[0]).toBe('h0.example');
    });

    it('logs the query and rethrows when every provider fails', async () => {
      const failing = (message: string) => ({
        name: 'p',
        search: vi.fn(async () => {
          throw new Error(message);
        }),
      });
      h.resolveWebSearchProviders.mockResolvedValue([failing('lead down'), failing('backup down')]);
      searchOnce();

      await expect(runLakeResearch('run-1', logger)).rejects.toThrow(/Web search failed on both providers/);

      expect((logger as unknown as { error: ReturnType<typeof vi.fn> }).error).toHaveBeenCalledWith(
        '[lakeResearch] search failed',
        expect.objectContaining({
          runId: 'run-1',
          query: 'q',
          maxResults: 5,
          recencyDays: 30,
          error: expect.stringMatching(/Web search failed on both providers/),
        })
      );
    });

    it('fails the run naming both providers when both fail', async () => {
      const backup = {
        name: 'searxng',
        search: vi.fn(async () => {
          throw new Error('SearXNG returned 502');
        }),
      };
      h.resolveWebSearchProviders.mockResolvedValue([timedOutLead(), backup]);
      searchOnce();

      await expect(runLakeResearch('run-1', logger)).rejects.toThrow(/Web search failed on both providers/);
      expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ status: 'failed' }));
    });
  });

  describe('terminal operator faults settle rather than throw', () => {
    // Throwing would burn the SQS deliveries and a DLQ entry on a message that can never succeed.
    it('names what an administrator must do when web search is unconfigured', async () => {
      h.resolveWebSearchProviders.mockResolvedValue([null, null]);

      expect(await runLakeResearch('run-1', logger)).toEqual({ claimed: true });
      expect(h.settleRun).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ status: 'failed', error: expect.stringMatching(/Web search is not configured/) })
      );
      expect(h.executeResearchRun).not.toHaveBeenCalled();
      expect(h.recordResearchRunOutcome).toHaveBeenCalledWith(
        { id: 'lake-1', createdByUserId: 'owner-1' },
        'coastal erosion',
        'failed',
        'run-1',
        expect.anything()
      );
    });

    it('settles when the lake went away between enqueue and execution', async () => {
      h.findLakeById.mockResolvedValue(null);

      expect(await runLakeResearch('run-1', logger)).toEqual({ claimed: true });
      expect(h.settleRun).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ status: 'failed', error: expect.stringMatching(/no longer exists/) })
      );
      // No lake left to audit into.
      expect(h.recordResearchRunOutcome).not.toHaveBeenCalled();
    });

    // A failed READ is not an answer of "deleted". Reporting a database outage as "the lake no
    // longer exists" names a cause that did not happen and hides the outage from the queue alarms.
    it('does not report a read fault as a deleted lake', async () => {
      h.findLakeById.mockRejectedValue(new Error('connection reset'));

      await expect(runLakeResearch('run-1', logger)).rejects.toThrow(/connection reset/);
      expect(h.settleRun).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ status: 'failed', error: 'connection reset' })
      );
      expect(h.settleRun).not.toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ error: expect.stringMatching(/no longer exists/) })
      );
      // No lake was ever resolved on this path, so there is nothing to audit into.
      expect(h.recordResearchRunOutcome).not.toHaveBeenCalled();
    });
  });

  // A run that dies after four judgments really did spend four judgments. Reporting 0 would make the
  // ceiling look untouched on the very run that proves it is needed.
  it('records the spend already reported when the run dies mid-flight', async () => {
    h.executeResearchRun.mockImplementation(
      async (_levers: unknown, _runId: string, ports: { onProgress: (s: number, t: unknown) => Promise<void> }) => {
        await ports.onProgress(650, { ...emptyResearchRunTotals(), proposed: 2 });
        throw new Error('the provider exploded');
      }
    );

    await expect(runLakeResearch('run-1', logger)).rejects.toThrow(/exploded/);

    expect(h.settleRun).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({
        status: 'failed',
        spentMicroUsd: 650,
        totals: expect.objectContaining({ proposed: 2 }),
        error: 'the provider exploded',
      })
    );
    expect(h.recordResearchRunOutcome).toHaveBeenCalledWith(
      { id: 'lake-1', createdByUserId: 'owner-1' },
      'coastal erosion',
      'failed',
      'run-1',
      expect.anything()
    );
  });

  // The claim is a one-way door, so a run left `running` could never be re-claimed by a redelivery
  // and would block every later run behind the one-at-a-time guard.
  it('rethrows after settling, so the fault is still visible to the queue', async () => {
    h.executeResearchRun.mockRejectedValue(new Error('boom'));

    await expect(runLakeResearch('run-1', logger)).rejects.toThrow(/boom/);
    expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ status: 'failed' }));
  });

  describe('the judge model lever', () => {
    const judgeWith = async (configuredModel?: string) => {
      h.claimForExecution.mockResolvedValue(claimedRun({ levers: levers({ model: configuredModel }) }));
      let judgeCall: Record<string, unknown> | undefined;
      h.judge.mockImplementation(async (args: Record<string, unknown>) => {
        judgeCall = args;
        return { relevance: 1, costMicroUsd: 0 };
      });
      h.executeResearchRun.mockImplementation(
        async (_l: unknown, _r: string, ports: { judge: (c: unknown) => Promise<unknown> }) => {
          await ports.judge({ title: 't', url: 'https://example.com', snippet: 's' });
          return { totals: emptyResearchRunTotals(), spentMicroUsd: 0, stopReason: 'exhausted' };
        }
      );
      await runLakeResearch('run-1', logger);
      return judgeCall;
    };

    it('uses the configured model when the deployment still offers it', async () => {
      expect((await judgeWith('gpt-4.1-mini'))?.model).toBe('gpt-4.1-mini');
    });

    // Falling back beats failing the whole run over a model that was retired since the config was
    // saved.
    it('falls back and warns when the configured model is gone', async () => {
      expect((await judgeWith('a-retired-model'))?.model).toBe('default-judge-model');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/falling back/), expect.anything());
    });

    // Discovery disables a model that cannot be dispatched (e.g. a profile-only Bedrock id); a
    // config saved before that still names it, and would otherwise fail every judgment.
    it('falls back when the configured model is disabled', async () => {
      h.getAvailableModels.mockResolvedValue([{ id: 'gpt-4.1-mini' }, { id: 'a-disabled-model', disabled: true }]);
      expect((await judgeWith('a-disabled-model'))?.model).toBe('default-judge-model');
    });

    it('uses the default when the config names no model', async () => {
      expect((await judgeWith(undefined))?.model).toBe('default-judge-model');
    });

    it("uses the admin's default judge when the config names no model", async () => {
      vi.mocked(getSettingsByNames).mockResolvedValue({ ResearchJudgeDefaultModel: 'gpt-4.1-mini' });
      expect((await judgeWith(undefined))?.model).toBe('gpt-4.1-mini');
    });

    it("falls back to the admin's default judge when the configured model is gone", async () => {
      vi.mocked(getSettingsByNames).mockResolvedValue({ ResearchJudgeDefaultModel: 'gpt-4.1-mini' });
      expect((await judgeWith('a-retired-model'))?.model).toBe('gpt-4.1-mini');
    });

    it("keeps the code default when the admin's default judge is not offered here", async () => {
      vi.mocked(getSettingsByNames).mockResolvedValue({ ResearchJudgeDefaultModel: 'claude-haiku-5-5' });
      expect((await judgeWith(undefined))?.model).toBe('default-judge-model');
    });

    // The run spends against the LAKE, and a scheduled v2 run has no human behind it at all.
    it('attributes the spend to the lake owner, not to whoever pressed Run', async () => {
      expect((await judgeWith('gpt-4.1-mini'))?.endUserId).toBe('owner-1');
    });
  });

  describe('the extraction contract', () => {
    const fetchVia = async (parsed: unknown) => {
      h.fetchAndParseURL.mockResolvedValue(parsed);
      let fetched: unknown;
      h.executeResearchRun.mockImplementation(
        async (_l: unknown, _r: string, ports: { fetchSource: (u: string) => Promise<unknown> }) => {
          fetched = await ports.fetchSource('https://example.com/a');
          return { totals: emptyResearchRunTotals(), spentMicroUsd: 0, stopReason: 'exhausted' };
        }
      );
      await runLakeResearch('run-1', logger);
      return fetched;
    };

    // Passing textContent through verbatim is what makes the proposal's hash comparable with the
    // one the ingestion door would compute for the same URL.
    it('passes the extracted text through for a text source', async () => {
      expect(await fetchVia({ title: 'A page', textContent: 'body text', mimeType: 'text/plain' })).toEqual({
        title: 'A page',
        text: 'body text',
      });
    });

    it('passes the post-redirect url through for the title check', async () => {
      expect(
        await fetchVia({
          title: 'A page',
          textContent: 'body',
          mimeType: 'text/plain',
          finalUrl: 'https://example.com/final',
        })
      ).toEqual({ title: 'A page', text: 'body', finalUrl: 'https://example.com/final' });
    });

    // For a PDF, textContent is the raw buffer and the chunker extracts with a PDF parser - hashing
    // what we hold would fingerprint bytes the door will never produce.
    it('sends no text for a PDF, leaving source-keyed dedup to do the work', async () => {
      expect(await fetchVia({ title: 'A report', textContent: 'JVBERi0x...', mimeType: 'application/pdf' })).toEqual({
        title: 'A report',
        text: undefined,
      });
    });

    it('reports a page whose fetch held only site chrome as unreadable, not as a failed fetch', async () => {
      expect(
        await fetchVia({ title: 'A page', textContent: 'Home About', mimeType: 'text/plain', chromeOnly: true })
      ).toEqual({ unreadable: true });
    });

    it('fails soft on a dead link, costing the candidate rather than the run', async () => {
      h.fetchAndParseURL.mockRejectedValue(new Error('404'));
      let fetched: unknown = 'unset';
      h.executeResearchRun.mockImplementation(
        async (_l: unknown, _r: string, ports: { fetchSource: (u: string) => Promise<unknown> }) => {
          fetched = await ports.fetchSource('https://example.com/gone');
          return { totals: emptyResearchRunTotals(), spentMicroUsd: 0, stopReason: 'exhausted' };
        }
      );

      await runLakeResearch('run-1', logger);

      expect(fetched).toBeNull();
      expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ status: 'completed' }));
    });
  });

  it('keeps a failed progress write from ending an otherwise working run', async () => {
    h.recordProgress.mockRejectedValue(new Error('mongo hiccup'));
    h.executeResearchRun.mockImplementation(
      async (_l: unknown, _r: string, ports: { onProgress: (s: number, t: unknown) => Promise<void> }) => {
        await ports.onProgress(10, emptyResearchRunTotals());
        return { totals: emptyResearchRunTotals(), spentMicroUsd: 10, stopReason: 'exhausted' };
      }
    );

    await runLakeResearch('run-1', logger);

    expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ status: 'completed' }));
    // Logged, not dropped: otherwise "the run card never moved" is indistinguishable from "the
    // progress write never fired".
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/progress write failed/), expect.anything());
  });

  describe('auto-admit port', () => {
    type AutoPorts = {
      autoAdmit?: (
        p: { id: string; sourceUrl: string },
        r: { isTrusted: (u: string) => string | null }
      ) => Promise<string>;
    };
    // The run's own snapshot rule, which trusts every host here.
    const rule = { isTrusted: (u: string) => new URL(u).hostname.replace(/^www\./, '') };
    const runWithPort = async (
      levers_: Record<string, unknown> = { autoAdmitTrusted: true },
      sourceUrl = 'https://example.com/a'
    ) => {
      h.claimForExecution.mockResolvedValue(claimedRun({ levers: levers(levers_) }));
      let result: string | undefined;
      let hadPort = false;
      h.executeResearchRun.mockImplementation(async (_l: unknown, _r: string, ports: AutoPorts) => {
        hadPort = !!ports.autoAdmit;
        result = await ports.autoAdmit?.({ id: 'prop-1', sourceUrl }, rule);
        return {
          totals: { ...emptyResearchRunTotals(), proposed: 1, autoAdmitted: result === 'admitted' ? 1 : 0 },
          spentMicroUsd: 0,
          stopReason: 'exhausted',
        };
      });
      await runLakeResearch('run-1', logger);
      return { result, hadPort };
    };

    it('provides no port unless the run snapshot opted in', async () => {
      const { hadPort } = await runWithPort({});
      expect(hadPort).toBe(false);
    });

    it('binds the port to the effective owner after a transfer, with the config id and name', async () => {
      h.resolveEffectiveOwnerIds.mockReturnValue(['new-owner']);
      h.findUserById.mockImplementation(async (id: string) => ({ id, organizationId: null }));

      const { result } = await runWithPort();

      expect(result).toBe('admitted');
      const [proposalId, boundRule] = h.autoApprove.mock.calls[0];
      expect(proposalId).toBe('prop-1');
      expect(boundRule).toMatchObject({
        configId: 'config-1',
        configName: 'Weekly filings',
        owner: { userId: 'new-owner', isAdmin: false, administeredOrgIds: ['org-7'] },
      });
      expect(boundRule.isTrusted('https://example.com/a')).toBe('example.com');
    });

    it('leaves the proposal pending when the owner cannot be resolved', async () => {
      h.findUserById.mockResolvedValueOnce({ id: 'owner-1', organizationId: null }).mockResolvedValue(null);

      const { result } = await runWithPort();

      expect(result).toBe('left_pending');
      expect(h.autoApprove).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/owner did not resolve/),
        expect.objectContaining({ ownerUserId: expect.any(String) })
      );
    });

    it('says the lake has no effective owner when none resolves', async () => {
      h.findUserById.mockResolvedValueOnce({ id: 'owner-1', organizationId: null });
      h.resolveEffectiveOwnerIds.mockReturnValue([]);

      const { result } = await runWithPort();

      expect(result).toBe('left_pending');
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/has no effective owner/),
        expect.objectContaining({ ownerUserId: undefined })
      );
    });

    it('keeps the run succeeded and reports left_pending when the service throws', async () => {
      h.autoApprove.mockRejectedValue(new Error('mongo down'));

      const { result } = await runWithPort();

      expect(result).toBe('left_pending');
      expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ status: 'completed' }));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/auto-admit failed/), expect.anything());
    });

    it('leaves the proposal pending when the manager turned auto-admit off mid-run', async () => {
      h.findConfig.mockResolvedValue(liveConfig({ autoAdmitTrusted: false }));

      const { result } = await runWithPort();

      expect(result).toBe('left_pending');
      expect(h.autoApprove).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringMatching(/stopped by the live config/),
        expect.objectContaining({ reason: 'auto_admit_off' })
      );
    });

    describe('config author', () => {
      const expectStoppedForAuthor = (result: string | undefined) => {
        expect(result).toBe('left_pending');
        expect(h.autoApprove).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledWith(
          expect.stringMatching(/stopped by the live config/),
          expect.objectContaining({ reason: 'author_cannot_manage' })
        );
      };

      it('leaves the proposal pending when the author no longer manages the lake', async () => {
        h.findConfig.mockResolvedValue(liveConfig({ createdByUserId: 'former-curator' }));
        h.findUserById.mockImplementation(async (id: string) => ({ id, organizationId: null }));
        h.findIdsWithAdminRights.mockResolvedValue([]);

        expectStoppedForAuthor((await runWithPort()).result);
      });

      it('judges the last editor rather than the creator', async () => {
        h.findConfig.mockResolvedValue(liveConfig({ lastUpdatedByUserId: 'former-curator' }));
        h.findUserById.mockImplementation(async (id: string) => ({ id, organizationId: null }));
        h.findIdsWithAdminRights.mockResolvedValue([]);

        expectStoppedForAuthor((await runWithPort()).result);
      });

      it('leaves the proposal pending when the author account is gone', async () => {
        h.findConfig.mockResolvedValue(liveConfig({ createdByUserId: 'deleted-user' }));
        h.findUserById.mockImplementation(async (id: string) => (id === 'deleted-user' ? null : { id }));

        expectStoppedForAuthor((await runWithPort()).result);
      });

      it('leaves the proposal pending when the author account is blocked', async () => {
        h.findConfig.mockResolvedValue(liveConfig({ createdByUserId: 'curator-1' }));
        h.findUserById.mockImplementation(async (id: string) =>
          id === 'curator-1' ? { id, organizationId: null, isBanned: true } : { id }
        );
        h.loadActiveLakeGrants.mockResolvedValue([
          { principalType: 'user', principalId: 'curator-1', role: 'curator' },
        ]);

        expectStoppedForAuthor((await runWithPort()).result);
      });

      const runTwoAdmits = async () => {
        h.claimForExecution.mockResolvedValue(claimedRun({ levers: levers({ autoAdmitTrusted: true }) }));
        const results: (string | undefined)[] = [];
        h.executeResearchRun.mockImplementation(async (_l: unknown, _r: string, ports: AutoPorts) => {
          for (const id of ['prop-1', 'prop-2']) {
            results.push(await ports.autoAdmit?.({ id, sourceUrl: 'https://example.com/a' }, rule));
          }
          return { totals: emptyResearchRunTotals(), spentMicroUsd: 0, stopReason: 'exhausted' };
        });
        await runLakeResearch('run-1', logger);
        return results;
      };

      it('reuses the owner lookups when the owner is the author', async () => {
        h.findUserById.mockImplementation(async (id: string) => ({ id, organizationId: null }));
        h.findUserById.mockClear();
        h.findIdsWithAdminRights.mockClear();

        expect(await runTwoAdmits()).toEqual(['admitted', 'admitted']);
        expect(h.findIdsWithAdminRights).toHaveBeenCalledTimes(2);
      });

      it('resolves a non-owner author once per run while still checking live grants per admit', async () => {
        h.findConfig.mockResolvedValue(liveConfig({ createdByUserId: 'curator-1' }));
        h.findUserById.mockImplementation(async (id: string) => ({ id, organizationId: null }));
        h.loadActiveLakeGrants
          .mockResolvedValueOnce([{ principalType: 'user', principalId: 'curator-1', role: 'curator' }])
          .mockResolvedValueOnce([]);
        h.findUserById.mockClear();

        expect(await runTwoAdmits()).toEqual(['admitted', 'left_pending']);
        expect(h.findUserById.mock.calls.filter(([id]) => id === 'curator-1')).toHaveLength(1);
      });

      it('retries a non-owner author lookup that failed earlier in the run', async () => {
        h.findConfig.mockResolvedValue(liveConfig({ createdByUserId: 'curator-1' }));
        h.loadActiveLakeGrants.mockResolvedValue([
          { principalType: 'user', principalId: 'curator-1', role: 'curator' },
        ]);
        let failed = false;
        h.findUserById.mockImplementation(async (id: string) => {
          if (id === 'curator-1' && !failed) {
            failed = true;
            throw new Error('mongo blip');
          }
          return { id, organizationId: null };
        });

        expect(await runTwoAdmits()).toEqual(['left_pending', 'admitted']);
      });

      it('admits while the author still holds a curator grant', async () => {
        h.findConfig.mockResolvedValue(liveConfig({ createdByUserId: 'curator-1' }));
        h.findUserById.mockImplementation(async (id: string) => ({ id, organizationId: null }));
        h.loadActiveLakeGrants.mockResolvedValue([
          { principalType: 'user', principalId: 'curator-1', role: 'curator' },
        ]);

        expect((await runWithPort()).result).toBe('admitted');
      });
    });

    it('leaves the proposal pending when the config was deleted mid-run', async () => {
      h.findConfig.mockResolvedValue(null);

      const { result } = await runWithPort();

      expect(result).toBe('left_pending');
      expect(h.autoApprove).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringMatching(/stopped by the live config/),
        expect.objectContaining({ reason: 'config_missing' })
      );
    });

    describe('live source rules', () => {
      const admitCalls = () => h.autoApprove.mock.calls;
      const finalUrlRule = () => admitCalls()[0][1] as { isTrusted: (u: string) => string | null };

      it('admits when the live config is unchanged', async () => {
        const { result } = await runWithPort();

        expect(result).toBe('admitted');
        expect(finalUrlRule().isTrusted('https://example.com/a')).toBe('example.com');
      });

      it('does not admit when the source site was removed, even if the final url is on a trusted site', async () => {
        h.findConfig.mockResolvedValue(liveConfig({ trustedDomains: ['other.org'] }));

        const { result } = await runWithPort(undefined, 'https://example.com/a');

        expect(result).toBe('left_pending');
        expect(h.autoApprove).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledWith(
          expect.stringMatching(/stopped by the live config/),
          expect.objectContaining({ reason: 'source_not_trusted_live' })
        );
      });

      it('does not admit when the source site was blocked live', async () => {
        h.findConfig.mockResolvedValue(liveConfig({ blockedDomains: ['example.com'] }));

        const { result } = await runWithPort();

        expect(result).toBe('left_pending');
        expect(h.autoApprove).not.toHaveBeenCalled();
      });

      it('does not admit when a longer live review entry now covers the source', async () => {
        h.findConfig.mockResolvedValue(liveConfig({ reviewDomains: ['news.example.com'] }));

        const { result } = await runWithPort(undefined, 'https://news.example.com/a');

        expect(result).toBe('left_pending');
        expect(h.autoApprove).not.toHaveBeenCalled();
      });

      it('rejects a final url whose site was blocked live', async () => {
        h.findConfig.mockResolvedValue(
          liveConfig({ trustedDomains: ['example.com', 'other.org'], blockedDomains: ['other.org'] })
        );

        await runWithPort();

        expect(finalUrlRule().isTrusted('https://other.org/x')).toBeNull();
        expect(finalUrlRule().isTrusted('https://example.com/x')).toBe('example.com');
      });

      it('rejects a final url on a site added to the live list but not trusted by the run', async () => {
        h.findConfig.mockResolvedValue(liveConfig({ trustedDomains: ['example.com', 'other.org'] }));
        h.claimForExecution.mockResolvedValue(claimedRun({ levers: levers({ autoAdmitTrusted: true }) }));
        let added: string | null | undefined;
        h.executeResearchRun.mockImplementation(async (_l: unknown, _r: string, ports: AutoPorts) => {
          await ports.autoAdmit?.(
            { id: 'prop-1', sourceUrl: 'https://example.com/a' },
            {
              isTrusted: u => (u.includes('example.com') ? 'example.com' : null),
            }
          );
          added = (admitCalls()[0][1] as { isTrusted: (u: string) => string | null }).isTrusted('https://other.org/x');
          return { totals: emptyResearchRunTotals(), spentMicroUsd: 0, stopReason: 'exhausted' };
        });

        await runLakeResearch('run-1', logger);

        expect(added).toBeNull();
      });

      it('treats a legacy config without trustedDomains as an empty list', async () => {
        h.findConfig.mockResolvedValue(liveConfig({ trustedDomains: undefined }));

        const { result } = await runWithPort();

        expect(result).toBe('left_pending');
        expect(h.autoApprove).not.toHaveBeenCalled();
      });

      it('matches the live list after normalizing its entries', async () => {
        h.findConfig.mockResolvedValue(liveConfig({ trustedDomains: ['https://www.Example.com/blog'] }));

        const { result } = await runWithPort();

        expect(result).toBe('admitted');
        expect(finalUrlRule().isTrusted('https://example.com/a')).toBe('example.com');
      });
    });

    it('passes autoAdmitted through to the settle', async () => {
      await runWithPort();

      expect(h.settleRun).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ totals: expect.objectContaining({ autoAdmitted: 1 }) })
      );
    });
  });
  describe('a feed run', () => {
    const FEED_URL = 'https://example.com/feed.xml';
    const feedLevers = (overrides: Record<string, unknown> = {}) =>
      levers({
        source: 'feed',
        feedUrl: FEED_URL,
        model: 'gpt-4.1-mini',
        trustedDomains: [],
        reviewDomains: [],
        unlistedSources: 'review',
        ...overrides,
      });
    const cursorFor = (run: Record<string, unknown>): ResearchFeedCursor => ({
      fingerprint: researchFeedFingerprint(run as Parameters<typeof researchFeedFingerprint>[0]),
      newestPublishedAt: new Date('2026-11-01T00:00:00Z'),
      seenKeys: ['example.com/a'],
      retries: [],
    });
    const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><item><title>T</title><link>https://example.com/a</link></item></channel></rss>`;
    const download = (body: string) => ({
      data: Buffer.from(body),
      contentType: 'application/rss+xml',
      finalUrl: FEED_URL,
    });
    const readFeedPort = () => h.executeResearchRun.mock.calls[0][2].readFeed as (url: string) => Promise<unknown[]>;

    beforeEach(() => {
      h.claimForExecution.mockResolvedValue(claimedRun({ levers: feedLevers() }));
      h.findConfig.mockResolvedValue(liveConfig({ ...feedLevers(), feedCursor: null }));
    });

    it('skips the web-search provider check', async () => {
      h.resolveWebSearchProviders.mockResolvedValue([null, null]);

      await runLakeResearch('run-1', logger);

      expect(h.resolveWebSearchProviders).not.toHaveBeenCalled();
      expect(h.executeResearchRun).toHaveBeenCalled();
      expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ status: 'completed' }));
    });

    it('still checks the provider for a search run', async () => {
      h.claimForExecution.mockResolvedValue(claimedRun());

      await runLakeResearch('run-1', logger);

      expect(h.resolveWebSearchProviders).toHaveBeenCalled();
    });

    it('downloads with the size cap and a 10s budget, then parses against the final url', async () => {
      h.ssrfSafeDownload.mockResolvedValue(download(RSS));
      await runLakeResearch('run-1', logger);

      const items = await readFeedPort()(FEED_URL);

      expect(h.ssrfSafeDownload).toHaveBeenCalledWith(FEED_URL, {
        maxBytes: RESEARCH_FEED_MAX_BYTES,
        timeoutMs: 10_000,
      });
      expect(items).toEqual([expect.objectContaining({ url: 'https://example.com/a', title: 'T' })]);
    });

    it('passes the stored cursor to the executor', async () => {
      const cursor = cursorFor(feedLevers());
      h.findConfig.mockResolvedValue(liveConfig({ ...feedLevers(), feedCursor: cursor }));

      await runLakeResearch('run-1', logger);

      expect(h.executeResearchRun).toHaveBeenCalledWith(
        expect.anything(),
        'run-1',
        expect.anything(),
        cursor,
        'config-1'
      );
    });

    describe('an unreadable feed settles failed with a reason and is not rethrown', () => {
      const expectFailedWith = async (reason: RegExp) => {
        const feedError = await readFeedPort()(FEED_URL).then(
          () => null,
          (error: Error) => error
        );
        expect(feedError?.message).toMatch(reason);
        return feedError;
      };

      it.each([
        [
          'an over-cap body',
          new Error(`maxContentLength size of ${RESEARCH_FEED_MAX_BYTES} exceeded`),
          /larger than 10 MB/,
        ],
        ['a download error', new Error('getaddrinfo ENOTFOUND internal.host'), /could not be downloaded/],
      ])('maps %s', async (_label, cause, reason) => {
        h.ssrfSafeDownload.mockRejectedValue(cause);
        await runLakeResearch('run-1', logger);
        const feedError = await expectFailedWith(reason);
        expect(feedError?.message).not.toMatch(/internal\.host/);
      });

      it('maps a body that is not a feed', async () => {
        h.ssrfSafeDownload.mockResolvedValue(download('<html><body>hello</body></html>'));
        await runLakeResearch('run-1', logger);
        await expectFailedWith(/not an RSS or Atom feed/);
      });

      it('maps a parser that throws', async () => {
        const { dataLakeResearchService } = await import('@bike4mind/services');
        vi.spyOn(dataLakeResearchService, 'parseFeed').mockImplementationOnce(() => {
          throw new Error('Unexpected close tag at internal.host');
        });
        h.ssrfSafeDownload.mockResolvedValue(download(RSS));
        await runLakeResearch('run-1', logger);
        const feedError = await expectFailedWith(/not an RSS or Atom feed/);
        expect(feedError?.message).not.toMatch(/internal\.host/);
      });

      it('settles the run failed with the executor reason, spends nothing and writes no cursor', async () => {
        const { FeedUnavailableError } = (await import('@bike4mind/services')).dataLakeResearchService;
        h.executeResearchRun.mockRejectedValue(new FeedUnavailableError('This feed is larger than 10 MB'));

        await expect(runLakeResearch('run-1', logger)).resolves.toEqual({ claimed: true });

        expect(h.settleRun).toHaveBeenCalledTimes(1);
        expect(h.settleRun).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({ status: 'failed', error: 'This feed is larger than 10 MB', spentMicroUsd: 0 })
        );
        expect(h.recordFeedCursor).not.toHaveBeenCalled();
        expect(h.recordResearchRunOutcome).toHaveBeenCalledWith(
          expect.anything(),
          'coastal erosion',
          'failed',
          'run-1',
          expect.anything()
        );
      });

      it('still rethrows any other error', async () => {
        h.executeResearchRun.mockRejectedValue(new Error('boom'));

        await expect(runLakeResearch('run-1', logger)).rejects.toThrow('boom');
      });
    });

    describe('decoding the feed body', () => {
      const latin1Feed = (declaration: string) =>
        Buffer.concat([
          Buffer.from(`${declaration}<rss version="2.0"><channel><item><title>Caf`, 'latin1'),
          Buffer.from([0xe9]),
          Buffer.from('</title><link>https://example.com/a</link></item></channel></rss>', 'latin1'),
        ]);
      const titleOf = async (body: Buffer, contentType: string) => {
        h.ssrfSafeDownload.mockResolvedValue({ data: body, contentType, finalUrl: FEED_URL });
        await runLakeResearch('run-1', logger);
        return ((await readFeedPort()(FEED_URL)) as { title: string }[])[0].title;
      };

      it('uses the charset from the Content-Type header', async () => {
        expect(await titleOf(latin1Feed('<?xml version="1.0"?>'), 'text/xml; charset=windows-1252')).toBe('Caf\u00e9');
      });

      it('uses the encoding from the XML declaration when the header names none', async () => {
        expect(await titleOf(latin1Feed('<?xml version="1.0" encoding="windows-1252"?>'), 'application/rss+xml')).toBe(
          'Caf\u00e9'
        );
      });

      it('falls back to UTF-8 on an unknown label', async () => {
        const body = Buffer.from(
          '<?xml version="1.0" encoding="no-such-charset"?><rss version="2.0"><channel><item><title>Caf\u00e9</title><link>https://example.com/a</link></item></channel></rss>'
        );
        expect(await titleOf(body, 'text/xml; charset=also-unknown')).toBe('Caf\u00e9');
      });
    });

    describe('consecutive runs while the judge is down', () => {
      const pubDate = (day: number) => `Mon, 0${day} Nov 2026 00:00:00 GMT`;
      const RSS5 = `<?xml version="1.0"?><rss version="2.0"><channel>${[1, 2, 3, 4, 5]
        .map(
          n => `<item><title>I${n}</title><link>https://example.com/i${n}</link><pubDate>${pubDate(n)}</pubDate></item>`
        )
        .join('')}</channel></rss>`;

      it('offers fresh items first on the second run and persists the attempts', async () => {
        const real = (await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services'))
          .dataLakeResearchService;
        const run = feedLevers({ maxResults: 2 });
        h.claimForExecution.mockResolvedValue(claimedRun({ levers: run }));
        h.ssrfSafeDownload.mockResolvedValue(download(RSS5));
        h.executeResearchRun.mockImplementation(real.executeResearchRun);
        h.judge.mockResolvedValue({ outcome: 'failed', error: 'down', costMicroUsd: 0 });
        let stored: ResearchFeedCursor | null = { ...cursorFor(run), newestPublishedAt: null, seenKeys: [] };
        h.recordFeedCursor.mockImplementation(async (_id: string, _url: string, cursor: ResearchFeedCursor) => {
          stored = cursor;
          return true;
        });
        h.findConfig.mockImplementation(async () => liveConfig({ ...run, feedCursor: stored }));
        const judgedTitles = () => h.judge.mock.calls.map(([args]) => (args as { title: string }).title);

        await runLakeResearch('run-1', logger);
        expect(judgedTitles()).toEqual(['I1', 'I2']);
        expect(stored!.retries).toEqual([
          { key: 'https://example.com/i1', attempts: 1 },
          { key: 'https://example.com/i2', attempts: 1 },
        ]);
        expect(stored!.seenKeys).toEqual([]);

        h.judge.mockClear();
        await runLakeResearch('run-2', logger);
        expect(judgedTitles()).toEqual(['I3', 'I4']);
        expect(stored!.retries.map(retry => retry.key)).toEqual([
          'https://example.com/i1',
          'https://example.com/i2',
          'https://example.com/i3',
          'https://example.com/i4',
        ]);
        expect(h.settleRun).toHaveBeenLastCalledWith('run-2', expect.objectContaining({ status: 'failed' }));
      });
    });

    describe('writing the cursor back', () => {
      const completedWith = (cursor: ResearchFeedCursor, extra: Record<string, unknown> = {}) =>
        h.executeResearchRun.mockResolvedValue({
          totals: { ...emptyResearchRunTotals(), searchHits: 2, proposed: 1 },
          spentMicroUsd: 800,
          stopReason: 'exhausted',
          judgeStepFailed: false,
          feedCursor: cursor,
          feedBacklog: 4,
          ...extra,
        });

      it('writes it with the config id and feed url after a completed run, and stores the backlog', async () => {
        const cursor = cursorFor(feedLevers());
        completedWith(cursor);

        await runLakeResearch('run-1', logger);

        expect(h.recordFeedCursor).toHaveBeenCalledWith('config-1', FEED_URL, cursor);
        expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ feedBacklog: 4 }));
      });

      it('writes it after the run is settled', async () => {
        completedWith(cursorFor(feedLevers()));

        await runLakeResearch('run-1', logger);

        expect(h.settleRun.mock.invocationCallOrder[0]).toBeLessThan(h.recordFeedCursor.mock.invocationCallOrder[0]);
      });

      it('writes the retries-only cursor when the judge step failed', async () => {
        const retriesOnly = { ...cursorFor(feedLevers()), retries: [{ key: 'example.com/a', attempts: 1 }] };
        completedWith(retriesOnly, { judgeStepFailed: true });

        await runLakeResearch('run-1', logger);

        expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ status: 'failed' }));
        expect(h.recordFeedCursor).toHaveBeenCalledWith('config-1', FEED_URL, retriesOnly);
      });

      it('writes nothing when the judge step failed with no cursor returned', async () => {
        completedWith(cursorFor(feedLevers()), { judgeStepFailed: true, feedCursor: undefined });

        await runLakeResearch('run-1', logger);

        expect(h.recordFeedCursor).not.toHaveBeenCalled();
      });

      it('writes nothing when the judge step failed and the settings changed mid-run', async () => {
        completedWith(cursorFor(feedLevers()), { judgeStepFailed: true });
        h.findConfig.mockResolvedValue(liveConfig({ ...feedLevers(), minRelevance: 0.9, feedCursor: null }));

        await runLakeResearch('run-1', logger);

        expect(h.recordFeedCursor).not.toHaveBeenCalled();
      });

      it('still writes when the stored config holds un-normalized spellings of the same levers', async () => {
        completedWith(cursorFor(feedLevers()));
        h.findConfig.mockResolvedValue(
          liveConfig({
            ...feedLevers(),
            query: '  coastal erosion  ',
            trustedDomains: [],
            blockedDomains: ['B.example.com', 'a.example.com', 'a.example.com'],
            feedCursor: null,
          })
        );
        h.claimForExecution.mockResolvedValue(
          claimedRun({ levers: feedLevers({ blockedDomains: ['a.example.com', 'b.example.com'] }) })
        );
        h.executeResearchRun.mockResolvedValue({
          totals: emptyResearchRunTotals(),
          spentMicroUsd: 0,
          stopReason: 'exhausted',
          judgeStepFailed: false,
          feedCursor: cursorFor(feedLevers({ blockedDomains: ['a.example.com', 'b.example.com'] })),
        });

        await runLakeResearch('run-1', logger);

        expect(h.recordFeedCursor).toHaveBeenCalled();
      });

      it.each([
        ['topic', { query: 'something else' }],
        ['feed address', { feedUrl: 'https://example.com/other.xml' }],
        ['threshold', { minRelevance: 0.9 }],
        ['trusted site list', { trustedDomains: ['example.com'] }],
      ])('does not write it when the %s changed mid-run', async (_label, change) => {
        completedWith(cursorFor(feedLevers()));
        h.findConfig.mockResolvedValue(liveConfig({ ...feedLevers(), ...change, feedCursor: null }));

        await runLakeResearch('run-1', logger);

        expect(h.recordFeedCursor).not.toHaveBeenCalled();
      });

      it('does not write it when the config was deleted mid-run', async () => {
        completedWith(cursorFor(feedLevers()));
        h.findConfig.mockResolvedValue(null);

        await runLakeResearch('run-1', logger);

        expect(h.recordFeedCursor).not.toHaveBeenCalled();
      });

      it('logs a failed write without failing the run', async () => {
        completedWith(cursorFor(feedLevers()));
        h.recordFeedCursor.mockRejectedValue(new Error('write conflict'));

        await expect(runLakeResearch('run-1', logger)).resolves.toEqual({ claimed: true });

        expect(h.settleRun).toHaveBeenCalledTimes(1);
        expect(h.recordResearchRunOutcome).toHaveBeenCalled();
      });

      it('writes nothing for a search run', async () => {
        h.claimForExecution.mockResolvedValue(claimedRun());

        await runLakeResearch('run-1', logger);

        expect(h.recordFeedCursor).not.toHaveBeenCalled();
      });
    });
  });

  describe('a platform lake', () => {
    const PLATFORM_LAKE = { id: 'lake-1', createdByUserId: 'creator-1', ownerKind: 'platform' };

    beforeEach(() => {
      h.findLakeById.mockResolvedValue(PLATFORM_LAKE);
      h.findUserById.mockImplementation(async (id: string) => ({ id, organizationId: null }));
    });

    it('never reads the creator, the billed org or the spend freeze', async () => {
      await runLakeResearch('run-1', logger);

      expect(h.findUserById).not.toHaveBeenCalledWith('creator-1');
      expect(h.findOrgById).not.toHaveBeenCalled();
      expect(h.findActiveFreeze).not.toHaveBeenCalled();
      expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ status: 'completed' }));
    });

    it('resolves provider keys with no user, so only platform keys apply', async () => {
      await runLakeResearch('run-1', logger);

      expect(h.getEffectiveLLMApiKeys).toHaveBeenCalledWith(null, expect.anything(), expect.anything());
    });

    it('sends the principal, not the creator, to the provider as the end user', async () => {
      h.executeResearchRun.mockImplementationOnce(
        async (_l: unknown, _r: string, ports: { judge: (c: unknown) => Promise<unknown> }) => {
          await ports.judge({ title: 'T', url: 'https://example.com', snippet: 'S' });
          return { totals: emptyResearchRunTotals(), spentMicroUsd: 0, stopReason: 'exhausted' };
        }
      );
      h.judge.mockResolvedValue({ outcome: 'judged', relevance: 0.9, inputTokens: 1, outputTokens: 1 });

      await runLakeResearch('run-1', logger);

      expect(h.judge).toHaveBeenCalledWith(expect.objectContaining({ endUserId: PLATFORM_LAKES_SYSTEM_USER_ID }));
    });

    it('records the spend record-only under the principal, debiting nobody', async () => {
      await runLakeResearch('run-1', logger);

      expect(h.recordOperationalUsage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          requestId: 'run-1',
          user: { id: PLATFORM_LAKES_SYSTEM_USER_ID },
          organization: null,
          dataLakeId: 'lake-1',
          source: 'system',
          bypassCreditBilling: true,
        }),
        expect.objectContaining({ db: expect.not.objectContaining({ creditTransactions: expect.anything() }) })
      );
      expect(h.recordOperationalUsage.mock.calls[0][0].forceCreditBilling).toBeUndefined();
      expect(h.findUserById).not.toHaveBeenCalledWith('creator-1');
    });

    it('re-checks the budget for this run excluding its own row, before any search', async () => {
      await runLakeResearch('run-1', logger);

      expect(h.assertPlatformBudget).toHaveBeenCalledWith(PLATFORM_LAKE, 50_000, expect.anything(), 'run-1');
      expect(h.assertPlatformBudget.mock.invocationCallOrder[0]).toBeLessThan(
        h.resolveWebSearchProviders.mock.invocationCallOrder[0]
      );
    });

    it('fails a run the budget no longer covers, spending and recording nothing', async () => {
      const { platformBudgetExhaustedError } = await vi
        .importActual<typeof import('@bike4mind/services')>('@bike4mind/services')
        .then(m => m.dataLakeResearchService);
      h.assertPlatformBudget.mockRejectedValue(platformBudgetExhaustedError('budget used up'));

      const outcome = await runLakeResearch('run-1', logger);

      expect(outcome).toEqual({ claimed: true });
      expect(h.settleRun).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ status: 'failed', spentMicroUsd: 0, error: 'budget used up' })
      );
      expect(h.executeResearchRun).not.toHaveBeenCalled();
      expect(h.recordOperationalUsage).not.toHaveBeenCalled();
    });

    it('settles failed and rethrows when the budget read itself fails', async () => {
      h.assertPlatformBudget.mockRejectedValue(new Error('mongo down'));

      await expect(runLakeResearch('run-1', logger)).rejects.toThrow('mongo down');
      expect(h.settleRun).toHaveBeenCalledWith('run-1', expect.objectContaining({ status: 'failed' }));
    });

    it('auto-admits on the principal, the lake effective owner', async () => {
      h.resolveEffectiveOwnerIds.mockReturnValue([PLATFORM_LAKES_SYSTEM_USER_ID]);
      h.findConfig.mockResolvedValue(liveConfig({ createdByUserId: PLATFORM_LAKES_SYSTEM_USER_ID }));
      h.findUserById.mockImplementation(async (id: string) => ({ id, organizationId: null, isAdmin: true }));
      h.claimForExecution.mockResolvedValue(claimedRun({ levers: levers({ autoAdmitTrusted: true }) }));
      let result: string | undefined;
      h.executeResearchRun.mockImplementation(
        async (_l: unknown, _r: string, ports: { autoAdmit?: (p: unknown, r: unknown) => Promise<string> }) => {
          result = await ports.autoAdmit?.(
            { id: 'prop-1', sourceUrl: 'https://example.com/a' },
            { isTrusted: (u: string) => new URL(u).hostname }
          );
          return { totals: emptyResearchRunTotals(), spentMicroUsd: 0, stopReason: 'exhausted' };
        }
      );

      await runLakeResearch('run-1', logger);

      expect(result).toBe('admitted');
      expect(h.autoApprove.mock.calls[0][1]).toMatchObject({
        owner: { userId: PLATFORM_LAKES_SYSTEM_USER_ID },
      });
    });
  });

  it('still reads the creator and debits through the credit path on an ordinary lake', async () => {
    await runLakeResearch('run-1', logger);

    expect(h.assertPlatformBudget).not.toHaveBeenCalled();
    expect(h.getEffectiveLLMApiKeys).toHaveBeenCalledWith('owner-1', expect.anything(), expect.anything());
    expect(h.findUserById).toHaveBeenCalledWith('owner-1');
  });
});
