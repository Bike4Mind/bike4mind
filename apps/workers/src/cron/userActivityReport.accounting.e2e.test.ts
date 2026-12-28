import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  Cache,
  ActivityInsightsReport,
  activityInsightsReportRepository,
  adminSettingsRepository,
  platformAttemptRepository,
  User,
  CounterLog,
  counterLogRepository,
  PlatformAttempt,
  UsageEvent,
  usageEventRepository,
} from '@bike4mind/database';
import {
  ChatModels,
  ModelBackend,
  ACTIVITY_INSIGHTS_DELETED_SUBJECT_ID,
  ACTIVITY_INSIGHTS_SOCKET_TIMEOUT_MS,
} from '@bike4mind/common';
import { DELETED_USER_ID } from '@bike4mind/server-utils/dataSubject/placeholder';
import { generateDailyReport } from '../../../../b4m-core/services/src/countersService/generateReport';
import { createPlatformProviderCallId, PlatformCompletionAccountingError } from '@bike4mind/services';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

const h = vi.hoisted(() => ({
  connectDB: vi.fn(),
  provider: vi.fn(),
  anthropic: vi.fn(),
  gemini: vi.fn(),
  report: vi.fn(),
  slack: vi.fn(),
  settings: vi.fn(),
  model: vi.fn(),
  key: vi.fn(),
  formatDaily: vi.fn(),
  formatWeekly: vi.fn(),
}));
vi.mock('../../../../b4m-core/services/node_modules/openai/index.mjs', () => ({
  default: class {
    chat = { completions: { create: h.provider } };
  },
}));
vi.mock('../../../../b4m-core/services/node_modules/@anthropic-ai/sdk/index.mjs', () => ({
  Anthropic: class {
    messages = { create: h.anthropic };
  },
}));
vi.mock('../../../../b4m-core/services/node_modules/@google/genai/dist/node/index.mjs', () => ({
  GoogleGenAI: class {
    models = { generateContent: h.gemini };
  },
}));
vi.mock('sst', () => ({
  Resource: {
    App: { stage: 'production' },
    MONGODB_URI: { value: 'mongodb://unused/%STAGE%' },
    SLACK_WEBHOOK_URL: { value: 'https://hooks.example.test/report' },
  },
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://unused/%STAGE%' } }));
vi.mock('@bike4mind/server-utils/services/operationsModelService', () => ({
  OperationsModelService: { getOperationsModel: h.model },
  getEffectiveApiKeyByBackend: h.key,
}));
vi.mock('@bike4mind/server-utils/services/activityInsightsManual', () => ({
  resolveManualActivityInsightsModel: async () => ({ model, apiKey: 'test-key' }),
}));
vi.mock('@bike4mind/server-utils/integrations/slack/slack', () => ({
  resolveSlackWebhookUrl: () => 'https://hooks.example.test/report',
}));
vi.mock('@bike4mind/database', async original => ({
  ...(await original<typeof import('@bike4mind/database')>()),
  connectDB: h.connectDB,
  adminSettingsRepository: { getSettingsValue: async () => 'https://hooks.example.test/report' },
}));
vi.mock('@bike4mind/utils', async original => ({
  ...(await original<typeof import('@bike4mind/utils')>()),
  getSettingsMap: h.settings,
}));
vi.mock('@bike4mind/services', async original => {
  const actual = await original<typeof import('@bike4mind/services')>();
  const { generateAgnosticAiInsights } =
    await import('../../../../b4m-core/services/src/countersService/agnosticAiInsights');
  const { generateAIInsights } = await import('../../../../b4m-core/services/src/countersService/aiInsights');
  return {
    ...actual,
    counterService: {
      ...actual.counterService,
      generateAgnosticAiInsights,
      generateAIInsights,
      generateDailyReport: h.report,
      formatCustomSlackMessage: h.formatDaily,
      formatWeeklySlackMessage: h.formatWeekly,
    },
  };
});
import { handler } from './userActivityReport';
import {
  ActivityInsightsRun,
  createActivityInsightsAccounting,
} from '@bike4mind/server-utils/services/activityInsightsRun';
import { DailyInsightsGenerator } from '../../../../packages/scripts/generateUserActivity';
import { WeeklyInsightsGenerator } from '../../../../packages/scripts/generateWeeklyUserActivity';

import { SubjectRecordExport } from '@bike4mind/server-utils/dataSubject/subjectRecordExport';
import { SubjectErasureExecutor } from '@bike4mind/server-utils/dataSubject/subjectErasureExecutor';
import { accountDataSubject } from '@bike4mind/server-utils/dataSubject/dataSubject';
import {
  admitActivityReportSubjects,
  releaseActivityReportSubjects,
  purgeActivityReportAdmissions,
} from '@bike4mind/server-utils/services/activityInsightsReportAdmission';
import { erasureRegistry, BEFORE_ERASURE_HOOKS } from '@bike4mind/server-utils/dataSubject/erasureRegistry';
import { infraHolders } from '@bike4mind/server-utils/dataSubject/registry/infra';
import {
  formatCustomSlackMessage,
  formatWeeklySlackMessage,
} from '../../../../b4m-core/services/src/countersService/formatReport';

const model = {
  id: ChatModels.GPT6_LUNA,
  backend: ModelBackend.OpenAI,
  type: 'text' as const,
  name: 'Report model',
  contextWindow: 100000,
  max_tokens: 2000,
  pricing: { 100000: { input: 1e-6, output: 2e-6, cache_read: 0.1e-6, cache_write: 1.25e-6 } },
  supportsImageVariation: false,
};
const event = { reportType: 'daily' as const, eventId: 'scheduled-report', scheduledAt: '2026-12-02T23:59:00Z' };
const intent = {
  executionId: event.eventId,
  reportType: 'daily' as const,
  startDate: '2026-12-02',
  endDate: '2026-12-02',
};
const runtime = () => ({ stage: 'production', deadlineAt: Date.now() + 300_000 });
const accounting = () => createActivityInsightsAccounting(intent, runtime());
const key = () => `activity-insights-run:${accounting().attribution.executionId}`;
const callId = (generation = 0) =>
  createPlatformProviderCallId(accounting().attribution, generation === 0 ? 'generate' : `generate:${generation}`);
const context = {
  awsRequestId: 'physical-lambda-one',
  functionName: 'report',
  functionVersion: '1',
  getRemainingTimeInMillis: () => 300_000,
} as Parameters<typeof handler>[1];
const run = () => handler(event, context);
let mongo: MongoMemoryServer;
vi.setConfig({ hookTimeout: MONGO_TEST_TIMEOUT_MS, testTimeout: MONGO_TEST_TIMEOUT_MS });
beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri());
  await Promise.all([
    Cache.init(),
    ActivityInsightsReport.init(),
    CounterLog.init(),
    PlatformAttempt.init(),
    UsageEvent.init(),
  ]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  h.connectDB.mockClear();
  h.provider.mockReset().mockResolvedValue({
    model: ChatModels.GPT6_LUNA,
    choices: [{ message: { content: 'paid insights' } }],
    usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 10 } },
  });
  h.anthropic.mockReset();
  h.gemini.mockReset();
  h.report.mockReset().mockResolvedValue({ logs: [], metrics: {}, privacySubjectIds: [] });
  h.settings.mockReset().mockResolvedValue({});
  h.formatDaily
    .mockReset()
    .mockImplementation((_brand, report) => `${report.date}:${report.aiInsights ?? 'base report'}`);
  h.formatWeekly
    .mockReset()
    .mockImplementation(
      (_brand, report) => `${report.weekStart}/${report.weekEnd}:${report.aiInsights ?? 'base report'}`
    );
  h.slack.mockReset().mockResolvedValue({ ok: true, status: 200 });
  h.model.mockReset().mockResolvedValue({ modelInfo: structuredClone(model) });
  h.key.mockReset().mockResolvedValue('test-key');
  vi.stubGlobal('fetch', h.slack);
  await Promise.all([
    Cache.deleteMany({}),
    ActivityInsightsReport.deleteMany({}),
    User.collection.deleteMany({}),
    CounterLog.deleteMany({}),
    PlatformAttempt.deleteMany({}),
    UsageEvent.deleteMany({}),
  ]);
});

