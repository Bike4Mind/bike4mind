/**
 * The alert's requestId is the quest id (ChatCompletionProcess emits `requestId: questId`). Quest has no
 * top-level requestId field, so the handler must hand it on as a quest id, never filter on it itself.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const QUEST_ID = '65f0c0ffee0123456789abcd';

const h = vi.hoisted(() => ({
  cacheTelemetryAnalysisOnQuest: vi.fn(),
  createTelemetryIssue: vi.fn(),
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
  slackDevWorkspaceRepository: {},
  telemetryDryRunResultRepository: { createResult: vi.fn() },
  adminSettingsRepository: { getSettingsValue: vi.fn().mockResolvedValue(null) },
  cacheRepository: {
    claimDedup: vi.fn().mockResolvedValue({ claimed: true }),
    incrementCounterConditional: async () => ({ success: true, count: 1 }),
    decrementCounter: vi.fn(),
  },
}));

vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({ decryptToken: vi.fn() }));
vi.mock('@bike4mind/slack', () => ({ SlackClient: vi.fn() }));
vi.mock('@bike4mind/services', () => ({ AnomalyAlertService: vi.fn() }));

vi.mock('@bike4mind/server-utils/services/telemetryFingerprint', () => ({
  generateTelemetryFingerprint: () => 'fp',
  generateSemanticTelemetryFingerprint: () => 'sfp',
  getSeverityEmoji: () => '',
  formatPrimaryAnomaly: () => '',
}));

vi.mock('@bike4mind/server-utils/services/issueDedup', () => ({
  checkFingerprintDedup: () => ({ isDuplicate: false, isRegression: false }),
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
