// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
type Middleware = (req: unknown, res: unknown, next: () => void) => void;

const h = vi.hoisted(() => ({
  handlers: {} as Record<string, Record<string, Handler>>,
  middlewares: {} as Record<string, Middleware[]>,
  current: '',
  audit: vi.fn(),
  findById: vi.fn(),
  updateOne: vi.fn(),
  auditLogCreate: vi.fn(),
  getSettingsValue: vi.fn(),
  createResult: vi.fn(),
  createIssue: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { STAGE: 'test' } }));

vi.mock('@bike4mind/server-utils/utils/telemetryAccounting', () => ({
  createTelemetryAccounting: vi.fn().mockReturnValue({ attribution: { executionId: 'manual' } }),
  recoverTelemetryAccounting: vi.fn().mockResolvedValue(undefined),
  isFatalTelemetryAccountingError: (error: unknown) =>
    error instanceof Error && error.name === 'PlatformCompletionAccountingError',
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const bucket: Record<string, Handler> = {};
    h.handlers[h.current] = bucket;
    const middlewares: Middleware[] = [];
    h.middlewares[h.current] = middlewares;
    const chain: Record<string, unknown> = {
      use: (fn: Middleware) => (middlewares.push(fn), chain),
    };
    for (const method of ['get', 'post', 'delete']) {
      chain[method] = (fn: Handler) => {
        bucket[method] = fn;
        return chain;
      };
    }
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: Handler) => fn }));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));
vi.mock('@server/utils/telemetryProjection', () => ({ TELEMETRY_SAFE_PROJECTION: 'promptMeta.contextTelemetry' }));
vi.mock('@bike4mind/database', () => ({
  Quest: { findById: h.findById, updateOne: h.updateOne },
  telemetryAuditLogRepository: { createLog: h.auditLogCreate },
  adminSettingsRepository: { getSettingsValue: h.getSettingsValue },
  telemetryDryRunResultRepository: { createResult: h.createResult },
}));
vi.mock('@bike4mind/observability', () => ({
  Logger: class {
    info = vi.fn();
    warn = vi.fn();
    error = vi.fn();
  },
}));
vi.mock('@bike4mind/server-utils/utils/telemetryAnalysis', () => ({
  computeHistoricalBaselines: vi.fn().mockResolvedValue(null),
  generateRuleBasedAnalysis: vi.fn().mockReturnValue({ summary: 'rule based' }),
  generateLLMAnalysis: vi.fn(),
  DEFAULT_SLOS: {
    sloResponseTimeP95Ms: 1,
    sloFirstTokenTimeMs: 1,
    sloErrorRatePercent: 1,
    sloContextUtilizationPercent: 1,
  },
}));
vi.mock('@bike4mind/server-utils/utils/telemetryIssueCreator', () => ({
  createTelemetryIssue: h.createIssue,
  getFallbackPriority: () => 'p2',
  fetchExistingTelemetryIssues: vi.fn(),
  fetchRecentlyClosedIssues: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/services/telemetryFingerprint', () => ({
  generateTelemetryFingerprint: () => 'fp',
  generateSemanticTelemetryFingerprint: () => 'sfp',
  getSeverityEmoji: () => '',
  formatPrimaryAnomaly: () => '',
}));
vi.mock('@bike4mind/server-utils/services/issueDedup', () => ({ checkFingerprintDedup: vi.fn() }));
vi.mock('@bike4mind/server-utils/services/githubService', () => ({ GitHubService: { forSystem: vi.fn() } }));

const QUEST_ID = '64b7f0f0f0f0f0f0f0f0f0f0';

h.current = 'delete';
await import('../../context-telemetry/[id]');
h.current = 'analyze';
await import('../../context-telemetry/[id]/analyze');
h.current = 'createIssue';
await import('../../context-telemetry/[id]/create-issue');
h.current = 'testConfig';
await import('../test-config');

const telemetry = {
  anomalies: { anomalyScore: 10, severity: 'low', primaryAnomaly: 'none' },
  model: { modelId: 'm', provider: 'p' },
  contextWindow: { inputTokens: 1, utilizationPercentage: 1 },
  performance: { totalResponseTimeMs: 1 },
};
const quest = { _id: QUEST_ID, timestamp: new Date(), promptMeta: { contextTelemetry: telemetry } };

const query = (value: unknown) =>
  Object.assign(Promise.resolve(value), { select: () => ({ lean: () => Promise.resolve(value) }) });

