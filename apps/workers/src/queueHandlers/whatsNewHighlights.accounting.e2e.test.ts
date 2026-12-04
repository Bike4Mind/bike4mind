import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  Cache,
  PlatformAttempt,
  UsageEvent,
  cacheRepository,
  usageEventRepository,
  platformAttemptRepository,
} from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import type { ICompletionBackend } from '@bike4mind/llm-adapters';
import { ChatModels, ModelBackend } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  provider: vi.fn(),
  settings: vi.fn(),
  slack: vi.fn(),
  notices: vi.fn(),
  notes: vi.fn(),
  metrics: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/whatsNew/releaseNoteHighlights', async original => ({
  ...(await original<typeof import('@bike4mind/server-utils/whatsNew/releaseNoteHighlights')>()),
  loadHighlightsReleaseNotes: h.notes,
}));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({ emitModalGenerationMetrics: h.metrics }));
vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({ decryptToken: () => 'test-token' }));
vi.mock('@bike4mind/utils', async original => ({
  ...(await original<typeof import('@bike4mind/utils')>()),
  getSettingsByNames: async () => ({}),
}));
vi.mock('@bike4mind/database', async original => ({
  ...(await original<typeof import('@bike4mind/database')>()),
  AdminSettings: {
    findOne: async () => ({ settingValue: { attachMarkdownFile: false } }),
    findOneAndUpdate: h.settings,
  },
  slackDevWorkspaceRepository: { findBySlackTeamIdWithToken: async () => ({ slackBotToken: 'test-token' }) },
}));
vi.mock('@bike4mind/services', async original => ({
  ...(await original<typeof import('@bike4mind/services')>()),
  apiKeyService: {
    getEffectiveLLMApiKeys: async () => ({ anthropic: 'test-key' }),
    sharedAdminKeyProviders: () => undefined,
    userKeyProviders: () => new Set<never>(),
  },
}));
vi.mock('@bike4mind/llm-adapters', async original => ({
  ...(await original<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: async () => [
    {
      id: ChatModels.GPT6_LUNA,
      name: 'Highlights model',
      type: 'text',
      backend: ModelBackend.Anthropic,
      contextWindow: 10000,
      pricing: { 10000: { input: 1e-6, output: 2e-6 } },
    },
  ],
  getLlmByModel: () => ({ complete: h.provider }),
}));
import { runHighlightsJob } from './whatsNewHighlights';
import { createHighlightsAccounting, HighlightsRun, HIGHLIGHTS_CALL_KEY } from './whatsNewHighlights.accounting';
import { createPlatformProviderCallId } from '@bike4mind/services';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
const payload = {
  correlationId: 'same-request',
  environment: 'dev' as const,
  startDate: '2026-11-24',
  endDate: '2026-12-01',
  slackChannelId: 'channel',
  slackTeamId: 'team',
};
const runtime = () => ({ stage: 'test', deadlineAt: Date.now() + 300_000 });
const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), updateMetadata: vi.fn() };
const run = (p = payload) => runHighlightsJob(p, logger as never, runtime());
const execution = createHighlightsAccounting(payload, runtime()).attribution.executionId;
const key = `highlights-run:${execution}`;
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
  h.settings.mockReset().mockResolvedValue({});
  h.notes.mockReset().mockResolvedValue({
    kind: 'ok',
    entries: [
      {
        _id: 'note',
        title: 'Update',
        subtitle: 'New feature',
        description: 'Feature details',
        createdAt: new Date('2026-12-01'),
      },
    ],
  });
  h.notices.mockReset().mockResolvedValue({ ok: true });
  h.metrics.mockReset().mockResolvedValue(undefined);
  h.slack.mockReset().mockResolvedValue({ ok: true, ts: '1.2', channel: 'channel' });
  h.provider.mockReset().mockImplementation(async (...args: Parameters<ICompletionBackend['complete']>) => {
    await args[3](['Highlights content'], { inputTokens: 10, outputTokens: 4 });
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, options) => ({
      json: JSON.parse(options?.body as string).text === 'Highlights needs manual recovery' ? h.notices : h.slack,
    }))
  );
  await Promise.all([Cache.deleteMany({}), PlatformAttempt.deleteMany({}), UsageEvent.deleteMany({})]);
});
afterAll(() => vi.unstubAllGlobals());