describe('activity reports native accounting and delivery', () => {
  it('records truthful system usage with no actor/credits and deduplicates completed redelivery', async () => {
    await run();
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
    const usage = await UsageEvent.findOne().lean();
    expect(usage).toMatchObject({
      source: 'system',
      keySource: 'platform',
      creditsCharged: 0,
      provider: ModelBackend.OpenAI,
      model: ChatModels.GPT6_LUNA,
      providerInputTokens: 90,
      providerOutputTokens: 20,
      cachedInputTokens: 10,
      attribution: { operation: 'activity_insights', environment: 'production' },
    });
    expect(usage).not.toHaveProperty('userId');
    expect(usage).not.toHaveProperty('ownerId');
    expect(await activityInsightsReportRepository.read(key())).toMatchObject({
      state: 'completed',
      result: { message: '2026-12-02:paid insights' },
    });
  });
  it('settles original frozen usage and delivers saved text after a ledger failure even when inputs/config change', async () => {
    vi.spyOn(usageEventRepository, 'recordPlatform').mockRejectedValueOnce(new Error('ledger down'));
    await expect(run()).rejects.toMatchObject({ reason: 'settlement_failed' });
    const pending = await PlatformAttempt.findOne().lean();
    expect(pending?.state).toBe('usage_known');
    expect(h.slack).not.toHaveBeenCalled();
    h.report.mockResolvedValue(null);
    h.model.mockRejectedValue(new Error('model removed'));
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.report).toHaveBeenCalledOnce();
    expect(h.model).toHaveBeenCalledOnce();
    const usage = await UsageEvent.findOne().lean();
    expect(usage?.costUsd).toBe(pending?.usage?.costUsd);
    expect(h.slack.mock.calls[0][1].body).toContain('paid insights');
  });
  it('retries a pre-send settings failure without another paid call', async () => {
    h.settings.mockRejectedValueOnce(new Error('delivery unavailable'));
    await expect(run()).rejects.toThrow('delivery unavailable');
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.report).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(await activityInsightsReportRepository.read(key())).toMatchObject({ state: 'completed' });
  });
  it('keeps an uncertain Slack failure pending without another paid call or POST', async () => {
    h.slack.mockRejectedValueOnce(new Error('delivery unavailable'));
    await expect(run()).rejects.toThrow('delivery unavailable');
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.slack).toHaveBeenCalledOnce();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.report).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(await activityInsightsReportRepository.read(key())).toMatchObject({ state: 'delivery_pending' });
  });
  it('fences a second invocation while the first owns generated output and settlement', async () => {
    const persist = usageEventRepository.recordPlatform.bind(usageEventRepository);
    let release!: () => void;
    let staged!: () => void;
    const ready = new Promise<void>(resolve => {
      staged = resolve;
    });
    const waiting = new Promise<void>(resolve => {
      release = resolve;
    });
    vi.spyOn(usageEventRepository, 'recordPlatform').mockImplementationOnce(async fact => {
      staged();
      await waiting;
      return persist(fact);
    });
    const first = run();
    await ready;
    await expect(run()).rejects.toMatchObject({ reason: 'execution_in_progress' });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).not.toHaveBeenCalled();
    release();
    await first;
  });
  it('recovers a generated-write lost acknowledgment only after the prior owner lease ends', async () => {
    const cas = activityInsightsReportRepository.replaceOwned.bind(activityInsightsReportRepository);
    let lost = false;
    vi.spyOn(activityInsightsReportRepository, 'replaceOwned').mockImplementation(async (...args) => {
      const changed = await cas(...args);
      if (!lost && args[2].result) {
        lost = true;
        throw new Error('generated acknowledgment lost');
      }
      return changed;
    });
    await expect(run()).rejects.toMatchObject({ reason: 'result_persistence_failed' });
    await expect(run()).rejects.toMatchObject({ reason: 'execution_in_progress' });
    await ActivityInsightsReport.updateOne({ key: key() }, { $set: { leaseExpiresAt: Date.now() - 1 } });
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
  });
  it('recognizes a completed write despite its lost acknowledgment', async () => {
    const cas = activityInsightsReportRepository.replaceOwned.bind(activityInsightsReportRepository);
    vi.spyOn(activityInsightsReportRepository, 'replaceOwned').mockImplementation(async (...args) => {
      const changed = await cas(...args);
      if (args[2].state === 'completed') throw new Error('completion acknowledgment lost');
      return changed;
    });
    await expect(run()).rejects.toThrow('completion acknowledgment lost');
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
  });
  it('keeps absent paid usage unresolved without publishing or repurchasing', async () => {
    h.provider.mockResolvedValue({ model: model.id, choices: [{ message: { content: 'not safe to publish' } }] });
    await expect(run()).rejects.toMatchObject({ reason: 'provider_usage_unresolved' });
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).not.toHaveBeenCalled();
    expect(await UsageEvent.countDocuments()).toBe(0);
  });
  it('fails closed when a paid journal remains after receipt expiry', async () => {
    await run();
    await ActivityInsightsReport.deleteOne({ key: key() });
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
  });
  it('binds a correlation to its original report period', async () => {
    await run();
    await expect(handler({ ...event, scheduledAt: '2026-12-03T23:59:00Z' }, context)).rejects.toMatchObject({
      reason: 'execution_identity_conflict',
    });
    expect(h.provider).toHaveBeenCalledOnce();
  });
  it('keeps fresh model-unavailable base report behavior without registering a paid attempt', async () => {
    h.model.mockRejectedValue(new Error('no model configured'));
    await run();
    expect(h.provider).not.toHaveBeenCalled();
    expect(await PlatformAttempt.countDocuments()).toBe(0);
    expect(h.slack.mock.calls[0][1].body).toContain('base report');
  });
  it('does not buy a call when the report has no data', async () => {
    h.report.mockResolvedValue(null);
    await expect(run()).rejects.toThrow('Report generation failed');
    expect(h.provider).not.toHaveBeenCalled();
    expect(await UsageEvent.countDocuments()).toBe(0);
  });
  it('rotates expired proven-no-send registration to one bounded physical attempt', async () => {
    const owned = await ActivityInsightsRun.acquire(intent, runtime());
    await owned.context.accounting.register({
      providerCallId: callId(),
      attribution: owned.context.attribution,
      provider: model.backend,
      model: model.id,
      leaseExpiresAt: new Date(Date.now() - 1000),
    });
    await owned.retryable();
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await activityInsightsReportRepository.read(key())).toMatchObject({
      admissionGeneration: 1,
      state: 'completed',
    });
    expect(await PlatformAttempt.countDocuments()).toBe(2);
  });
  it('does not advance a live registered attempt or a dispatched attempt', async () => {
    const owned = await ActivityInsightsRun.acquire(intent, runtime());
    await owned.context.accounting.register({
      providerCallId: callId(),
      attribution: owned.context.attribution,
      provider: model.backend,
      model: model.id,
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    await expect(run()).rejects.toMatchObject({ reason: 'execution_in_progress' });
    await owned.context.accounting.claimDispatch(callId(), new Date());
    await owned.retryable();
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).not.toHaveBeenCalled();
  });
  it('does not ignore an unexpected future generation', async () => {
    const owned = await ActivityInsightsRun.acquire(intent, runtime());
    await owned.context.accounting.register({
      providerCallId: callId(2),
      attribution: owned.context.attribution,
      provider: model.backend,
      model: model.id,
      leaseExpiresAt: new Date(Date.now() - 1000),
    });
    await owned.retryable();
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).not.toHaveBeenCalled();
  });
  it('requires positive ledger absence before advancing a no-send generation', async () => {
    const owned = await ActivityInsightsRun.acquire(intent, runtime());
    await owned.context.accounting.register({
      providerCallId: callId(),
      attribution: owned.context.attribution,
      provider: model.backend,
      model: model.id,
      leaseExpiresAt: new Date(Date.now() - 1000),
    });
    await owned.retryable();
    vi.spyOn(usageEventRepository, 'findPlatformCall').mockRejectedValue(new Error('lookup down'));
    await expect(run()).rejects.toThrow('lookup down');
    expect(h.provider).not.toHaveBeenCalled();
  });
  it.each([
    ['daily', DailyInsightsGenerator],
    ['weekly', WeeklyInsightsGenerator],
  ] as const)('fences uncertain %s manual delivery with one provider call', async (_kind, Generator) => {
    vi.stubEnv('REPORT_EXECUTION_ID', 'manual-report');
    vi.stubEnv('WEEK', '2026-48');
    const generator = new Generator({ stage: 'production', date: '2026-12-02', apiKey: 'test-key' });
    h.slack.mockRejectedValueOnce(new Error('manual Slack down'));
    await expect(generator.run()).rejects.toThrow('manual Slack down');
    expect(h.connectDB).toHaveBeenNthCalledWith(1, 'mongodb://unused/production', expect.anything(), {
      socketTimeoutMS: ACTIVITY_INSIGHTS_SOCKET_TIMEOUT_MS,
    });
    h.report.mockRejectedValue(new Error('changed stats must not be queried on saved replay'));
    await expect(generator.run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.slack).toHaveBeenCalledOnce();
    expect(await ActivityInsightsReport.findOne().lean()).toMatchObject({ state: 'delivery_pending' });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(h.provider.mock.calls[0][0]).toMatchObject({
      reasoning_effort: 'low',
      max_completion_tokens: 2000,
      store: false,
    });
    expect(h.provider.mock.calls[0][0]).not.toHaveProperty('temperature');
  });
  it('caps registered-only recovery at three physical admissions', async () => {
    let owned = await ActivityInsightsRun.acquire(intent, runtime());
    for (let generation = 0; generation < 3; generation++) {
      await owned.context.accounting.register({
        providerCallId: callId(generation),
        attribution: owned.context.attribution,
        provider: model.backend,
        model: model.id,
        leaseExpiresAt: new Date(Date.now() - 1000),
      });
      await owned.retryable();
      if (generation < 2) owned = await ActivityInsightsRun.acquire(intent, runtime());
    }
    await expect(ActivityInsightsRun.acquire(intent, runtime())).rejects.toMatchObject({
      reason: 'manual_recovery_required',
    });
    expect(await PlatformAttempt.countDocuments()).toBe(3);
    expect(h.provider).not.toHaveBeenCalled();
  });
  it('prevents stale owners from reopening or overwriting a completed report', async () => {
    const old = await ActivityInsightsRun.acquire(intent, runtime());
    await old.retryable();
    const current = await ActivityInsightsRun.acquire(intent, runtime());
    await current.bindSubjects([]);
    await current.saveFallback({ message: 'base report', displayDate: intent.startDate, hasInsights: false });
    await current.complete();
    await old.retryable();
    await expect(
      old.saveGenerated({
        message: 'stale report',
        displayDate: intent.startDate,
        hasInsights: false,
        hadProviderCall: false,
      })
    ).rejects.toMatchObject({ reason: 'execution_claim_lost' });
    expect(await activityInsightsReportRepository.read(key())).toMatchObject({
      state: 'completed',
      result: { message: 'base report' },
    });
  });
  it('joins a slow generated receipt outside the provider timer with the actual cache and journal', async () => {
    const actualSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((<TimerArguments extends unknown[]>(
      callback: (...args: TimerArguments) => void,
      timeout?: number,
      ...args: TimerArguments
    ) =>
      actualSetTimeout(
        callback,
        typeof timeout === 'number' && timeout >= 119_000 && timeout <= 120_000 ? 5 : timeout,
        ...args
      )) as typeof setTimeout);
    const cas = activityInsightsReportRepository.replaceOwned.bind(activityInsightsReportRepository);
    vi.spyOn(activityInsightsReportRepository, 'replaceOwned').mockImplementation(async (...args) => {
      if (args[2].result && args[2].state === 'running') await new Promise(resolve => actualSetTimeout(resolve, 30));
      return cas(...args);
    });
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
    expect(await UsageEvent.findOne().lean()).toMatchObject({ status: 'ok' });
  });
  it('gives each fresh manual command a new identity and rejects a changed recovery period', async () => {
    const first = new DailyInsightsGenerator({ stage: 'production', date: '2026-12-02' });
    const second = new DailyInsightsGenerator({ stage: 'production', date: '2026-12-02' });
    expect(first.executionId).not.toBe(second.executionId);
    vi.stubEnv('REPORT_EXECUTION_ID', 'manual-stable-window');
    await new DailyInsightsGenerator({ stage: 'production', date: '2026-12-02' }).run();
    h.report.mockRejectedValue(new Error('new counter query must not execute'));
    await new DailyInsightsGenerator({ stage: 'production', date: '2026-12-02' }).run();
    await expect(new DailyInsightsGenerator({ stage: 'production', date: '2026-12-03' }).run()).rejects.toMatchObject({
      reason: 'execution_identity_conflict',
    });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.report).toHaveBeenCalledOnce();
  });
  it.each(['matching', 'missing'])(
    'records Gemini usage only for exact modelVersion or omitted native-target identity (%s)',
    async identity => {
      const gemini = { ...model, id: ChatModels.GEMINI_4_NEON, backend: ModelBackend.Gemini };
      h.model.mockResolvedValue({ modelInfo: gemini });
      h.gemini.mockResolvedValue({
        modelVersion: identity === 'matching' ? gemini.id : undefined,
        text: 'paid insights',
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
      });
      await run();
      await run();
      expect(h.gemini).toHaveBeenCalledOnce();
      expect(await UsageEvent.findOne().lean()).toMatchObject({
        provider: ModelBackend.Gemini,
        model: gemini.id,
        providerInputTokens: 10,
        providerOutputTokens: 2,
        status: 'ok',
      });
      expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(1);
      expect(h.slack).toHaveBeenCalledOnce();
    }
  );
  it.each(
    [ModelBackend.OpenAI, ModelBackend.Anthropic, ModelBackend.Gemini].flatMap(provider =>
      ['contradictory-model', null, 42, ...(provider === ModelBackend.Gemini ? [] : [undefined])].map(
        identity => [provider, identity] as const
      )
    )
  )(
    'durably fences %s identity %s without a priced ledger fact or second provider call',
    async (provider, identity) => {
      const selected = {
        ...model,
        backend: provider,
        id:
          provider === ModelBackend.Gemini
            ? ChatModels.GEMINI_4_NEON
            : provider === ModelBackend.Anthropic
              ? ChatModels.CLAUDE_5_5_HAIKU
              : model.id,
      };
      h.model.mockResolvedValue({ modelInfo: selected });
      const sdk =
        provider === ModelBackend.OpenAI ? h.provider : provider === ModelBackend.Anthropic ? h.anthropic : h.gemini;
      sdk.mockResolvedValue(
        provider === ModelBackend.OpenAI
          ? {
              model: identity,
              choices: [{ message: { content: 'untrusted output' } }],
              usage: { prompt_tokens: 10, completion_tokens: 2 },
            }
          : provider === ModelBackend.Anthropic
            ? {
                model: identity,
                content: [{ type: 'text', text: 'untrusted output' }],
                usage: { input_tokens: 10, output_tokens: 2 },
              }
            : {
                modelVersion: identity,
                text: 'untrusted output',
                usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
              }
      );
      await expect(run()).rejects.toMatchObject({ reason: 'provider_usage_unresolved' });
      await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
      expect(sdk).toHaveBeenCalledOnce();
      expect(h.slack).not.toHaveBeenCalled();
      expect(await UsageEvent.countDocuments()).toBe(0);
      expect(await PlatformAttempt.countDocuments({ state: 'unresolved' })).toBe(1);
      expect(await activityInsightsReportRepository.read(key())).toMatchObject({ state: 'retryable' });
      expect(await activityInsightsReportRepository.read(key())).not.toHaveProperty('result');
    }
  );
});