const run = async (
  bucket: string,
  method: string,
  opts: { query?: Record<string, string>; body?: object; isAdmin?: boolean } = {}
) => {
  const { req, res } = createMocks({
    method: method.toUpperCase() as 'POST',
    query: opts.query ?? { id: QUEST_ID },
    body: opts.body ?? {},
  });
  const mutable = req as unknown as Record<string, unknown>;
  mutable.user = { id: 'admin-1', isAdmin: opts.isAdmin ?? true };
  mutable.headers = { 'user-agent': 'test' };
  vi.spyOn(res, 'json');
  for (const middleware of h.middlewares[bucket]) middleware(req, res, () => undefined);
  await h.handlers[bucket][method](req, res);
  return { req, res };
};

beforeEach(async () => {
  vi.clearAllMocks();
  const { recoverTelemetryAccounting } = await import('@bike4mind/server-utils/utils/telemetryAccounting');
  const { generateLLMAnalysis } = await import('@bike4mind/server-utils/utils/telemetryAnalysis');
  vi.mocked(recoverTelemetryAccounting).mockReset().mockResolvedValue(undefined);
  vi.mocked(generateLLMAnalysis).mockReset();
  h.audit.mockResolvedValue(null);
  h.auditLogCreate.mockResolvedValue(undefined);
  h.updateOne.mockResolvedValue({ modifiedCount: 1 });
  h.getSettingsValue.mockResolvedValue(undefined);
});

describe('context telemetry admin audit', () => {
  it.each([
    ['delete', 'delete'],
    ['analyze', 'post'],
    ['createIssue', 'post'],
    ['testConfig', 'post'],
  ])('rejects a non-admin on %s before any work', async (bucket, method) => {
    await expect(run(bucket, method, { isAdmin: false })).rejects.toThrow(/missing permission/i);
    expect(h.findById).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('records a telemetry deletion after the unset succeeds', async () => {
    h.findById.mockReturnValueOnce(query(quest)).mockReturnValueOnce(query({ promptMeta: {} }));

    const { req, res } = await run('delete', 'delete');

    expect(res._getStatusCode()).toBe(200);
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0][0]).toBe(req);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'ops.context_telemetry.deleted',
      target: { kind: 'system', id: QUEST_ID },
    });
    expect(h.updateOne.mock.invocationCallOrder[0]).toBeLessThan(h.audit.mock.invocationCallOrder[0]);
    expect(h.audit.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(res.json).mock.invocationCallOrder[0]);
  });

  it('does not log a GDPR failure when the audit write throws after a deletion', async () => {
    h.findById.mockReturnValueOnce(query(quest)).mockReturnValueOnce(query({ promptMeta: {} }));
    h.audit.mockRejectedValueOnce(new Error('audit down'));

    await expect(run('delete', 'delete')).rejects.toThrow('audit down');
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.auditLogCreate).toHaveBeenCalledTimes(1);
    expect(h.auditLogCreate.mock.calls[0][0]).toMatchObject({ action: 'delete', outcome: 'success' });
  });

  it('does not audit a deletion that finds no telemetry', async () => {
    h.findById.mockReturnValueOnce(query({ promptMeta: {} }));

    await expect(run('delete', 'delete')).rejects.toThrow();

    expect(h.audit).not.toHaveBeenCalled();
  });

  it('records a fresh analysis', async () => {
    h.findById.mockReturnValue(query(quest));

    const { req } = await run('analyze', 'post');

    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0][0]).toBe(req);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'ops.context_telemetry.analyzed',
      target: { kind: 'system', id: QUEST_ID },
      details: { questId: QUEST_ID, analysisSource: 'rule-based', forced: false },
    });
  });

  it('does not audit a cached analysis, which ran nothing', async () => {
    const cached = { ...telemetry, cachedAnalysis: { analysis: {}, analysisSource: 'llm', cachedAt: 'x' } };
    h.findById.mockReturnValue(query({ ...quest, promptMeta: { contextTelemetry: cached } }));

    await run('analyze', 'post');

    expect(h.audit).not.toHaveBeenCalled();
  });

  it('records a created issue', async () => {
    h.findById.mockReturnValue(query(quest));
    h.createIssue.mockResolvedValue({
      status: 'created',
      hasAnalysis: false,
      issue: { number: 7, html_url: 'u', title: 't', state: 'open', labels: [] },
    });

    const { req } = await run('createIssue', 'post', { body: { repository: 'acme/repo' } });

    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0][0]).toBe(req);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'ops.context_telemetry.issue_created',
      target: { kind: 'system', id: QUEST_ID },
      details: { questId: QUEST_ID, repository: 'acme/repo', issueNumber: 7 },
    });
  });

  it('does not audit a duplicate issue', async () => {
    h.findById.mockReturnValue(query(quest));
    h.createIssue.mockResolvedValue({ status: 'duplicate', existingIssue: { number: 3, html_url: 'u' } });

    const { res } = await run('createIssue', 'post', { body: { repository: 'acme/repo' } });

    expect(res._getStatusCode()).toBe(409);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('does not audit an issue creation that fails', async () => {
    h.findById.mockReturnValue(query(quest));
    h.createIssue.mockResolvedValue({ status: 'error', code: 'GITHUB_API_ERROR', message: 'github down' });

    await expect(run('createIssue', 'post', { body: { repository: 'acme/repo' } })).rejects.toThrow('github down');
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('records a config test run on a telemetry entry', async () => {
    h.findById.mockReturnValue(query(quest));
    h.createResult.mockResolvedValue({
      id: 'r2',
      timestamp: new Date(),
      source: 'test',
      telemetrySummary: {},
      action: {},
      fingerprint: 'fp',
      semanticFingerprint: 'sfp',
      expiresAt: new Date(),
    });

    await run('testConfig', 'post', { query: {}, body: { telemetryEntryId: QUEST_ID } });

    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'ops.context_telemetry.test_run',
      details: { source: 'entry', telemetryEntryId: QUEST_ID },
    });
    expect(h.audit.mock.calls[0][1].details.sampleType).toBeUndefined();
  });

  it('records a config test run on sample data', async () => {
    h.createResult.mockResolvedValue({
      id: 'r1',
      timestamp: new Date(),
      source: 'test',
      telemetrySummary: {},
      action: {},
      fingerprint: 'fp',
      semanticFingerprint: 'sfp',
      expiresAt: new Date(),
    });

    const { req } = await run('testConfig', 'post', { query: {}, body: { sampleType: 'low' } });

    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0][0]).toBe(req);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'ops.context_telemetry.test_run',
      target: { kind: 'system', id: 'context-telemetry-test-config' },
      details: { source: 'sample', sampleType: 'low', wouldCreateIssue: false },
    });
    expect(h.createResult.mock.invocationCallOrder[0]).toBeLessThan(h.audit.mock.invocationCallOrder[0]);
  });
});

