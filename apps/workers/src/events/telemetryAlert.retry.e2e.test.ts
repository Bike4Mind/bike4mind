import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import type { CompletionInfo } from '@bike4mind/llm-adapters';
import { Cache, PlatformAttempt, UsageEvent, cacheRepository, usageEventRepository } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

const h = vi.hoisted(() => ({ provider: vi.fn(), issue: vi.fn(), notify: vi.fn() }));
vi.mock('@workers/utils/eventContext', () => ({ withEventContext: (fn: unknown) => fn }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { STAGE: 'test' } }));
vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({
  TelemetryEvents: { Alert: { schema: { parse: (properties: unknown) => properties } } },
}));
vi.mock('@bike4mind/server-utils/utils/telemetryAnalysisCache', () => ({ cacheTelemetryAnalysisOnQuest: vi.fn() }));
vi.mock('@bike4mind/server-utils/services/telemetryFingerprint', async original => ({
  ...(await original<typeof import('@bike4mind/server-utils/services/telemetryFingerprint')>()),
  generateTelemetryFingerprint: () => 'test-fingerprint',
  generateSemanticTelemetryFingerprint: () => 'test-semantic',
  getSeverityEmoji: () => '',
  formatPrimaryAnomaly: () => '',
}));
vi.mock('@bike4mind/server-utils/services/issueDedup', () => ({
  checkFingerprintDedup: () => ({ isDuplicate: false, isRegression: false }),
}));
vi.mock('@bike4mind/server-utils/services/githubService', () => ({
  GitHubService: {
    forSystem: async () => ({
      listIssues: async () => [],
      listLabels: async () => [],
      createLabel: async () => null,
      createIssue: h.issue,
    }),
  },
}));
vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({ decryptToken: () => 'test-token' }));
vi.mock('@bike4mind/slack', () => ({ SlackClient: class {} }));
vi.mock('@bike4mind/utils', async original => ({
  ...(await original<typeof import('@bike4mind/utils')>()),
  getSettingsByNames: async () => ({}),
}));
vi.mock('@bike4mind/database', async original => ({
  ...(await original<typeof import('@bike4mind/database')>()),
  adminSettingsRepository: { getSettingsValue: async () => ({ modelId: 'analysis-model' }) },
  slackDevWorkspaceRepository: { findByIdWithCredentials: async () => ({ slackBotToken: 'test-token' }) },
}));
vi.mock('@bike4mind/services', async original => ({
  ...(await original<typeof import('@bike4mind/services')>()),
  apiKeyService: {
    getEffectiveLLMApiKeys: async () => ({ anthropic: 'test-credential' }),
    sharedAdminKeyProviders: () => undefined,
    userKeyProviders: () => new Set<never>(),
  },
  AnomalyAlertService: class {
    checkAndAlert = h.notify;
  },
}));
vi.mock('@bike4mind/llm-adapters', async original => ({
  ...(await original<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: async () => [
    {
      id: 'analysis-model',
      name: 'Analysis',
      type: 'text',
      backend: 'anthropic',
      contextWindow: 10000,
      pricing: { 10000: { input: 1e-6, output: 2e-6 } },
    },
  ],
  getLlmByModel: () => ({
    complete: async (...args: unknown[]) => {
      await h.provider();
      const callback = args[3] as (texts: string[], info: CompletionInfo) => Promise<void>;
      await callback(
        [JSON.stringify({ summary: 'Analysis', findings: [], recommendations: [], estimatedImpact: 'low' })],
        { inputTokens: 10, outputTokens: 2 }
      );
    },
  }),
}));
vi.mock('@bike4mind/server-utils/utils/telemetryAnalysis', async original => ({
  ...(await original<typeof import('@bike4mind/server-utils/utils/telemetryAnalysis')>()),
  computeHistoricalBaselines: async () => null,
  generateRuleBasedAnalysis: () => ({
    summary: 'Rule fallback',
    findings: [],
    recommendations: [],
    estimatedImpact: 'low',
  }),
}));

import { handler } from './telemetryAlert';
import { createTelemetryAccounting } from '@bike4mind/server-utils/utils/telemetryAccounting';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
const properties = {
  requestId: 'test-quest',
  telemetry: {
    anomalies: { anomalyScore: 90, severity: 'critical', primaryAnomaly: 'slow_response' },
    model: { modelId: 'source-model', provider: 'anthropic' },
    contextWindow: { inputTokens: 10, outputTokens: 5, contextWindowLimit: 100, utilizationPercentage: 10 },
    performance: { totalResponseTimeMs: 1000 },
    costs: { totalCostUsd: 0.01 },
    tools: [],
    subagents: [],
  },
  alertConfig: {
    autoCreateIssues: true,
    githubOwner: 'test-org',
    githubRepo: 'test-repo',
    alertThreshold: 50,
    slackWorkspaceId: 'workspace',
    slackChannelId: 'channel',
  },
};
const event = { properties, eventId: 'same-delivery' };
const logger = { updateMetadata: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
const receive = () => (handler as unknown as (event: unknown, logger: unknown) => Promise<void>)(event, logger);
const key = 'telemetry-issue-claim:test-fingerprint';
const executionId = createTelemetryAccounting('alert', event.eventId, 'test').attribution.executionId;
let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri());
  await Promise.all([Cache.init(), PlatformAttempt.init(), UsageEvent.init()]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  vi.restoreAllMocks();
  h.provider.mockReset().mockResolvedValue(undefined);
  h.issue.mockReset().mockResolvedValue({
    number: 1,
    title: 'Test issue',
    state: 'open',
    labels: [{ name: 'telemetry' }],
    html_url: 'https://github.com/test-org/test-repo/issues/1',
  });
  h.notify.mockReset().mockResolvedValue(true);
  await Promise.all([Cache.deleteMany({}), PlatformAttempt.deleteMany({}), UsageEvent.deleteMany({})]);
});