const privacyRegistry = { ActivityInsightsReport: infraHolders.ActivityInsightsReport };
async function personalReport() {
  const alice = new mongoose.Types.ObjectId().toString();
  const bob = new mongoose.Types.ObjectId().toString();
  await User.collection.insertMany([
    { _id: new mongoose.Types.ObjectId(alice), username: 'privacy-alice-' + alice, email: 'alice@example.test' },
    { _id: new mongoose.Types.ObjectId(bob), username: 'privacy-bob-' + bob, email: 'bob@example.test' },
  ]);
  const report = {
    logs: [],
    metrics: {},
    privacySubjectIds: [alice, bob],
    userActivity: {
      totalUniqueUsers: 2,
      internalUsers: 0,
      externalUsers: 2,
      topModels: [],
      topUsers: [
        { _id: alice, email: 'alice@example.test', interactions: 5 },
        { _id: bob, email: 'bob@example.test', interactions: 3 },
      ],
    },
  };
  h.report.mockResolvedValue(report);
  h.formatDaily.mockImplementation(formatCustomSlackMessage);
  h.provider.mockResolvedValue({
    model: model.id,
    choices: [{ message: { content: 'alice@example.test and bob@example.test are active' } }],
    usage: { prompt_tokens: 10, completion_tokens: 2 },
  });
  return { alice, bob, report };
}
async function eraseReportSubject(userId: string) {
  await User.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(userId) },
    { $set: { 'deletion.purgeStartedAt': new Date() } }
  );
  await purgeActivityReportAdmissions(userId);
  await new SubjectErasureExecutor(accountDataSubject({ id: userId }), async () => {}, privacyRegistry).run();
}