describe('highlights native receipt and accounting recovery', () => {
  it('records actual platform usage with no actor or credit charge before delivery', async () => {
    h.slack.mockImplementationOnce(async () => {
      expect(await UsageEvent.countDocuments()).toBe(1);
      expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(1);
      return { ok: true };
    });
    await run();
    const row = await UsageEvent.findOne().lean();
    expect(row).toMatchObject({
      source: 'system',
      creditsCharged: 0,
      providerInputTokens: 10,
      providerOutputTokens: 4,
      attribution: { operation: 'release_highlights', environment: 'test' },
    });
    expect(row).not.toHaveProperty('userId');
    expect(row).not.toHaveProperty('ownerId');
    expect(row!.costUsd).toBeGreaterThan(0);
    expect(await cacheRepository.readDedup(key)).toMatchObject({
      state: 'completed',
      result: { text: 'Highlights content' },
    });
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
  });

  it('recovers a failed ledger write and delivers the saved output without another inference', async () => {
    vi.spyOn(usageEventRepository, 'recordPlatform').mockRejectedValueOnce(new Error('ledger temporarily unavailable'));
    await expect(run()).rejects.toMatchObject({ reason: 'settlement_failed' });
    expect(await PlatformAttempt.countDocuments({ state: 'usage_known' })).toBe(1);
    expect(h.slack).not.toHaveBeenCalled();
    expect(await cacheRepository.readDedup(key)).toMatchObject({
      state: 'retryable',
      result: { text: 'Highlights content' },
    });
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('retries Slack failure from the per-job result even if global settings changed', async () => {
    h.slack.mockRejectedValueOnce(new Error('temporary Slack failure'));
    await expect(run()).rejects.toThrow('temporary Slack failure');
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledTimes(2);
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('retries a settings-write failure without buying another generation', async () => {
    h.settings.mockRejectedValueOnce(new Error('temporary settings failure'));
    await expect(run()).rejects.toThrow('temporary settings failure');
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledTimes(2);
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('does not hand generated output to a concurrent delivery while its owner is settling', async () => {
    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>(resolve => {
      entered = resolve;
    });
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const record = usageEventRepository.recordPlatform.bind(usageEventRepository);
    vi.spyOn(usageEventRepository, 'recordPlatform').mockImplementationOnce(async fact => {
      entered();
      await held;
      return record(fact);
    });
    const first = run();
    await enteredPromise;
    await expect(run()).rejects.toMatchObject({ reason: 'execution_in_progress' });
    expect(h.slack).not.toHaveBeenCalled();
    release();
    await first;
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
  });

  it('keeps uncertain usage fenced after its lease and never creates a replacement paid call', async () => {
    h.provider.mockImplementationOnce(async (...args: Parameters<ICompletionBackend['complete']>) => {
      await args[3](['No usage attached']);
    });
    await expect(run()).rejects.toMatchObject({ reason: 'provider_usage_unresolved' });
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).not.toHaveBeenCalled();
    expect(await PlatformAttempt.countDocuments({ state: 'unresolved' })).toBe(1);
    expect(h.notices).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(0);
  });

  it.each([
    { inputTokens: -1, outputTokens: 4 },
    { inputTokens: 1.5, outputTokens: 4 },
    {
      inputTokens: 10,
      outputTokens: 4,
      turnUsage: [
        { inputTokens: 2, outputTokens: 2 },
        { inputTokens: 8, outputTokens: 2 },
      ],
    },
  ])('persists invalid or multi-turn usage as unresolved without delivering', async usage => {
    h.provider.mockImplementationOnce(async (...args: Parameters<ICompletionBackend['complete']>) => {
      await args[3](['Content'], usage);
    });
    await expect(run()).rejects.toMatchObject({ reason: 'invalid_provider_usage' });
    expect(h.slack).not.toHaveBeenCalled();
    expect(await PlatformAttempt.countDocuments({ state: 'unresolved' })).toBe(1);
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
  });

  it('binds correlation identity to the original intent without changing account environment from payload', async () => {
    await run();
    await expect(run({ ...payload, startDate: '2026-11-01' })).rejects.toMatchObject({
      reason: 'execution_identity_conflict',
    });
    expect(h.provider).toHaveBeenCalledOnce();
    expect((await UsageEvent.findOne().lean())?.attribution?.environment).toBe('test');
  });

  it('rejects missing execution identity before provider calls', async () => {
    await expect(run({ ...payload, correlationId: '' })).rejects.toThrow();
    expect(h.provider).not.toHaveBeenCalled();
  });

  it('recovers a lost initial claim acknowledgment after the hard-stop lease', async () => {
    const claim = cacheRepository.claimDedup.bind(cacheRepository);
    vi.spyOn(cacheRepository, 'claimDedup').mockImplementationOnce(async (...args) => {
      await claim(...args);
      throw new Error('claim acknowledgment lost');
    });
    await expect(run()).rejects.toThrow('claim acknowledgment lost');
    await expect(run()).rejects.toMatchObject({ reason: 'execution_in_progress' });
    await Cache.updateOne({ key }, { $set: { 'result.leaseExpiresAt': Date.now() - 1 } });
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
  });

  it('retains a generated receipt after a lost result-write acknowledgment and resumes only after the lease', async () => {
    const update = cacheRepository.casUpdateDedup.bind(cacheRepository);
    vi.spyOn(cacheRepository, 'casUpdateDedup').mockImplementationOnce(async (...args) => {
      await update(...args);
      throw new Error('result acknowledgment lost');
    });
    await expect(run()).rejects.toThrow('result acknowledgment lost');
    expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(1);
    expect(h.slack).not.toHaveBeenCalled();
    await expect(run()).rejects.toMatchObject({ reason: 'execution_in_progress' });
    await Cache.updateOne({ key }, { $set: { 'result.leaseExpiresAt': Date.now() - 1 } });
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
  });

  it('does not reopen a completed receipt after a lost completion acknowledgment', async () => {
    const update = cacheRepository.casUpdateDedup.bind(cacheRepository);
    vi.spyOn(cacheRepository, 'casUpdateDedup').mockImplementation(async (...args) => {
      const result = await update(...args);
      if (args[3].state === 'completed') throw new Error('completion acknowledgment lost');
      return result;
    });
    await expect(run()).rejects.toThrow('completion acknowledgment lost');
    expect(await cacheRepository.readDedup(key)).toMatchObject({ state: 'completed' });
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
  });

  it('keeps old owners from changing a reclaimed lease', async () => {
    const first = await HighlightsRun.acquire(payload, runtime());
    await Cache.updateOne({ key }, { $set: { 'result.leaseExpiresAt': Date.now() - 1 } });
    const second = await HighlightsRun.acquire(payload, runtime());
    await expect(first.complete()).rejects.toMatchObject({ reason: 'execution_claim_lost' });
    await first.retryable();
    await second.complete();
    expect(await cacheRepository.readDedup(key)).toMatchObject({ state: 'completed' });
  });

  it('keeps paid work fenced after receipt expiry instead of treating it as a fresh job', async () => {
    await run();
    await Cache.updateOne({ key }, { $set: { expiresAt: new Date(Date.now() - 1) } });
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledOnce();
  });

  it('can replay a known successful attempt but never invents an output receipt', async () => {
    await run();
    await Cache.deleteMany({});
    const callId = createPlatformProviderCallId(
      createHighlightsAccounting(payload, runtime()).attribution,
      HIGHLIGHTS_CALL_KEY
    );
    expect(await PlatformAttempt.findOne({ providerCallId: callId })).toMatchObject({ state: 'recorded' });
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
  });
  it('records valid zero-token usage as a zero-credit receipt rather than treating it as missing', async () => {
    h.provider.mockImplementationOnce(async (...args: Parameters<ICompletionBackend['complete']>) => {
      await args[3](['Cached highlights'], { inputTokens: 0, outputTokens: 0 });
    });
    await run();
    expect(await UsageEvent.findOne().lean()).toMatchObject({
      providerInputTokens: 0,
      providerOutputTokens: 0,
      costUsd: 0,
      creditsCharged: 0,
      status: 'ok',
    });
    expect(h.slack).toHaveBeenCalledOnce();
  });

  it('records refusal usage and never publishes or replaces the refused result', async () => {
    h.provider.mockImplementationOnce(async (...args: Parameters<ICompletionBackend['complete']>) => {
      await args[3]([], { inputTokens: 10, outputTokens: 0, stopReason: 'refusal' });
    });
    await expect(run()).rejects.toThrow('refused');
    expect(await UsageEvent.findOne().lean()).toMatchObject({
      providerInputTokens: 10,
      providerOutputTokens: 0,
      status: 'error',
    });
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).not.toHaveBeenCalled();
  });

  it('records the final cumulative usage rather than an earlier provider snapshot', async () => {
    h.provider.mockImplementationOnce(async (...args: Parameters<ICompletionBackend['complete']>) => {
      await args[3](['First '], { inputTokens: 100, outputTokens: 1 });
      await args[3](['second'], { inputTokens: 10, outputTokens: 4 });
    });
    await run();
    expect(await UsageEvent.findOne().lean()).toMatchObject({ providerInputTokens: 10, providerOutputTokens: 4 });
  });

  it('does not dispatch when the actual invocation lacks its accounting reserve', async () => {
    await expect(
      runHighlightsJob(payload, logger as never, { stage: 'test', deadlineAt: Date.now() + 14000 })
    ).rejects.toMatchObject({ reason: 'deadline_exhausted' });
    expect(h.provider).not.toHaveBeenCalled();
    expect(await UsageEvent.countDocuments()).toBe(0);
  });
  it('does not acknowledge an output write rejected without an Error value', async () => {
    vi.spyOn(cacheRepository, 'casUpdateDedup').mockRejectedValueOnce(undefined);
    await expect(run()).rejects.toBeUndefined();
    expect(h.slack).not.toHaveBeenCalled();
    expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(1);
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
  });
  const seedRegistered = async (generation = 0) => {
    const context = createHighlightsAccounting(payload, runtime());
    const callKey = generation === 0 ? HIGHLIGHTS_CALL_KEY : `${HIGHLIGHTS_CALL_KEY}:${generation}`;
    const providerCallId = createPlatformProviderCallId(context.attribution, callKey);
    await platformAttemptRepository.register({
      providerCallId,
      attribution: context.attribution,
      provider: 'anthropic',
      model: ChatModels.GPT6_LUNA,
      leaseExpiresAt: new Date(Date.now() - 1000),
    });
    return providerCallId;
  };

  it('advances an expired registered-only attempt after joined failure and dispatches exactly once', async () => {
    const initial = await HighlightsRun.acquire(payload, runtime());
    await seedRegistered();
    await initial.retryable();
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(await PlatformAttempt.countDocuments()).toBe(2);
    expect(await cacheRepository.readDedup(key)).toMatchObject({ admissionGeneration: 1, state: 'completed' });
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    await Cache.updateOne({ key }, { $set: { expiresAt: new Date(Date.now() - 1) } });
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
  });

  it('does not advance expired registered intent while its original invocation is still live', async () => {
    await HighlightsRun.acquire(payload, runtime());
    await seedRegistered();
    await expect(run()).rejects.toMatchObject({ reason: 'execution_in_progress' });
    expect(h.provider).not.toHaveBeenCalled();
    expect(await cacheRepository.readDedup(key)).toMatchObject({ admissionGeneration: 0 });
    expect(await PlatformAttempt.countDocuments()).toBe(1);
  });

  it('lets only one concurrent registered-only retry own and dispatch the new generation', async () => {
    const initial = await HighlightsRun.acquire(payload, runtime());
    await seedRegistered();
    await initial.retryable();
    const results = await Promise.allSettled([run(), run()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(await PlatformAttempt.countDocuments()).toBe(2);
  });

  it('does not create a fourth physical admission generation', async () => {
    const initial = await HighlightsRun.acquire(payload, runtime());
    await Promise.all([seedRegistered(0), seedRegistered(1), seedRegistered(2)]);
    await initial.retryable();
    await Cache.updateOne({ key }, { $set: { 'result.admissionGeneration': 2 } });
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).not.toHaveBeenCalled();
    expect(await PlatformAttempt.countDocuments()).toBe(3);
  });

  it('does not ignore an unexpected future attempt when reclaiming registered-only work', async () => {
    const initial = await HighlightsRun.acquire(payload, runtime());
    await Promise.all([seedRegistered(0), seedRegistered(1)]);
    await initial.retryable();
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).not.toHaveBeenCalled();
  });

  it('does not advance registration that carries evidence of dispatch', async () => {
    const initial = await HighlightsRun.acquire(payload, runtime());
    const providerCallId = await seedRegistered();
    await initial.retryable();
    await PlatformAttempt.collection.updateOne(
      { providerCallId },
      { $set: { dispatchedAt: new Date(Date.now() - 2000) } }
    );
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).not.toHaveBeenCalled();
  });

  it('fails closed when the registered-only ledger absence cannot be proven', async () => {
    const initial = await HighlightsRun.acquire(payload, runtime());
    await seedRegistered();
    await initial.retryable();
    vi.spyOn(usageEventRepository, 'findPlatformCall').mockRejectedValueOnce(new Error('ledger lookup unavailable'));
    await expect(run()).rejects.toThrow('ledger lookup unavailable');
    expect(h.provider).not.toHaveBeenCalled();
  });

  it('persists the new generation before dispatch and recovers a lost generation acknowledgment', async () => {
    const initial = await HighlightsRun.acquire(payload, runtime());
    await seedRegistered();
    await initial.retryable();
    const update = cacheRepository.casUpdateDedup.bind(cacheRepository);
    let rejected = false;
    vi.spyOn(cacheRepository, 'casUpdateDedup').mockImplementation(async (...args) => {
      const result = await update(...args);
      if (!rejected && args[3].admissionGeneration === 1) {
        rejected = true;
        throw new Error('generation acknowledgment lost');
      }
      return result;
    });
    await expect(run()).rejects.toThrow('generation acknowledgment lost');
    expect(h.provider).not.toHaveBeenCalled();
    expect(await cacheRepository.readDedup(key)).toMatchObject({ admissionGeneration: 1 });
    await expect(run()).rejects.toMatchObject({ reason: 'execution_in_progress' });
    await Cache.updateOne({ key }, { $set: { 'result.leaseExpiresAt': Date.now() - 1 } });
    await run();
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
  });
  it.each([
    [{ kind: 'disabled' }, 'skipped'],
    [{ kind: 'ok', entries: [] }, 'no_modals'],
  ])('delivers saved paid output without re-querying changed %s inputs', async (notes, _status) => {
    vi.spyOn(usageEventRepository, 'recordPlatform').mockRejectedValueOnce(new Error('temporary ledger failure'));
    await expect(run()).rejects.toMatchObject({ reason: 'settlement_failed' });
    expect(h.slack).not.toHaveBeenCalled();
    h.notes.mockResolvedValueOnce(notes);
    await run();
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.settings).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ $set: expect.objectContaining({ 'settingValue.lastStatus': 'success' }) }),
      expect.anything()
    );
    const requestBody = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string);
    expect(requestBody.text).toContain('Highlights content');
    expect(h.notes).toHaveBeenCalledTimes(1);
    expect(await cacheRepository.readDedup(key)).toMatchObject({ state: 'completed' });
  });
  it.each([false, true])(
    'joins slow output persistence outside the provider deadline (ledger failure: %s)',
    async ledgerFailure => {
      const schedule = globalThis.setTimeout.bind(globalThis);
      // Accelerate only the provider deadline; keep Mongo's timers real.
      vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler, delay, ...args) =>
        schedule(handler, delay !== undefined && delay >= 119000 && delay <= 120000 ? 5 : delay, ...args)
      );
      const update = cacheRepository.casUpdateDedup.bind(cacheRepository);
      let held = false;
      vi.spyOn(cacheRepository, 'casUpdateDedup').mockImplementation(async (...args) => {
        if (!held && args[3].result && args[3].state === 'running') {
          held = true;
          await new Promise<void>(resolve => schedule(resolve, 30));
        }
        return update(...args);
      });
      if (ledgerFailure) {
        vi.spyOn(usageEventRepository, 'recordPlatform').mockRejectedValueOnce(new Error('temporary ledger failure'));
        await expect(run()).rejects.toMatchObject({ reason: 'settlement_failed' });
        expect(await cacheRepository.readDedup(key)).toMatchObject({
          state: 'retryable',
          result: { text: 'Highlights content' },
        });
        expect(h.slack).not.toHaveBeenCalled();
        await run();
      } else {
        await run();
      }
      expect(held).toBe(true);
      expect(h.provider).toHaveBeenCalledOnce();
      expect(h.slack).toHaveBeenCalledOnce();
      expect(await UsageEvent.findOne().lean()).toMatchObject({
        status: 'ok',
        providerInputTokens: 10,
        providerOutputTokens: 4,
      });
      expect(await cacheRepository.readDedup(key)).toMatchObject({ state: 'completed' });
    }
  );

  it('preserves the financial error when output persistence also fails', async () => {
    vi.spyOn(usageEventRepository, 'recordPlatform').mockRejectedValueOnce(new Error('ledger failure'));
    vi.spyOn(cacheRepository, 'casUpdateDedup').mockRejectedValueOnce(new Error('output receipt failure'));
    await expect(run()).rejects.toMatchObject({ reason: 'settlement_failed' });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).not.toHaveBeenCalled();
    expect(await PlatformAttempt.countDocuments({ state: 'usage_known' })).toBe(1);
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
  });
  it('does not retain partial text from a provider error as reusable output', async () => {
    h.provider.mockImplementationOnce(async (...args: Parameters<ICompletionBackend['complete']>) => {
      await args[3](['Partial content'], { inputTokens: 10, outputTokens: 1 });
      throw new Error('provider failed after partial output');
    });
    await expect(run()).rejects.toThrow('provider failed after partial output');
    expect(await UsageEvent.findOne().lean()).toMatchObject({
      status: 'error',
      providerInputTokens: 10,
      providerOutputTokens: 1,
    });
    expect(await cacheRepository.readDedup(key)).not.toHaveProperty('result');
    expect(h.slack).not.toHaveBeenCalled();
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
  });
});