describe('telemetry fingerprint retries with native cache and platform persistence', () => {
  it('creates a fresh auto issue through the real shared creator while holding its outer claim', async () => {
    await receive();
    expect(h.issue).toHaveBeenCalledExactlyOnceWith(
      'test-org/test-repo',
      expect.objectContaining({ title: expect.any(String), body: expect.any(String) })
    );
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(await cacheRepository.readDedup(key)).toMatchObject({ state: 'completed' });
  });

  it('retries a lost initial claim acknowledgment after the lease expires without acknowledging active work', async () => {
    const claim = cacheRepository.claimDedup.bind(cacheRepository);
    vi.spyOn(cacheRepository, 'claimDedup').mockImplementationOnce(async (...args) => {
      await claim(...args);
      throw new Error('claim acknowledgment lost');
    });
    await expect(receive()).rejects.toThrow('claim acknowledgment lost');
    await expect(receive()).rejects.toThrow('already running');
    expect(h.provider).not.toHaveBeenCalled();
    await Cache.updateOne({ key }, { $set: { expiresAt: new Date(Date.now() - 1) } });
    await expect(receive()).resolves.toBeUndefined();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.issue).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledOnce();
  });

  it('settles failed recording on redelivery and completes the issue and notification without another paid call', async () => {
    vi.spyOn(usageEventRepository, 'recordPlatform').mockRejectedValueOnce(new Error('temporary recording failure'));
    await expect(receive()).rejects.toMatchObject({ reason: 'settlement_failed' });
    expect(await cacheRepository.readDedup(key)).toMatchObject({ executionId, state: 'retryable' });
    expect(await PlatformAttempt.countDocuments({ state: 'usage_known' })).toBe(1);
    expect(h.issue).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    await expect(receive()).resolves.toBeUndefined();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.issue).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(await cacheRepository.readDedup(key)).toMatchObject({ state: 'completed' });
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(1);
    await receive();
    expect(h.issue).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledOnce();
  });

  it('keeps uncertain accounting fenced while allowing the independent notification', async () => {
    await receive();
    await Cache.updateOne({ key }, { $set: { 'result.state': 'retryable' } });
    await PlatformAttempt.collection.updateOne(
      {},
      { $set: { state: 'dispatched', leaseExpiresAt: new Date(Date.now() + 60000) }, $unset: { usage: '' } }
    );
    await expect(receive()).rejects.toMatchObject({ reason: 'recovery_pending' });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.issue).toHaveBeenCalledOnce();
    expect(h.notify).toHaveBeenCalledTimes(2);
    expect(await cacheRepository.readDedup(key)).toMatchObject({ state: 'retryable' });
  });

  it.each(['registered', 'unresolved', 'recorded'])(
    'resumes %s paid-attempt state with no new provider send',
    async state => {
      await receive();
      await Cache.updateOne({ key }, { $set: { 'result.state': 'retryable' } });
      if (state !== 'recorded')
        await PlatformAttempt.collection.updateOne(
          {},
          { $set: { state, leaseExpiresAt: new Date(Date.now() + 60000) }, $unset: { usage: '' } }
        );
      await expect(receive()).resolves.toBeUndefined();
      expect(h.provider).toHaveBeenCalledOnce();
      expect(await UsageEvent.countDocuments()).toBe(1);
      expect(await cacheRepository.readDedup(key)).toMatchObject({ state: 'completed' });
    }
  );

  it('admits one native CAS retry owner and protects a replacement from a stale holder', async () => {
    await cacheRepository.claimDedup(key, { ownerToken: 'old', executionId, state: 'retryable' }, 300000);
    const results = await Promise.allSettled([receive(), receive()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(h.provider).toHaveBeenCalledOnce();
    const completed = await cacheRepository.readDedup(key);
    expect(await cacheRepository.casUpdateDedup(key, 'ownerToken', 'old', { state: 'retryable' })).toBe(false);
    expect(await cacheRepository.readDedup(key)).toEqual(completed);
  });

  it('reclaims a timed-out fingerprint only after its lease expires, retaining the no-pay boundary', async () => {
    await receive();
    await Cache.updateOne({ key }, { $set: { 'result.state': 'running', expiresAt: new Date(Date.now() + 300000) } });
    await expect(receive()).rejects.toThrow('already running');
    await Cache.updateOne({ key }, { $set: { expiresAt: new Date(Date.now() - 1) } });
    await expect(receive()).resolves.toBeUndefined();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(await cacheRepository.readDedup(key)).toMatchObject({ state: 'completed' });
  });
});
