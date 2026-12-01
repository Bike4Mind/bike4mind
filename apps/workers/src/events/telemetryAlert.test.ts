/**
 * The alert's requestId is the quest id (ChatCompletionProcess emits `requestId: questId`). Quest has no
 * top-level requestId field, so the handler must hand it on as a quest id, never filter on it itself.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const QUEST_ID = '65f0c0ffee0123456789abcd';

const h = vi.hoisted(() => ({
  cacheTelemetryAnalysisOnQuest: vi.fn(),
  createTelemetryIssue: vi.fn(),
  dedup: vi.fn(),
  incrementCounter: vi.fn(),
  checkAndAlert: vi.fn(),
  findWorkspace: vi.fn(),
  analysis: { findings: [], severity: 'warning' } as Record<string, unknown>,
}));

vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { STAGE: 'test' } }));

vi.mock('@bike4mind/server-utils/utils/telemetryAccounting', () => ({
  createTelemetryAccounting: vi.fn().mockReturnValue({ attribution: { executionId: 'event' } }),
  recoverTelemetryAccounting: vi.fn().mockResolvedValue(undefined),
  isFatalTelemetryAccountingError: (error: unknown) =>
    error instanceof Error && error.name === 'PlatformCompletionAccountingError',
}));

vi.mock('@workers/utils/eventContext', () => ({
  withEventContext: (fn: unknown) => fn,
}));

vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({
  TelemetryEvents: { Alert: { schema: { parse: (properties: unknown) => properties } } },
}));

vi.mock('@bike4mind/server-utils/utils/telemetryAnalysisCache', () => ({
  cacheTelemetryAnalysisOnQuest: h.cacheTelemetryAnalysisOnQuest,
}));

vi.mock('@bike4mind/server-utils/utils/telemetryIssueCreator', () => ({
  getFallbackPriority: () => 'P2',
  fetchExistingTelemetryIssues: async () => [],
  fetchRecentlyClosedIssues: async () => [],
  createTelemetryIssue: h.createTelemetryIssue,
}));

vi.mock('@bike4mind/server-utils/utils/telemetryAnalysis', () => ({
  DEFAULT_SLOS: {},
  computeHistoricalBaselines: async () => null,
  generateRuleBasedAnalysis: () => h.analysis,
  generateLLMAnalysis: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/services/githubService', () => ({
  GitHubService: { forSystem: async () => ({}) },
}));

vi.mock('@bike4mind/database', () => ({
  slackDevWorkspaceRepository: { findByIdWithCredentials: h.findWorkspace },
  telemetryDryRunResultRepository: { createResult: vi.fn() },
  adminSettingsRepository: { getSettingsValue: vi.fn().mockResolvedValue(null) },
  cacheRepository: {
    claimDedup: vi.fn().mockResolvedValue({ claimed: true }),
    casUpdateDedup: vi.fn().mockResolvedValue(true),
    readDedup: vi.fn().mockResolvedValue(null),
    incrementCounterConditional: h.incrementCounter,
    decrementCounter: vi.fn(),
  },
}));

vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({ decryptToken: vi.fn(() => 'test-token') }));
vi.mock('@bike4mind/slack', () => ({ SlackClient: vi.fn() }));
vi.mock('@bike4mind/services', () => ({
  AnomalyAlertService: class {
    checkAndAlert = h.checkAndAlert;
  },
}));

vi.mock('@bike4mind/server-utils/services/telemetryFingerprint', () => ({
  generateTelemetryFingerprint: () => 'fp',
  generateSemanticTelemetryFingerprint: () => 'sfp',
  getSeverityEmoji: () => '',
  formatPrimaryAnomaly: () => '',
}));

vi.mock('@bike4mind/server-utils/services/issueDedup', () => ({
  checkFingerprintDedup: h.dedup,
}));

import { handler } from './telemetryAlert';
import { adminSettingsRepository, cacheRepository } from '@bike4mind/database';
import { generateLLMAnalysis } from '@bike4mind/server-utils/utils/telemetryAnalysis';
import {
  createTelemetryAccounting,
  recoverTelemetryAccounting,
} from '@bike4mind/server-utils/utils/telemetryAccounting';

const logger = {
  updateMetadata: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

const run = (properties: Record<string, unknown>) =>
  (handler as unknown as (event: unknown, logger: unknown) => Promise<void>)(
    { properties, eventId: 'event-id' },
    logger
  );

const autoAlert = (requestId: string) => ({
  requestId,
  telemetry: {
    anomalies: { anomalyScore: 90, severity: 'critical', primaryAnomaly: 'latency' },
    model: { modelId: 'm', provider: 'p' },
  },
  alertConfig: { autoCreateIssues: true, githubOwner: 'o', githubRepo: 'r', alertThreshold: 50 },
});

beforeEach(() => {
  vi.mocked(cacheRepository.casUpdateDedup).mockReset().mockResolvedValue(true);
  vi.mocked(cacheRepository.readDedup).mockReset().mockResolvedValue(null);
  h.dedup.mockReset().mockReturnValue({ isDuplicate: false, isRegression: false });
  h.incrementCounter.mockReset().mockResolvedValue({ success: true, count: 1 });
  h.checkAndAlert.mockReset().mockResolvedValue(true);
  h.findWorkspace.mockReset().mockResolvedValue({ slackBotToken: 'encrypted-test-token' });
  vi.mocked(cacheRepository.decrementCounter).mockReset();
});

describe('telemetryAlert handler quest id wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(recoverTelemetryAccounting).mockResolvedValue(undefined);
    vi.mocked(adminSettingsRepository.getSettingsValue).mockResolvedValue(null);
    vi.mocked(cacheRepository.claimDedup).mockResolvedValue({ claimed: true } as never);
    vi.mocked(generateLLMAnalysis).mockReset();
    h.cacheTelemetryAnalysisOnQuest.mockReset();
    h.createTelemetryIssue.mockReset().mockResolvedValue({ status: 'created', issue: { html_url: 'u' } });
  });

  it('caches the analysis on the quest named by requestId', async () => {
    await run(autoAlert(QUEST_ID));

    expect(h.cacheTelemetryAnalysisOnQuest).toHaveBeenCalledWith(
      QUEST_ID,
      expect.objectContaining({ analysis: h.analysis })
    );
  });

  it('hands requestId to createTelemetryIssue as questId', async () => {
    await run(autoAlert(QUEST_ID));

    expect(h.createTelemetryIssue).toHaveBeenCalledWith(expect.objectContaining({ questId: QUEST_ID }));
  });
});

describe('telemetry alert accounting boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(recoverTelemetryAccounting).mockResolvedValue(undefined);
    vi.mocked(adminSettingsRepository.getSettingsValue).mockResolvedValue({ modelId: 'analysis-model' });
    vi.mocked(cacheRepository.claimDedup).mockResolvedValue({ claimed: true } as never);
    vi.mocked(generateLLMAnalysis)
      .mockReset()
      .mockResolvedValue(h.analysis as never);
    h.createTelemetryIssue.mockReset().mockResolvedValue({ status: 'created', issue: { html_url: 'u' } });
  });
  it('uses delivery identity rather than quest correlation and recovers before dedup', async () => {
    await run(autoAlert(QUEST_ID));
    expect(createTelemetryAccounting).toHaveBeenCalledWith('alert', 'event-id', expect.any(String));
    expect(vi.mocked(recoverTelemetryAccounting).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(cacheRepository.claimDedup).mock.invocationCallOrder[0]
    );
  });
  it('does not hide accounting failure behind an already claimed issue', async () => {
    vi.mocked(cacheRepository.claimDedup).mockResolvedValue({ claimed: false } as never);
    vi.mocked(recoverTelemetryAccounting).mockRejectedValueOnce(new Error('pending accounting'));
    await expect(run(autoAlert(QUEST_ID))).rejects.toThrow('pending accounting');
    expect(cacheRepository.claimDedup).not.toHaveBeenCalled();
  });
  it('propagates settlement failure instead of creating an issue from rule fallback', async () => {
    const error = new Error('settlement failed');
    error.name = 'PlatformCompletionAccountingError';
    vi.mocked(generateLLMAnalysis).mockRejectedValueOnce(error);
    await expect(run(autoAlert(QUEST_ID))).rejects.toBe(error);
    expect(h.createTelemetryIssue).not.toHaveBeenCalled();
  });
  it('retains rule fallback after a settled provider failure', async () => {
    vi.mocked(generateLLMAnalysis).mockRejectedValueOnce(new Error('provider failed after settlement'));
    await run(autoAlert(QUEST_ID));
    expect(h.createTelemetryIssue).toHaveBeenCalledWith(
      expect.objectContaining({ precomputedAnalysis: expect.objectContaining({ source: 'auto-rule-based' }) })
    );
  });
});

describe('telemetry alert reservation compensation and independent notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(recoverTelemetryAccounting).mockResolvedValue(undefined);
    vi.mocked(adminSettingsRepository.getSettingsValue).mockResolvedValue(null);
    vi.mocked(cacheRepository.claimDedup).mockResolvedValue({ claimed: true } as never);
    vi.mocked(generateLLMAnalysis).mockReset();
    h.createTelemetryIssue.mockReset().mockResolvedValue({ status: 'created', issue: { html_url: 'u' } });
  });

  it.each([false, true])(
    'refunds the original hourly reservation if issue creation throws (regression=%s)',
    async regression => {
      const error = new Error('second accounting recovery failed');
      error.name = 'PlatformCompletionAccountingError';
      if (regression)
        h.dedup.mockReturnValue({ isDuplicate: false, isRegression: true, matchedClosedIssue: { number: 7 } });
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-29T01:59:59Z'));
      h.createTelemetryIssue.mockImplementationOnce(async () => {
        vi.setSystemTime(new Date('2026-11-29T02:00:01Z'));
        throw error;
      });
      try {
        await expect(run(autoAlert(QUEST_ID))).rejects.toBe(error);
        expect(cacheRepository.decrementCounter).toHaveBeenCalledExactlyOnceWith('telemetry-rate-limit:2026-11-29T01');
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('keeps successful issue reservations and refunds returned failures', async () => {
    await run(autoAlert(QUEST_ID));
    expect(cacheRepository.decrementCounter).not.toHaveBeenCalled();
    h.createTelemetryIssue.mockResolvedValueOnce({ status: 'error', code: 'GITHUB_API_ERROR', message: 'failed' });
    await run(autoAlert(QUEST_ID));
    expect(cacheRepository.decrementCounter).toHaveBeenCalledOnce();
  });

  it('does not refund a reservation that was never acquired when the counter read failed open', async () => {
    h.incrementCounter.mockRejectedValueOnce(new Error('counter unavailable'));
    h.createTelemetryIssue.mockRejectedValueOnce(new Error('creator failed'));
    await expect(run(autoAlert(QUEST_ID))).rejects.toThrow('creator failed');
    expect(cacheRepository.decrementCounter).not.toHaveBeenCalled();
  });

  it('retains the original creation error when compensation also fails', async () => {
    const error = new Error('creator failed');
    h.createTelemetryIssue.mockRejectedValueOnce(error);
    vi.mocked(cacheRepository.decrementCounter).mockRejectedValueOnce(new Error('refund failed'));
    await expect(run(autoAlert(QUEST_ID))).rejects.toBe(error);
    expect(logger.warn).toHaveBeenCalledWith('Failed to decrement rate limit counter', expect.any(Object));
  });

  it.each([false, true])(
    'allows the independent Slack notification while surfacing recovery failure (auto=%s)',
    async autoCreateIssues => {
      const error = new Error('accounting storage unavailable');
      vi.mocked(recoverTelemetryAccounting).mockRejectedValueOnce(error);
      const base = autoAlert(QUEST_ID);
      const properties = {
        ...base,
        alertConfig: {
          ...base.alertConfig,
          autoCreateIssues,
          slackWorkspaceId: 'workspace',
          slackChannelId: 'channel',
        },
      };
      await expect(run(properties)).rejects.toBe(error);
      expect(h.checkAndAlert).toHaveBeenCalledExactlyOnceWith(properties.telemetry, {
        githubIssueUrl: undefined,
        isRecurring: false,
      });
      expect(generateLLMAnalysis).not.toHaveBeenCalled();
      expect(h.createTelemetryIssue).not.toHaveBeenCalled();
      expect(h.incrementCounter).not.toHaveBeenCalled();
      expect(cacheRepository.claimDedup).not.toHaveBeenCalled();
    }
  );
});

describe('owned telemetry fingerprint retries', () => {
  let stored: Record<string, unknown> | undefined;
  beforeEach(() => {
    vi.clearAllMocks();
    stored = undefined;
    vi.mocked(recoverTelemetryAccounting).mockResolvedValue(undefined);
    vi.mocked(adminSettingsRepository.getSettingsValue).mockResolvedValue({ modelId: 'analysis-model' });
    vi.mocked(generateLLMAnalysis)
      .mockReset()
      .mockResolvedValue(h.analysis as never);
    h.createTelemetryIssue.mockReset().mockResolvedValue({ status: 'created', issue: { html_url: 'u' } });
    vi.mocked(cacheRepository.claimDedup).mockImplementation(async (_key, data) => {
      if (stored) return { claimed: false, existingData: { ...stored } };
      stored = { ...data };
      return { claimed: true };
    });
    vi.mocked(cacheRepository.casUpdateDedup).mockImplementation(async (_key, field, owner, data) => {
      if (stored?.[field] !== owner) return false;
      stored = { ...data };
      return true;
    });
    vi.mocked(cacheRepository.readDedup).mockImplementation(async () => stored ?? null);
  });

  const withSlack = () => {
    const base = autoAlert(QUEST_ID);
    return { ...base, alertConfig: { ...base.alertConfig, slackWorkspaceId: 'workspace', slackChannelId: 'channel' } };
  };

  it('retries the same event after fatal analysis rather than acknowledging the failed fingerprint', async () => {
    const error = new Error('settlement pending');
    error.name = 'PlatformCompletionAccountingError';
    vi.mocked(generateLLMAnalysis).mockRejectedValueOnce(error);
    await expect(run(withSlack())).rejects.toBe(error);
    expect(stored).toMatchObject({ state: 'retryable', executionId: 'event' });
    const previousOwner = stored!.ownerToken;
    await expect(run(withSlack())).resolves.toBeUndefined();
    expect(stored).toMatchObject({ state: 'completed' });
    expect(stored!.ownerToken).not.toBe(previousOwner);
    expect(h.createTelemetryIssue).toHaveBeenCalledOnce();
    expect(h.checkAndAlert).toHaveBeenCalledOnce();
    expect(cacheRepository.claimDedup).toHaveBeenCalledWith(
      'telemetry-issue-claim:fp',
      expect.objectContaining({ ownerToken: expect.any(String), executionId: 'event' }),
      300_000
    );
    await run(withSlack());
    expect(h.createTelemetryIssue).toHaveBeenCalledOnce();
    expect(h.checkAndAlert).toHaveBeenCalledOnce();
  });

  it('does not acknowledge a concurrently running delivery of the same event', async () => {
    let release: (() => void) | undefined;
    vi.mocked(generateLLMAnalysis).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = () => resolve(h.analysis as never);
        })
    );
    const first = run(autoAlert(QUEST_ID));
    await vi.waitFor(() => expect(generateLLMAnalysis).toHaveBeenCalledOnce());
    await expect(run(autoAlert(QUEST_ID))).rejects.toThrow('already running');
    release!();
    await first;
    expect(h.createTelemetryIssue).toHaveBeenCalledOnce();
  });

  it('allows only one retry claimant and never completes a replacement owner', async () => {
    stored = { executionId: 'event', ownerToken: 'previous-owner', state: 'retryable' };
    const results = await Promise.allSettled([run(autoAlert(QUEST_ID)), run(autoAlert(QUEST_ID))]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(h.createTelemetryIssue).toHaveBeenCalledOnce();
    stored = undefined;
    h.createTelemetryIssue.mockImplementationOnce(async () => {
      stored = { executionId: 'other-event', ownerToken: 'replacement', state: 'running' };
      return { status: 'created', issue: { html_url: 'u' } };
    });
    await expect(run(autoAlert(QUEST_ID))).rejects.toThrow('completion claim was lost');
    expect(stored).toMatchObject({ ownerToken: 'replacement', state: 'running' });
  });

  it('retains the original failure and retries until a failed marker write can be recovered', async () => {
    const error = new Error('settlement pending');
    error.name = 'PlatformCompletionAccountingError';
    vi.mocked(generateLLMAnalysis).mockRejectedValueOnce(error);
    vi.mocked(cacheRepository.casUpdateDedup).mockRejectedValueOnce(new Error('cache unavailable'));
    await expect(run(autoAlert(QUEST_ID))).rejects.toBe(error);
    expect(stored).toMatchObject({ state: 'running' });
    await expect(run(autoAlert(QUEST_ID))).rejects.toThrow('already running');
    stored = undefined;
    await expect(run(autoAlert(QUEST_ID))).resolves.toBeUndefined();
  });

  it('preserves completed state after a lost completion acknowledgment', async () => {
    const cas = vi.mocked(cacheRepository.casUpdateDedup).getMockImplementation()!;
    vi.mocked(cacheRepository.casUpdateDedup).mockImplementationOnce(async (...args) => {
      await cas(...args);
      throw new Error('completion acknowledgment lost');
    });
    await expect(run(withSlack())).rejects.toThrow('completion acknowledgment lost');
    expect(stored).toMatchObject({ state: 'completed' });
    await expect(run(withSlack())).resolves.toBeUndefined();
    expect(h.createTelemetryIssue).toHaveBeenCalledOnce();
    expect(h.checkAndAlert).toHaveBeenCalledOnce();
  });

  it('preserves unrelated-event fingerprint suppression', async () => {
    stored = { executionId: 'another-event', ownerToken: 'other-owner', state: 'running' };
    await expect(run(withSlack())).resolves.toBeUndefined();
    expect(generateLLMAnalysis).not.toHaveBeenCalled();
    expect(h.createTelemetryIssue).not.toHaveBeenCalled();
    expect(h.checkAndAlert).not.toHaveBeenCalled();
  });
  it('cannot reopen a completion that commits after compensation reads the running state', async () => {
    let lateCompletion: (() => void) | undefined;
    const cas = vi.mocked(cacheRepository.casUpdateDedup).getMockImplementation()!;
    vi.mocked(cacheRepository.casUpdateDedup).mockImplementationOnce(async (...args) => {
      lateCompletion = () => {
        stored = { ...args[3] };
      };
      throw new Error('completion acknowledgment lost');
    });
    vi.mocked(cacheRepository.readDedup).mockImplementationOnce(async () => {
      const before = { ...stored };
      lateCompletion!();
      return before;
    });
    await expect(run(withSlack())).rejects.toThrow('completion acknowledgment lost');
    expect(stored).toMatchObject({ state: 'completed' });
    expect(cacheRepository.casUpdateDedup).toHaveBeenCalledTimes(2);
    vi.mocked(cacheRepository.casUpdateDedup).mockImplementation(cas);
    await expect(run(withSlack())).resolves.toBeUndefined();
    expect(h.createTelemetryIssue).toHaveBeenCalledOnce();
    expect(h.checkAndAlert).toHaveBeenCalledOnce();
  });
});