describe('highlights recovery notices', () => {
  it.each([429, 503, 'network'])(
    'reports uncertain %s failure once per job without inventing free usage',
    async status => {
      const failure = Object.assign(new Error('provider temporarily unavailable'), { status });
      h.provider.mockRejectedValueOnce(failure);
      await expect(run()).rejects.toMatchObject({ reason: 'provider_usage_unresolved', cause: failure });
      await Promise.allSettled([run(), run()]);
      expect(h.provider).toHaveBeenCalledOnce();
      expect(h.notices).toHaveBeenCalledOnce();
      expect(h.slack).not.toHaveBeenCalled();
      expect(await UsageEvent.countDocuments()).toBe(0);
      expect(await PlatformAttempt.countDocuments({ state: 'unresolved' })).toBe(1);
      expect(h.settings).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          $set: expect.objectContaining({ 'settingValue.lastStatus': 'failed' }),
        }),
        expect.anything()
      );
      expect(h.metrics).toHaveBeenCalledWith([expect.objectContaining({ name: 'HighlightsFailure' })]);
      const notice = vi
        .mocked(fetch)
        .mock.calls.find(
          ([, options]) => JSON.parse(options?.body as string).text === 'Highlights needs manual recovery'
        );
      expect(notice?.[1]?.body).toContain('Run now creates a new request');
      expect(notice?.[1]?.body).toContain('original accounting record still needs reconciliation');
    }
  );

  it('keeps the original accounting error and still tries a notice when status and metrics both fail', async () => {
    h.settings.mockRejectedValue(new Error('settings unavailable'));
    h.metrics.mockRejectedValue(new Error('metrics unavailable'));
    h.provider.mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(run()).rejects.toMatchObject({ reason: 'provider_usage_unresolved' });
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.settings).toHaveBeenCalled();
    expect(h.metrics).toHaveBeenCalled();
    expect(h.notices).toHaveBeenCalledOnce();
    expect(h.provider).toHaveBeenCalledOnce();
  });

  it('does not repeat a best-effort notice whose Slack acknowledgment failed', async () => {
    h.notices.mockRejectedValueOnce(new Error('notice response lost'));
    h.provider.mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(run()).rejects.toMatchObject({ reason: 'provider_usage_unresolved' });
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.notices).toHaveBeenCalledOnce();
    expect(h.slack).not.toHaveBeenCalled();
  });
});