describe('subject-aware activity report retention', () => {
  it('rejects fresh paid work for a restored user fenced by account-file erasure', async () => {
    const { bob } = await personalReport();
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(bob) },
      { $set: { 'accountFilePurge.startedAt': new Date() } }
    );
    await expect(run()).rejects.toMatchObject({ reason: 'report_subject_unavailable' });
    expect(h.model).not.toHaveBeenCalled();
    expect(h.provider).not.toHaveBeenCalled();
    expect(h.slack).not.toHaveBeenCalled();
  });
  it('settles known cost before fencing saved output during restored-account erasure', async () => {
    const { bob } = await personalReport();
    vi.spyOn(usageEventRepository, 'recordPlatform').mockRejectedValueOnce(new Error('pending ledger'));
    await expect(run()).rejects.toMatchObject({ reason: 'settlement_failed' });
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(bob) },
      { $set: { 'accountFilePurge.startedAt': new Date() } }
    );
    await expect(run()).rejects.toMatchObject({ reason: 'report_subject_unavailable' });
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(h.report).toHaveBeenCalledOnce();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).not.toHaveBeenCalled();
    expect(await ActivityInsightsReport.countDocuments()).toBe(0);
  });

  it.each([false, true])('never recreates a report erased between read and takeover (lost ACK: %s)', async lostAck => {
    const { bob } = await personalReport();
    h.settings.mockRejectedValueOnce(new Error('delivery failed'));
    await expect(run()).rejects.toThrow('delivery failed');
    const read = activityInsightsReportRepository.read.bind(activityInsightsReportRepository);
    let erased = false;
    vi.spyOn(activityInsightsReportRepository, 'read').mockImplementation(async key => {
      const stored = await read(key);
      if (!erased && stored?.result) {
        erased = true;
        await eraseReportSubject(bob);
      }
      return stored;
    });
    if (lostAck) {
      const replace = activityInsightsReportRepository.replaceOwned.bind(activityInsightsReportRepository);
      vi.spyOn(activityInsightsReportRepository, 'replaceOwned').mockImplementationOnce(async (...args) => {
        await replace(...args);
        expect(await ActivityInsightsReport.countDocuments()).toBe(0);
        throw new Error('takeover acknowledgment lost');
      });
    }
    if (lostAck) await expect(run()).rejects.toThrow('takeover acknowledgment lost');
    else await expect(run()).rejects.toMatchObject({ reason: 'report_artifact_unavailable' });
    expect(await ActivityInsightsReport.countDocuments()).toBe(0);
    expect(h.provider).toHaveBeenCalledOnce();
  });
  it('keeps a crashed binder fenced when erasure deletes its admitted placeholder before the binding CAS', async () => {
    const { bob } = await personalReport();
    const run = await ActivityInsightsRun.acquire(intent, runtime());
    const stored = (await activityInsightsReportRepository.read(key()))!;
    await admitActivityReportSubjects(stored.reportId, [bob]);
    await eraseReportSubject(bob);
    const late = { ...stored, subjectsBound: true, subjectIds: [bob] };
    expect(await activityInsightsReportRepository.replaceOwned(key(), stored.ownerToken, late)).toBe(false);
    expect(await ActivityInsightsReport.countDocuments()).toBe(0);
    expect(run.result).toBeUndefined();
  });
  it('hands off acknowledged binding to subject scan before admission release', async () => {
    const { bob } = await personalReport();
    const owned = await ActivityInsightsRun.acquire(intent, runtime());
    await owned.bindSubjects([bob]);
    const user = await User.collection.findOne({ _id: new mongoose.Types.ObjectId(bob) });
    expect(user?.activityInsightsReportAdmissions).toEqual([]);
    await eraseReportSubject(bob);
    expect(await ActivityInsightsReport.countDocuments()).toBe(0);
  });
  it('keeps the durable handoff safe if the writer dies after binding and never runs a postcheck', async () => {
    const { bob } = await personalReport();
    await ActivityInsightsRun.acquire(intent, runtime());
    const stored = (await activityInsightsReportRepository.read(key()))!;
    await admitActivityReportSubjects(stored.reportId, [bob]);
    expect(
      await activityInsightsReportRepository.replaceOwned(key(), stored.ownerToken, {
        ...stored,
        subjectsBound: true,
        subjectIds: [bob],
      })
    ).toBe(true);
    await releaseActivityReportSubjects(stored.reportId, [bob]);
    await eraseReportSubject(bob);
    expect(await ActivityInsightsReport.countDocuments()).toBe(0);
  });
  it('retains durable admission when binding committed but the acknowledgment was lost', async () => {
    const { bob } = await personalReport();
    const owned = await ActivityInsightsRun.acquire(intent, runtime());
    const replace = activityInsightsReportRepository.replaceOwned.bind(activityInsightsReportRepository);
    vi.spyOn(activityInsightsReportRepository, 'replaceOwned').mockImplementationOnce(async (...args) => {
      await replace(...args);
      throw new Error('lost binding ACK');
    });
    await expect(owned.bindSubjects([bob])).rejects.toThrow('lost binding ACK');
    const user = await User.collection.findOne({ _id: new mongoose.Types.ObjectId(bob) });
    expect(user?.activityInsightsReportAdmissions).toHaveLength(1);
    await eraseReportSubject(bob);
    expect(await ActivityInsightsReport.countDocuments()).toBe(0);
  });
  it('retains partial multi-subject admission and rejects a later purging subject', async () => {
    const { alice, bob } = await personalReport();
    await ActivityInsightsRun.acquire(intent, runtime());
    const stored = (await activityInsightsReportRepository.read(key()))!;
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(bob) },
      { $set: { 'deletion.purgeStartedAt': new Date() } }
    );
    await expect(admitActivityReportSubjects(stored.reportId, [alice, bob])).rejects.toMatchObject({
      reason: 'report_subject_unavailable',
    });
    const user = await User.collection.findOne({ _id: new mongoose.Types.ObjectId(alice) });
    expect(user?.activityInsightsReportAdmissions).toEqual([stored.reportId]);
    await eraseReportSubject(alice);
    expect(await ActivityInsightsReport.countDocuments()).toBe(0);
  });
  it('enforces bounded admissions and prunes only report IDs proven absent', async () => {
    const { bob } = await personalReport();
    await ActivityInsightsRun.acquire(intent, runtime());
    const stored = (await activityInsightsReportRepository.read(key()))!;
    const ids = Array.from({ length: 64 }, () => new mongoose.Types.ObjectId());
    await ActivityInsightsReport.collection.insertMany(
      ids.map(_id => ({ _id, key: String(_id), expiresAt: new Date(Date.now() + 60_000) }))
    );
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(bob) },
      { $set: { activityInsightsReportAdmissions: ids.map(String) } }
    );
    await expect(admitActivityReportSubjects(stored.reportId, [bob])).rejects.toMatchObject({
      reason: 'report_subject_unavailable',
    });
    await ActivityInsightsReport.collection.deleteOne({ _id: ids[0] });
    await admitActivityReportSubjects(stored.reportId, [bob]);
    const user = await User.collection.findOne({ _id: new mongoose.Types.ObjectId(bob) });
    expect(user?.activityInsightsReportAdmissions).toHaveLength(64);
    expect(user?.activityInsightsReportAdmissions).toContain(stored.reportId);
    expect(user?.activityInsightsReportAdmissions).not.toContain(String(ids[0]));
  });
  it('retains purge authority/admissions and stops the real registry when placeholder cleanup fails', async () => {
    const { bob } = await personalReport();
    await ActivityInsightsRun.acquire(intent, runtime());
    const stored = (await activityInsightsReportRepository.read(key()))!;
    await admitActivityReportSubjects(stored.reportId, [bob]);
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(bob) },
      { $set: { 'deletion.purgeStartedAt': new Date() } }
    );
    for (const name of Object.keys(BEFORE_ERASURE_HOOKS))
      if (name !== 'purgeActivityReportAdmissions') vi.spyOn(BEFORE_ERASURE_HOOKS, name).mockResolvedValue(undefined);
    vi.spyOn(ActivityInsightsReport.collection, 'deleteMany').mockRejectedValueOnce(new Error('cleanup unavailable'));
    await expect(
      erasureRegistry.erase(accountDataSubject({ id: bob }), async () => {}, 'beforeDelete')
    ).rejects.toThrow('cleanup unavailable');
    const user = await User.collection.findOne({ _id: new mongoose.Types.ObjectId(bob) });
    expect(user?.deletion?.purgeStartedAt).toBeInstanceOf(Date);
    expect(user?.activityInsightsReportAdmissions).toEqual([stored.reportId]);
    expect(await ActivityInsightsReport.countDocuments()).toBe(1);
    await eraseReportSubject(bob);
    expect(await ActivityInsightsReport.countDocuments()).toBe(0);
  });
  it('rejects removal of a durable subject reference after admission handoff', async () => {
    const { bob } = await personalReport();
    const owned = await ActivityInsightsRun.acquire(intent, runtime());
    await owned.bindSubjects([bob]);
    const stored = (await activityInsightsReportRepository.read(key()))!;
    expect(
      await activityInsightsReportRepository.replaceOwned(key(), stored.ownerToken, { ...stored, subjectIds: [] })
    ).toBe(false);
    expect((await activityInsightsReportRepository.read(key()))?.subjectIds).toEqual([bob]);
  });

  it('preserves the ordinary Slack message byte-for-byte without storing personal report text in Cache', async () => {
    const { report } = await personalReport();
    await run();
    const expected = formatCustomSlackMessage(process.env.APP_NAME || '', {
      ...report,
      aiInsights: 'alice@example.test and bob@example.test are active',
      date: intent.startDate,
      usageBySource: undefined,
      appUrl: process.env.APP_URL?.trim(),
    });
    expect(JSON.parse(h.slack.mock.calls[0][1].body).text).toBe(expected);
    expect(expected).toContain('alice@example.test');
    expect(expected).toContain('bob@example.test');
    expect(await ActivityInsightsReport.findOne({ key: key() }).lean()).toMatchObject({
      result: { message: expected },
      subjectsBound: true,
    });
    expect(await Cache.countDocuments({})).toBe(0);
    expect(infraHolders.Cache.kind).toBe('noUserData');
  });
  it('preserves the ordinary weekly Slack message byte-for-byte', async () => {
    const { report } = await personalReport();
    h.formatWeekly.mockImplementation(formatWeeklySlackMessage);
    await handler({ ...event, reportType: 'weekly' }, context);
    const expected = formatWeeklySlackMessage(process.env.APP_NAME || '', {
      weekStart: '2026-11-23',
      weekEnd: '2026-11-29',
      metrics: report.metrics,
      userActivity: report.userActivity,
      aiInsights: 'alice@example.test and bob@example.test are active',
    });
    expect(JSON.parse(h.slack.mock.calls[0][1].body).text).toBe(expected);
    expect(expected).toContain('alice@example.test');
    expect(expected).toContain('bob@example.test');
    expect(await Cache.countDocuments({})).toBe(0);
  });
  it('exports only the requesting subject reference, never the mixed body or other subjects', async () => {
    const { alice, bob } = await personalReport();
    await run();
    const exported = [];
    for await (const record of new SubjectRecordExport(
      accountDataSubject({ id: alice, email: 'alice@example.test' }),
      privacyRegistry
    ).records('ActivityInsightsReport'))
      exported.push(record);
    expect(exported).toHaveLength(1);
    expect(exported[0]).toMatchObject({ subjectIds: [alice] });
    expect(JSON.stringify(exported)).not.toContain(bob);
    expect(JSON.stringify(exported)).not.toContain('bob@example.test');
    expect(exported[0]).not.toHaveProperty('result');
    expect(exported[0]).not.toHaveProperty('ownerToken');
  });
  it('erases the whole shared artifact and fences a completed paid job before new report/model/key work', async () => {
    const { bob } = await personalReport();
    await run();
    await eraseReportSubject(bob);
    expect(await ActivityInsightsReport.countDocuments({})).toBe(0);
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.report).toHaveBeenCalledOnce();
    expect(h.model).toHaveBeenCalledOnce();
    expect(h.key).toHaveBeenCalledOnce();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
  });
  it.each([0, 1])(
    'settles a known generation-%s fact after erasure without recovering its body or buying another completion',
    async generation => {
      const { bob } = await personalReport();
      if (generation) {
        const admission = await ActivityInsightsRun.acquire(intent, runtime());
        await admission.context.accounting.register({
          providerCallId: callId(),
          attribution: admission.context.attribution,
          provider: model.backend,
          model: model.id,
          leaseExpiresAt: new Date(Date.now() - 1000),
        });
        await admission.retryable();
      }
      vi.spyOn(usageEventRepository, 'recordPlatform').mockRejectedValueOnce(new Error('ledger temporarily down'));
      await expect(run()).rejects.toMatchObject({ reason: 'settlement_failed' });
      expect(await PlatformAttempt.countDocuments({ state: 'usage_known' })).toBe(1);
      await eraseReportSubject(bob);
      await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
      expect(await UsageEvent.countDocuments()).toBe(1);
      expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(1);
      expect(h.provider).toHaveBeenCalledOnce();
      expect(h.report).toHaveBeenCalledOnce();
      expect(h.slack).not.toHaveBeenCalled();
    }
  );
  it('rechecks erasure after delivery settings resolve and before posting Slack', async () => {
    const { bob } = await personalReport();
    h.settings.mockImplementationOnce(async () => {
      await eraseReportSubject(bob);
      return {};
    });
    await expect(run()).rejects.toMatchObject({ reason: 'report_subject_unavailable' });
    expect(h.slack).not.toHaveBeenCalled();
    expect(await ActivityInsightsReport.countDocuments()).toBe(0);
    expect(await UsageEvent.countDocuments()).toBe(1);
  });
  it.each([false, true])(
    'cannot recreate an erased prepared artifact from a late provider callback (ledger failure %s)',
    async ledgerFailure => {
      const { bob } = await personalReport();
      if (ledgerFailure)
        vi.spyOn(usageEventRepository, 'recordPlatform').mockRejectedValueOnce(new Error('late ledger failure'));
      h.provider.mockImplementationOnce(async () => {
        await eraseReportSubject(bob);
        return {
          model: model.id,
          choices: [{ message: { content: 'late private report' } }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        };
      });
      await expect(run()).rejects.toMatchObject({
        reason: ledgerFailure ? 'settlement_failed' : 'result_persistence_failed',
      });
      await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
      expect(await ActivityInsightsReport.countDocuments()).toBe(0);
      expect(await Cache.countDocuments()).toBe(0);
      expect(h.provider).toHaveBeenCalledOnce();
      expect(h.slack).not.toHaveBeenCalled();
      expect(await UsageEvent.countDocuments()).toBe(1);
    }
  );
  it('does not bind identities after their erasure walker already passed the unbound placeholder', async () => {
    const { bob } = await personalReport();
    const replace = activityInsightsReportRepository.replaceOwned.bind(activityInsightsReportRepository);
    let erased = false;
    vi.spyOn(activityInsightsReportRepository, 'replaceOwned').mockImplementation(async (...args) => {
      if (!erased && args[2].subjectsBound) {
        erased = true;
        await eraseReportSubject(bob);
      }
      return replace(...args);
    });
    await expect(run()).rejects.toMatchObject({ reason: 'execution_claim_lost' });
    expect(await ActivityInsightsReport.countDocuments()).toBe(0);
    expect(h.provider).not.toHaveBeenCalled();
    expect(h.model).not.toHaveBeenCalled();
  });
  it('cleans a late binding even when its successful write acknowledgment is lost after erasure', async () => {
    const { bob } = await personalReport();
    const replace = activityInsightsReportRepository.replaceOwned.bind(activityInsightsReportRepository);
    let lost = false;
    vi.spyOn(activityInsightsReportRepository, 'replaceOwned').mockImplementation(async (...args) => {
      if (!lost && args[2].subjectsBound) {
        lost = true;
        await eraseReportSubject(bob);
        await replace(...args);
        throw new Error('binding acknowledgment lost');
      }
      return replace(...args);
    });
    await expect(run()).rejects.toThrow('binding acknowledgment lost');
    expect(await ActivityInsightsReport.countDocuments()).toBe(0);
    expect(h.provider).not.toHaveBeenCalled();
    expect(h.model).not.toHaveBeenCalled();
  });
  it('refuses incomplete or excessive subject provenance before model/provider work', async () => {
    h.report.mockResolvedValueOnce({ logs: [], metrics: {} });
    await expect(run()).rejects.toMatchObject({ reason: 'missing_subject_provenance' });
    h.report.mockResolvedValueOnce({
      logs: [],
      metrics: {},
      privacySubjectIds: Array.from({ length: 5001 }, () => new mongoose.Types.ObjectId().toString()),
    });
    await expect(run()).rejects.toMatchObject({ reason: 'invalid_subject_provenance' });
    expect(h.provider).not.toHaveBeenCalled();
    expect(h.model).not.toHaveBeenCalled();
  });
  it('expires personal report bodies without reopening paid work while its durable journal remains', async () => {
    await personalReport();
    await run();
    expect(ActivityInsightsReport.schema.indexes()).toEqual(
      expect.arrayContaining([[{ expiresAt: 1 }, expect.objectContaining({ expireAfterSeconds: 0 })]])
    );
    await ActivityInsightsReport.updateOne({ key: key() }, { $set: { expiresAt: new Date(Date.now() - 1) } });
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
  });
  it('collects every reporting/comparison participant and fails before returning a truncated provenance set', async () => {
    const dates = ['2026-11-24', '2026-11-17', '2026-10-30', '2026-10-01', '2026-09-01'];
    const ids = dates.map(() => new mongoose.Types.ObjectId().toString());
    await CounterLog.collection.insertMany(
      dates.map((date, index) => ({
        userId: ids[index],
        counterName: 'Model Started',
        counterValue: 1,
        datetime: new Date(date + 'T12:00:00Z'),
      }))
    );
    const [result] = await counterLogRepository.metricsByDate('2026-11-29', '2026-11-23', 4);
    expect(result.privacySubjectIds?.sort()).toEqual(ids.slice(0, 4).sort());
    await expect(counterLogRepository.metricsByDate('2026-11-29', '2026-11-23', 3)).rejects.toThrow(
      'subject provenance exceeds'
    );
  });
  it('includes daily comparison and weekly-active participants without unrelated history', async () => {
    const dates = ['2026-12-02', '2026-11-25', '2026-11-28', '2026-11-01'];
    const ids = dates.map(() => new mongoose.Types.ObjectId().toString());
    await CounterLog.collection.insertMany(
      dates.map((date, index) => ({
        userId: ids[index],
        counterName: 'Model Started',
        counterValue: 1,
        datetime: new Date(date + 'T12:00:00Z'),
      }))
    );
    const [result] = await counterLogRepository.metricsByDate('2026-12-02', undefined, 3);
    expect(result.privacySubjectIds?.sort()).toEqual(ids.slice(0, 3).sort());
  });
  it('uses the same partial-week comparison offsets for subject provenance as for reported metrics', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-25T12:00:00Z'));
    try {
      const dates = ['2026-11-24', '2026-10-27', '2026-10-30', '2026-09-29', '2026-10-02'];
      const ids = dates.map(() => new mongoose.Types.ObjectId().toString());
      await CounterLog.collection.insertMany(
        dates.map((date, index) => ({
          userId: ids[index],
          counterName: 'Model Started',
          counterValue: 1,
          datetime: new Date(date + 'T12:00:00Z'),
        }))
      );
      const [result] = await counterLogRepository.metricsByDate('2026-11-29', '2026-11-23', 3);
      expect(result.privacySubjectIds?.sort()).toEqual([ids[0], ids[1], ids[3]].sort());
    } finally {
      vi.useRealTimers();
    }
  });
});