describe('telemetry analyze accounting', () => {
  it.each([
    ['junk id', 'not-an-objectid', null],
    ['missing quest', QUEST_ID, null],
    ['missing telemetry', QUEST_ID, { ...quest, promptMeta: {} }],
  ])('validates telemetry resources before accounting: %s', async (_label, id, document) => {
    h.findById.mockReturnValue(query(document));
    const { createTelemetryAccounting, recoverTelemetryAccounting } =
      await import('@bike4mind/server-utils/utils/telemetryAccounting');
    const { generateLLMAnalysis } = await import('@bike4mind/server-utils/utils/telemetryAnalysis');
    await expect(run('analyze', 'post', { query: { id } })).rejects.toMatchObject({ statusCode: 404 });
    if (id === 'not-an-objectid') expect(h.findById).not.toHaveBeenCalled();
    else expect(h.findById).toHaveBeenCalledWith(id);
    expect(createTelemetryAccounting).not.toHaveBeenCalled();
    expect(recoverTelemetryAccounting).not.toHaveBeenCalled();
    expect(h.getSettingsValue).not.toHaveBeenCalled();
    expect(generateLLMAnalysis).not.toHaveBeenCalled();
  });

  it('uses fresh server identities for separate intentional analyses', async () => {
    h.findById.mockReturnValue(query(quest));
    h.getSettingsValue.mockResolvedValue({ modelId: 'analysis-model', llmAnalysisThreshold: 0 });
    const { generateLLMAnalysis } = await import('@bike4mind/server-utils/utils/telemetryAnalysis');
    vi.mocked(generateLLMAnalysis).mockResolvedValue({
      summary: 'fresh',
      findings: [],
      recommendations: [],
      estimatedImpact: 'low',
    });
    const { createTelemetryAccounting } = await import('@bike4mind/server-utils/utils/telemetryAccounting');
    await run('analyze', 'post');
    await run('analyze', 'post', { query: { id: QUEST_ID, force: 'true' } });
    const calls = vi.mocked(createTelemetryAccounting).mock.calls;
    expect(calls[0][0]).toBe('manual-analyze');
    expect(calls[0][1]).not.toBe(calls[1][1]);
  });
  it('returns cached analysis without creating a new accounting identity or querying recovery', async () => {
    h.findById.mockReturnValue(
      query({
        ...quest,
        promptMeta: {
          contextTelemetry: { ...telemetry, cachedAnalysis: { analysis: {}, analysisSource: 'llm', cachedAt: 'x' } },
        },
      })
    );
    const { createTelemetryAccounting, recoverTelemetryAccounting } =
      await import('@bike4mind/server-utils/utils/telemetryAccounting');
    vi.mocked(recoverTelemetryAccounting).mockRejectedValue(new Error('accounting pending'));
    try {
      const { res } = await run('analyze', 'post');
      expect(res._getJSONData()).toMatchObject({ cached: true });
      expect(createTelemetryAccounting).not.toHaveBeenCalled();
      expect(recoverTelemetryAccounting).not.toHaveBeenCalled();
    } finally {
      vi.mocked(recoverTelemetryAccounting).mockResolvedValue(undefined);
    }
  });
  it('keeps rule-only analysis independent of accounting storage and fails paid admission closed', async () => {
    h.findById.mockReturnValue(query(quest));
    const { createTelemetryAccounting, recoverTelemetryAccounting } =
      await import('@bike4mind/server-utils/utils/telemetryAccounting');
    const { generateLLMAnalysis } = await import('@bike4mind/server-utils/utils/telemetryAnalysis');
    const error = new Error('accounting storage unavailable');
    vi.mocked(recoverTelemetryAccounting).mockRejectedValue(error);
    try {
      const { res } = await run('analyze', 'post');
      expect(res._getJSONData()).toMatchObject({ analysisSource: 'rule-based' });
      expect(createTelemetryAccounting).not.toHaveBeenCalled();
      h.getSettingsValue.mockResolvedValue({ modelId: 'analysis-model', llmAnalysisThreshold: 0 });
      await expect(run('analyze', 'post')).rejects.toBe(error);
      expect(generateLLMAnalysis).not.toHaveBeenCalled();
    } finally {
      vi.mocked(recoverTelemetryAccounting).mockResolvedValue(undefined);
    }
  });
  it('propagates a settlement failure instead of returning rule analysis', async () => {
    h.findById.mockReturnValue(query(quest));
    h.getSettingsValue.mockResolvedValue({ modelId: 'analysis-model', llmAnalysisThreshold: 0 });
    const { generateLLMAnalysis } = await import('@bike4mind/server-utils/utils/telemetryAnalysis');
    const error = new Error('settlement failed');
    error.name = 'PlatformCompletionAccountingError';
    vi.mocked(generateLLMAnalysis).mockRejectedValueOnce(error);
    await expect(run('analyze', 'post')).rejects.toBe(error);
    expect(h.updateOne).not.toHaveBeenCalled();
  });
});

describe('manual telemetry request identities', () => {
  it('supplies a fresh issue operation identity to the shared creator', async () => {
    h.findById.mockReturnValue(query(quest));
    h.createIssue.mockResolvedValue({
      status: 'duplicate',
      existingIssue: { number: 7, html_url: 'https://example.invalid/7' },
    });
    const { createTelemetryAccounting } = await import('@bike4mind/server-utils/utils/telemetryAccounting');
    await run('createIssue', 'post', { body: { repository: 'owner/repo' } });
    expect(createTelemetryAccounting).toHaveBeenCalledWith('manual-issue', expect.any(String), expect.any(String));
    expect(h.createIssue).toHaveBeenCalledWith(
      expect.objectContaining({ accounting: { attribution: { executionId: 'manual' } } })
    );
  });
  it('keeps cached analysis free and force re-analysis active', async () => {
    h.findById.mockReturnValue(
      query({
        ...quest,
        promptMeta: {
          contextTelemetry: { ...telemetry, cachedAnalysis: { analysis: {}, analysisSource: 'llm', cachedAt: 'x' } },
        },
      })
    );
    h.getSettingsValue.mockResolvedValue({ modelId: 'analysis-model', llmAnalysisThreshold: 0 });
    const { generateLLMAnalysis } = await import('@bike4mind/server-utils/utils/telemetryAnalysis');
    vi.mocked(generateLLMAnalysis).mockResolvedValue({
      summary: 'fresh',
      findings: [],
      recommendations: [],
      estimatedImpact: 'low',
    });
    await run('analyze', 'post');
    expect(generateLLMAnalysis).not.toHaveBeenCalled();
    await run('analyze', 'post', { query: { id: QUEST_ID, force: 'true' } });
    expect(generateLLMAnalysis).toHaveBeenCalledOnce();
  });
});