function counterReportRow(userId: string, counterName: string, datetime: string) {
  return {
    userId,
    userName: userId,
    userLevel: 'free',
    counterName,
    counterValue: 1,
    datetime: new Date(datetime),
  };
}

async function actualCounterReport() {
  const people = await personalReport();
  // personalReport installs fake metrics; these regressions must use the real repository/facet/union.
  h.report.mockImplementation(generateDailyReport);
  h.provider.mockResolvedValue({
    model: model.id,
    choices: [{ message: { content: 'counter insights' } }],
    usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 10 } },
  });
  return people;
}

describe('real counter provenance and OpenAI response identity', () => {
  it('recomputes an erased zero-call fallback from current anonymous counters without restoring old text', async () => {
    const { alice, bob } = await actualCounterReport();
    await CounterLog.insertMany([
      { ...counterReportRow(alice, 'Person activity', '2026-12-02T12:00:00Z'), userName: 'erased-person-private-name' },
      { ...counterReportRow(bob, 'Person activity', '2026-12-02T12:00:00Z'), userName: 'remaining-person-name' },
    ]);
    h.formatDaily.mockImplementation((_brand, report) => JSON.stringify(report));
    h.model.mockRejectedValue(new Error('no model configured'));
    await run();
    const original = await activityInsightsReportRepository.read(key());
    expect(original?.result?.message).toContain('alice@example.test');
    expect(h.provider).not.toHaveBeenCalled();
    expect(await PlatformAttempt.countDocuments()).toBe(0);

    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(alice) },
      { $set: { 'deletion.purgeStartedAt': new Date() } }
    );
    await purgeActivityReportAdmissions(alice);
    await new SubjectErasureExecutor(accountDataSubject({ id: alice }), async () => {}, {
      CounterLog: infraHolders.CounterLog,
      ActivityInsightsReport: infraHolders.ActivityInsightsReport,
    }).run();
    expect(await activityInsightsReportRepository.read(key())).toBeNull();
    await run();

    const recomputed = await activityInsightsReportRepository.read(key());
    expect(recomputed).toMatchObject({ state: 'completed', subjectIds: [bob] });
    expect(recomputed?.result?.message).not.toContain('alice@example.test');
    expect(recomputed?.result?.message).not.toContain(alice);
    expect(recomputed?.result?.message).toContain('bob@example.test');
    expect(recomputed?.result?.message).not.toBe(original?.result?.message);
    expect(h.report).toHaveBeenCalledTimes(2);
    expect(h.slack).toHaveBeenCalledTimes(2);
    expect(h.provider).not.toHaveBeenCalled();
    expect(await UsageEvent.countDocuments()).toBe(0);
  });

  it('reports daily service counters without admitting service principals or the deleted placeholder', async () => {
    const { alice } = await actualCounterReport();
    await CounterLog.insertMany([
      counterReportRow(alice, 'Person activity', '2026-12-02T12:00:00Z'),
      counterReportRow('fleet-usage-export', 'Fleet export', '2026-12-02T12:00:00Z'),
      counterReportRow(DELETED_USER_ID, 'Deleted activity', '2026-12-02T12:00:00Z'),
    ]);
    expect(ACTIVITY_INSIGHTS_DELETED_SUBJECT_ID).toBe(DELETED_USER_ID);

    await run();
    await run();

    expect(h.report).toHaveBeenCalledOnce();
    expect(h.report).toHaveBeenCalledWith(
      { date: '2026-12-02' },
      expect.objectContaining({ db: { counterLogs: counterLogRepository } })
    );
    expect(h.formatDaily).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        metrics: expect.objectContaining({
          'Fleet export': expect.objectContaining({ weeklyTotal: 1 }),
          'Deleted activity': expect.objectContaining({ weeklyTotal: 1 }),
        }),
        logs: expect.arrayContaining([
          expect.objectContaining({ userId: 'fleet-usage-export', totalValue: 1 }),
          expect.objectContaining({ userId: DELETED_USER_ID, totalValue: 1 }),
        ]),
      })
    );
    expect(await activityInsightsReportRepository.read(key())).toMatchObject({
      state: 'completed',
      subjectsBound: true,
      subjectIds: [alice],
    });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('binds real weekly comparison subjects while preserving non-person comparison metrics', async () => {
    const { alice, bob } = await actualCounterReport();
    await CounterLog.insertMany([
      counterReportRow(alice, 'Person activity', '2026-12-02T12:00:00Z'),
      counterReportRow(bob, 'Comparison person', '2026-11-24T12:00:00Z'),
      counterReportRow('fleet-usage-export', 'Fleet comparison', '2026-11-24T12:00:00Z'),
    ]);
    const weeklyEvent = {
      reportType: 'weekly' as const,
      eventId: 'real-weekly-counter-provenance',
      scheduledAt: '2026-12-07T05:00:00Z',
    };
    const weeklyAccounting = createActivityInsightsAccounting(
      {
        executionId: weeklyEvent.eventId,
        reportType: 'weekly',
        startDate: '2026-11-30',
        endDate: '2026-12-06',
      },
      runtime()
    );
    const weeklyKey = `activity-insights-run:${weeklyAccounting.attribution.executionId}`;

    await handler(weeklyEvent, context);
    await handler(weeklyEvent, context);

    expect(h.report).toHaveBeenCalledOnce();
    expect(h.report).toHaveBeenCalledWith(
      { date: '2026-11-30', startDate: '2026-11-30', endDate: '2026-12-06' },
      expect.objectContaining({ db: { counterLogs: counterLogRepository } })
    );
    expect(h.formatWeekly).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        weekStart: '2026-11-30',
        weekEnd: '2026-12-06',
        metrics: expect.objectContaining({
          'Fleet comparison': expect.objectContaining({ weeklyTotal: 0, lastWeekTotal: 1, monthlyTotal: 1 }),
          'Comparison person': expect.objectContaining({ weeklyTotal: 0, lastWeekTotal: 1 }),
        }),
      })
    );
    expect(await activityInsightsReportRepository.read(weeklyKey)).toMatchObject({
      state: 'completed',
      subjectsBound: true,
      subjectIds: [alice, bob].sort(),
    });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it.each(['2026-12-02T12:00:00Z', '2026-11-25T12:00:00Z'])(
    'keeps a missing real person from %s subject to fail-closed admission',
    async datetime => {
      await actualCounterReport();
      const missingPerson = new mongoose.Types.ObjectId().toString();
      await CounterLog.create(counterReportRow(missingPerson, 'Missing person activity', datetime));
      expect(await User.findById(missingPerson).lean()).toBeNull();

      await expect(run()).rejects.toMatchObject({ reason: 'report_subject_unavailable' });

      expect(h.report).toHaveBeenCalledOnce();
      expect(h.model).not.toHaveBeenCalled();
      expect(h.provider).not.toHaveBeenCalled();
      expect(h.slack).not.toHaveBeenCalled();
      expect(await UsageEvent.countDocuments()).toBe(0);
      expect(await PlatformAttempt.countDocuments()).toBe(0);
    }
  );

  it('settles an alias response at the frozen requested identity and never repurchases on replay', async () => {
    const { alice } = await actualCounterReport();
    await CounterLog.create(counterReportRow(alice, 'Person activity', '2026-12-02T12:00:00Z'));
    h.model.mockResolvedValue({ modelInfo: { ...structuredClone(model), id: 'gpt-4o-mini' } });
    h.provider.mockResolvedValue({
      model: 'gpt-4o-mini-2024-07-18',
      choices: [{ message: { content: 'alias counter insights' } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 10 } },
    });

    await run();
    expect(h.provider).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gpt-4o-mini' }),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(await UsageEvent.findOne().lean()).toMatchObject({
      model: 'gpt-4o-mini',
      provider: ModelBackend.OpenAI,
      status: 'ok',
      providerInputTokens: 90,
      providerOutputTokens: 20,
      cachedInputTokens: 10,
      costUsd: expect.closeTo(0.000131, 10),
      creditsCharged: 0,
    });
    expect(await PlatformAttempt.findOne().lean()).toMatchObject({ state: 'recorded' });
    expect(await activityInsightsReportRepository.read(key())).toMatchObject({
      state: 'completed',
      subjectsBound: true,
      subjectIds: [alice],
      result: { hasInsights: true, hadProviderCall: true },
    });
    h.model.mockRejectedValue(new Error('completed redelivery must not read changed model configuration'));
    await run();
    expect(h.model).toHaveBeenCalledOnce();
    expect(h.report).toHaveBeenCalledOnce();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(await PlatformAttempt.countDocuments()).toBe(1);
  });
});

describe('durable activity report delivery boundary', () => {
  const replayFor = (kind: 'scheduled' | 'daily' | 'weekly'): (() => Promise<unknown>) => {
    if (kind === 'scheduled') return run;
    vi.stubEnv('REPORT_EXECUTION_ID', `delivery-boundary-${kind}`);
    vi.stubEnv('WEEK', '2026-48');
    const Generator = kind === 'daily' ? DailyInsightsGenerator : WeeklyInsightsGenerator;
    const generator = new Generator({ stage: 'production', date: '2026-12-02', apiKey: 'test-key' });
    return () => generator.run();
  };

  it.each(['scheduled', 'daily', 'weekly'] as const)(
    'does not repost %s Slack acceptance when final completion fails before its write',
    async kind => {
      const replay = replayFor(kind);
      const completionFailure = new Error('final completion unavailable');
      const replace = activityInsightsReportRepository.replaceOwned.bind(activityInsightsReportRepository);
      let failed = false;
      vi.spyOn(activityInsightsReportRepository, 'replaceOwned').mockImplementation(async (...args) => {
        if (!failed && args[2].state === 'completed') {
          failed = true;
          throw completionFailure;
        }
        return replace(...args);
      });

      await expect(replay()).rejects.toBe(completionFailure);
      expect(h.slack).toHaveBeenCalledOnce();
      const changedSettings = new Error('Accepted delivery must finalize without reading changed Slack settings');
      if (kind === 'scheduled') h.settings.mockRejectedValue(changedSettings);
      else vi.spyOn(adminSettingsRepository, 'getSettingsValue').mockRejectedValue(changedSettings);
      await replay();
      if (kind === 'scheduled') expect(h.settings).toHaveBeenCalledOnce();
      else expect(adminSettingsRepository.getSettingsValue).not.toHaveBeenCalled();
      // First assert the actual external effect, not just the new receipt field.
      expect(h.slack).toHaveBeenCalledOnce();
      expect(h.provider).toHaveBeenCalledOnce();
      expect(h.report).toHaveBeenCalledOnce();
      expect(await UsageEvent.countDocuments()).toBe(1);
      expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(1);
      expect(await ActivityInsightsReport.findOne().lean()).toMatchObject({ state: 'completed' });
    }
  );

  it.each(['scheduled', 'daily', 'weekly'] as const)(
    'does not repost %s after a fake accepted Slack side effect loses its acknowledgement',
    async kind => {
      const replay = replayFor(kind);
      const acknowledgementLost = new Error('Slack response lost after acceptance');
      let acceptedPosts = 0;
      h.slack.mockImplementationOnce(async () => {
        acceptedPosts += 1;
        throw acknowledgementLost;
      });
      await expect(replay()).rejects.toBe(acknowledgementLost);
      let replayError: unknown;
      try {
        await replay();
      } catch (error) {
        replayError = error;
      }
      // On original production this is two actual POST invocations, before receipt assertions.
      expect(h.slack).toHaveBeenCalledOnce();
      expect(acceptedPosts).toBe(1);
      expect(h.provider).toHaveBeenCalledOnce();
      expect(await UsageEvent.countDocuments()).toBe(1);
      expect(replayError).toMatchObject({ reason: 'manual_recovery_required' });
      expect(await ActivityInsightsReport.findOne().lean()).toMatchObject({ state: 'delivery_pending' });
    }
  );

  it('does not send when the durable pre-send claim fails before its write, and safely retries that no-send case', async () => {
    const failure = new Error('delivery claim not written');
    const replace = activityInsightsReportRepository.replaceOwned.bind(activityInsightsReportRepository);
    let failed = false;
    vi.spyOn(activityInsightsReportRepository, 'replaceOwned').mockImplementation(async (...args) => {
      if (!failed && String(args[2].state) === 'delivery_pending') {
        failed = true;
        throw failure;
      }
      return replace(...args);
    });
    await expect(run()).rejects.toBe(failure);
    expect(h.slack).not.toHaveBeenCalled();
    await run();
    expect(h.slack).toHaveBeenCalledOnce();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('does not send after an applied pre-send claim loses its acknowledgement, even after lease expiry', async () => {
    const failure = new Error('delivery claim acknowledgement lost');
    const replace = activityInsightsReportRepository.replaceOwned.bind(activityInsightsReportRepository);
    let lost = false;
    vi.spyOn(activityInsightsReportRepository, 'replaceOwned').mockImplementation(async (...args) => {
      const changed = await replace(...args);
      if (!lost && String(args[2].state) === 'delivery_pending') {
        lost = true;
        throw failure;
      }
      return changed;
    });
    await expect(run()).rejects.toBe(failure);
    expect(h.slack).not.toHaveBeenCalled();
    await ActivityInsightsReport.updateOne({ key: key() }, { $set: { leaseExpiresAt: Date.now() - 1 } });
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.slack).not.toHaveBeenCalled();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('recognizes an applied accepted-delivery write with a lost acknowledgement and only finalizes on replay', async () => {
    const failure = new Error('accepted-delivery acknowledgement lost');
    const replace = activityInsightsReportRepository.replaceOwned.bind(activityInsightsReportRepository);
    let lost = false;
    vi.spyOn(activityInsightsReportRepository, 'replaceOwned').mockImplementation(async (...args) => {
      const changed = await replace(...args);
      if (!lost && String(args[2].state) === 'delivery_accepted') {
        lost = true;
        throw failure;
      }
      return changed;
    });
    await expect(run()).rejects.toBe(failure);
    await run();
    expect(h.slack).toHaveBeenCalledOnce();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(await ActivityInsightsReport.findOne().lean()).toMatchObject({ state: 'completed' });
  });

  it('preserves a fatal financial error after acceptance and retries only finalization', async () => {
    const financialFailure = new PlatformCompletionAccountingError('settlement_failed');
    h.slack.mockImplementationOnce(async () => {
      vi.spyOn(platformAttemptRepository, 'get').mockRejectedValueOnce(financialFailure);
      return { ok: true, status: 200 };
    });
    await expect(run()).rejects.toBe(financialFailure);
    expect(h.slack).toHaveBeenCalledOnce();
    expect(await activityInsightsReportRepository.read(key())).toMatchObject({ state: 'delivery_accepted' });
    await run();
    expect(h.slack).toHaveBeenCalledOnce();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(await ActivityInsightsReport.findOne().lean()).toMatchObject({ state: 'completed' });
  });

  it('erases accepted report data without recreating its artifact or replaying its recorded paid work', async () => {
    const { bob } = await personalReport();
    const completionFailure = new Error('completion before erasure unavailable');
    const replace = activityInsightsReportRepository.replaceOwned.bind(activityInsightsReportRepository);
    let failed = false;
    vi.spyOn(activityInsightsReportRepository, 'replaceOwned').mockImplementation(async (...args) => {
      if (!failed && args[2].state === 'completed') {
        failed = true;
        throw completionFailure;
      }
      return replace(...args);
    });
    await expect(run()).rejects.toBe(completionFailure);
    expect(await activityInsightsReportRepository.read(key())).toMatchObject({ state: 'delivery_accepted' });
    await eraseReportSubject(bob);
    expect(await ActivityInsightsReport.countDocuments()).toBe(0);
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.slack).toHaveBeenCalledOnce();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.report).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(await ActivityInsightsReport.countDocuments()).toBe(0);
    expect(await Cache.countDocuments()).toBe(0);
  });

  it.each(['delivery_pending', 'delivery_accepted'] as const)(
    'preserves %s when a fresh claim loses to an existing receipt',
    async state => {
      const owned = await ActivityInsightsRun.acquire(intent, runtime());
      await owned.bindSubjects([]);
      await owned.saveFallback({ message: 'base report', displayDate: '2026-12-02', hasInsights: false });
      const stored = await activityInsightsReportRepository.read(key());
      if (!stored) throw new Error('Expected the existing report fixture');
      expect(await activityInsightsReportRepository.replaceOwned(key(), stored.ownerToken, { ...stored, state })).toBe(
        true
      );
      vi.spyOn(activityInsightsReportRepository, 'read').mockResolvedValueOnce(null);
      if (state === 'delivery_pending') {
        await expect(ActivityInsightsRun.acquire(intent, runtime())).rejects.toMatchObject({
          reason: 'manual_recovery_required',
        });
        expect(await activityInsightsReportRepository.read(key())).toMatchObject({ state });
      } else {
        const recovered = await ActivityInsightsRun.acquire(intent, runtime());
        expect(recovered.completed).toBe(true);
        expect(await activityInsightsReportRepository.read(key())).toMatchObject({ state: 'completed' });
      }
      expect(h.provider).not.toHaveBeenCalled();
      expect(h.slack).not.toHaveBeenCalled();
      expect(await UsageEvent.countDocuments()).toBe(0);
    }
  );
});
