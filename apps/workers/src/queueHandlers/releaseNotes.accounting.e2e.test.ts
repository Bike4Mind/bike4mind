import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  Cache,
  PlatformAttempt,
  ReleaseNote,
  UsageEvent,
  cacheRepository,
  platformAttemptRepository,
  releaseNoteRepository,
  usageEventRepository,
} from '@bike4mind/database';
import { ChatModels, ModelBackend, ReleaseNotesJobPayloadSchema, platformAccountingPayload } from '@bike4mind/common';
import { SafetyRefusalError, type ICompletionBackend } from '@bike4mind/llm-adapters';
import { createPlatformProviderCallId, PlatformCompletionAccountingError } from '@bike4mind/services';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

const h = vi.hoisted(() => ({ provider: vi.fn(), settings: vi.fn(), slack: vi.fn(), metrics: vi.fn() }));
vi.mock('@bike4mind/utils', async original => ({
  ...(await original<typeof import('@bike4mind/utils')>()),
  getSettingsByNames: h.settings,
}));
vi.mock('@bike4mind/database', async original => ({
  ...(await original<typeof import('@bike4mind/database')>()),
  slackDevWorkspaceRepository: { findBySlackTeamIdWithToken: async () => ({ slackBotToken: 'test-token' }) },
}));
vi.mock('@bike4mind/services', async original => ({
  ...(await original<typeof import('@bike4mind/services')>()),
  apiKeyService: {
    getEffectiveLLMApiKeys: async () => ({ openai: 'test-key' }),
    sharedAdminKeyProviders: () => undefined,
    userKeyProviders: () => new Set(),
  },
}));
vi.mock('@bike4mind/llm-adapters', async original => ({
  ...(await original<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: async () => [
    {
      id: ChatModels.GPT6_LUNA,
      name: 'Release model',
      type: 'text',
      backend: ModelBackend.OpenAI,
      contextWindow: 10000,
      pricing: { 10000: { input: 1e-6, output: 2e-6 } },
    },
  ],
  getLlmByModel: () => ({ complete: h.provider }),
}));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({ emitModalGenerationMetrics: h.metrics }));
vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({ decryptToken: () => 'test-token' }));
import { runReleaseNotesJob } from './releaseNotes';
import { ReleaseNotesRun } from './releaseNotes/accounting';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
const payload = ReleaseNotesJobPayloadSchema.parse({
  kind: 'release-notes',
  schemaVersion: 1,
  generationId: 'generation-one',
  releaseTag: 'v1.2.3.4',
  deployedSha: 'abc',
  deployedAt: '2026-01-01T00:00:00Z',
  releaseUrl: 'https://example.com/releases/v1',
  previousTag: null,
  prs: [{ number: 1, title: 'feat: save search filters', labels: [], excerpt: 'Save search filters for later.' }],
});
const enabled = {
  enabled: true,
  modelId: ChatModels.GPT6_LUNA,
  embargoHours: 12,
  denylist: [],
  slackTeamId: 'team',
  slackChannelId: 'channel',
};
const logger = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
const runtime = () => ({ stage: 'test', deadlineAt: Date.now() + 300_000 });
const run = (p = payload) => runReleaseNotesJob(p, logger as never, runtime());
const hash = (x: unknown) => createHash('sha256').update(platformAccountingPayload(x)).digest('hex');
const key = `release-notes-run:${hash(['test', payload.generationId])}`;
const triage = (numbers = [1]) =>
  JSON.stringify({ entries: numbers.map(number => ({ number, customerFacing: true, note: 'Saved search filters.' })) });
const editorial = (headline = 'Saved search filters') =>
  JSON.stringify({
    headline,
    summary: 'Save filters for later.',
    items: [{ category: 'new', text: 'Save search filters for later.', importance: 1, sourcePrs: [1] }],
  });
const model = {
  id: ChatModels.GPT6_LUNA,
  name: 'Release model',
  type: 'text',
  backend: ModelBackend.OpenAI,
  contextWindow: 10000,
  pricing: { 10000: { input: 1e-6, output: 2e-6 } },
};
let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri());
  await Promise.all([Cache.init(), PlatformAttempt.init(), ReleaseNote.init(), UsageEvent.init()]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  vi.restoreAllMocks();
  h.settings.mockReset().mockResolvedValue({ releaseNotesConfig: JSON.stringify(enabled) });
  h.slack.mockReset().mockResolvedValue({ ok: true });
  h.metrics.mockReset().mockResolvedValue(undefined);
  h.provider.mockReset().mockImplementation(async (...args: Parameters<ICompletionBackend['complete']>) => {
    const prompt = String(args[1][0].content);
    await args[3]([prompt.includes('You triage') ? triage() : editorial()], { inputTokens: 10, outputTokens: 4 });
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ json: h.slack }))
  );
  await Promise.all([
    Cache.deleteMany({}),
    PlatformAttempt.deleteMany({}),
    ReleaseNote.deleteMany({}),
    UsageEvent.deleteMany({}),
  ]);
});

describe('release-note native financial and business replay', () => {
  it('records actual zero-credit usage before publication and replays without another inference', async () => {
    h.slack.mockImplementationOnce(async () => {
      expect(await UsageEvent.countDocuments()).toBe(2);
      return { ok: true };
    });
    await run();
    await run();
    expect(h.provider).toHaveBeenCalledTimes(2);
    expect(h.slack).toHaveBeenCalledOnce();
    expect(await ReleaseNote.countDocuments()).toBe(1);
    const rows = await UsageEvent.find().lean();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        source: 'system',
        creditsCharged: 0,
        providerInputTokens: 10,
        providerOutputTokens: 4,
        attribution: { operation: 'release_note_generation', environment: 'test' },
      });
      expect(row).not.toHaveProperty('userId');
      expect(row).not.toHaveProperty('ownerId');
    }
    expect(await cacheRepository.readDedup(key)).toMatchObject({ state: 'completed' });
  });

  it('recovers a known-usage ledger failure and completes later phases without repeating the paid phase', async () => {
    vi.spyOn(usageEventRepository, 'recordPlatform').mockRejectedValueOnce(new Error('ledger unavailable'));
    await expect(run()).rejects.toMatchObject({ reason: 'settlement_failed' });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).not.toHaveBeenCalled();
    expect(await PlatformAttempt.countDocuments({ state: 'usage_known' })).toBe(1);
    await run();
    expect(h.provider).toHaveBeenCalledTimes(2);
    expect(h.slack).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(2);
  });

  it('retries an ordinary publication failure from the finalized result', async () => {
    vi.spyOn(releaseNoteRepository, 'upsertGenerated').mockRejectedValueOnce(new Error('note store unavailable'));
    await expect(run()).rejects.toThrow('note store unavailable');
    expect(h.provider).toHaveBeenCalledTimes(2);
    expect(h.slack).not.toHaveBeenCalled();
    await run();
    expect(h.provider).toHaveBeenCalledTimes(2);
    expect(h.slack).toHaveBeenCalledOnce();
    expect(await ReleaseNote.countDocuments()).toBe(1);
  });

  it('flushes known usage before a disabled-job skip without forcing publication', async () => {
    vi.spyOn(usageEventRepository, 'recordPlatform').mockRejectedValueOnce(new Error('ledger unavailable'));
    await expect(run()).rejects.toMatchObject({ reason: 'settlement_failed' });
    h.settings.mockResolvedValue({ releaseNotesConfig: JSON.stringify({ ...enabled, enabled: false }) });
    await run();
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await ReleaseNote.countDocuments()).toBe(0);
    expect(h.slack).not.toHaveBeenCalled();
  });

  it('flushes known usage before preserving a human edit', async () => {
    vi.spyOn(usageEventRepository, 'recordPlatform').mockRejectedValueOnce(new Error('ledger unavailable'));
    await expect(run()).rejects.toMatchObject({ reason: 'settlement_failed' });
    await ReleaseNote.create({
      releaseTag: payload.releaseTag,
      deployedSha: payload.deployedSha,
      deployedAt: payload.deployedAt,
      headline: 'Human headline',
      summary: '',
      items: [],
      audience: 'public',
      status: 'hidden',
      publishAt: payload.deployedAt,
      editedAt: new Date(),
      schemaVersion: 1,
    });
    await run();
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).not.toHaveBeenCalled();
    expect((await ReleaseNote.findOne().lean())?.headline).toBe('Human headline');
  });

  const failOptionalRepair = () => {
    h.provider.mockImplementation(async (...args: Parameters<ICompletionBackend['complete']>) => {
      const prompt = String(args[1][0].content);
      if (prompt.includes('Your previous reply was rejected')) throw new Error('provider connection reset');
      await args[3]([prompt.includes('You triage') ? triage() : editorial('a'.repeat(300))], {
        inputTokens: 10,
        outputTokens: 4,
      });
    });
  };

  it('keeps a durably authorized editorial draft on an unresolved optional repair without fabricating usage', async () => {
    failOptionalRepair();
    await run();
    await run();
    expect(h.provider).toHaveBeenCalledTimes(3);
    expect(await ReleaseNote.countDocuments()).toBe(1);
    expect(await UsageEvent.countDocuments()).toBe(2);
    expect(await PlatformAttempt.countDocuments({ state: 'unresolved' })).toBe(1);
    expect(await cacheRepository.readDedup(key)).toMatchObject({
      state: 'completed',
      optionalFallbacks: { 'editorial.0.1': { state: 'accepted' } },
    });
    expect(h.slack).toHaveBeenCalledOnce();
  });

  it('recovers a crash after unresolved persistence but before fallback acceptance with no new dispatch', async () => {
    failOptionalRepair();
    vi.spyOn(ReleaseNotesRun.prototype, 'acceptOptionalFallback').mockRejectedValueOnce(
      new PlatformCompletionAccountingError('simulated_crash')
    );
    await expect(run()).rejects.toMatchObject({ reason: 'simulated_crash' });
    expect(await cacheRepository.readDedup(key)).toMatchObject({
      optionalFallbacks: { 'editorial.0.1': { state: 'authorized' } },
    });
    await run();
    expect(h.provider).toHaveBeenCalledTimes(3);
    expect(await ReleaseNote.countDocuments()).toBe(1);
    expect(await PlatformAttempt.countDocuments({ state: 'unresolved' })).toBe(1);
  });

  it.each(['providerCallId', 'artifact'])('refuses a tampered optional authorization %s on recovery', async field => {
    failOptionalRepair();
    vi.spyOn(ReleaseNotesRun.prototype, 'acceptOptionalFallback').mockRejectedValueOnce(
      new PlatformCompletionAccountingError('simulated_crash')
    );
    await expect(run()).rejects.toMatchObject({ reason: 'simulated_crash' });
    const receipt = (await cacheRepository.readDedup(key)) as {
      ownerToken: string;
      optionalFallbacks: Record<string, Record<string, unknown>>;
    };
    receipt.optionalFallbacks['editorial.0.1'][field] = field === 'artifact' ? '' : 'another-attempt';
    expect(await cacheRepository.casUpdateDedup(key, 'ownerToken', receipt.ownerToken, receipt)).toBe(true);
    await expect(run()).rejects.toMatchObject({
      reason: field === 'artifact' ? 'execution_receipt_invalid' : 'manual_recovery_required',
    });
    expect(h.provider).toHaveBeenCalledTimes(3);
    expect(await ReleaseNote.countDocuments()).toBe(0);
  });

  it.each(['disabled', 'edited'])(
    'recovers accepted optional spend before the %s shortcut without forcing publication',
    async shortcut => {
      failOptionalRepair();
      vi.spyOn(ReleaseNotesRun.prototype, 'acceptOptionalFallback').mockRejectedValueOnce(
        new PlatformCompletionAccountingError('simulated_crash')
      );
      await expect(run()).rejects.toMatchObject({ reason: 'simulated_crash' });
      if (shortcut === 'disabled')
        h.settings.mockResolvedValue({ releaseNotesConfig: JSON.stringify({ ...enabled, enabled: false }) });
      else {
        await releaseNoteRepository.upsertGenerated({
          releaseTag: payload.releaseTag,
          deployedSha: payload.deployedSha,
          deployedAt: new Date(payload.deployedAt),
          headline: 'Human note',
          summary: 'Kept',
          items: [],
        } as never);
        await ReleaseNote.updateOne({ releaseTag: payload.releaseTag }, { $set: { editedAt: new Date() } });
      }
      await run();
      expect(h.provider).toHaveBeenCalledTimes(3);
      expect(h.slack).not.toHaveBeenCalled();
      expect(await cacheRepository.readDedup(key)).toMatchObject({
        state: 'completed',
        optionalFallbacks: { 'editorial.0.1': { state: 'accepted' } },
      });
      expect(await PlatformAttempt.countDocuments({ state: 'unresolved' })).toBe(1);
    }
  );

  it('does not accept an optional fallback when unresolved receipt persistence failed', async () => {
    failOptionalRepair();
    vi.spyOn(platformAttemptRepository, 'markUnresolved').mockRejectedValueOnce(new Error('attempt store unavailable'));
    await expect(run()).rejects.toMatchObject({ reason: 'unresolved_persistence_failed' });
    expect(await ReleaseNote.countDocuments()).toBe(0);
    expect(await cacheRepository.readDedup(key)).toMatchObject({
      optionalFallbacks: { 'editorial.0.1': { state: 'authorized' } },
    });
    expect(h.provider).toHaveBeenCalledTimes(3);
    expect(h.slack).not.toHaveBeenCalled();
  });

  it('keeps existing primary entries when optional omitted triage has unresolved usage', async () => {
    let triageCalls = 0;
    h.provider.mockImplementation(async (...args: Parameters<ICompletionBackend['complete']>) => {
      const prompt = String(args[1][0].content);
      if (prompt.includes('You triage')) {
        if (++triageCalls === 3) throw new Error('provider unavailable');
        await args[3]([triage()], { inputTokens: 10, outputTokens: 4 });
      } else await args[3]([editorial()], { inputTokens: 10, outputTokens: 4 });
    });
    const p = { ...payload, prs: [...payload.prs, { ...payload.prs[0], number: 2 }] };
    await run(p);
    await run(p);
    expect(h.provider).toHaveBeenCalledTimes(4);
    expect(await PlatformAttempt.countDocuments({ state: 'unresolved' })).toBe(1);
    expect(await ReleaseNote.countDocuments()).toBe(1);
  });

  it('never advances past an unresolved paid phase', async () => {
    h.provider.mockImplementationOnce(async (...args: Parameters<ICompletionBackend['complete']>) => {
      await args[3]([triage()]);
    });
    await expect(run()).rejects.toMatchObject({ reason: 'provider_usage_unresolved' });
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).not.toHaveBeenCalled();
    expect(await PlatformAttempt.countDocuments({ state: 'unresolved' })).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('operator recovery'),
      expect.objectContaining({ recovery: expect.stringContaining('fresh generationId') })
    );
    expect(h.metrics.mock.calls.flatMap(([metrics]) => metrics)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'Failure',
          dimensions: expect.objectContaining({ errorType: 'manual_recovery_required' }),
        }),
      ])
    );
  });

  it('does not repeat the best-effort announcement after a metrics failure', async () => {
    h.metrics.mockRejectedValueOnce(new Error('metrics unavailable'));
    await expect(run()).rejects.toThrow('metrics unavailable');
    await run();
    expect(h.provider).toHaveBeenCalledTimes(2);
    expect(h.slack).toHaveBeenCalledOnce();
  });

  it('fences an active same-intent owner while its usage is settling', async () => {
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>(resolve => {
      entered = resolve;
    });
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const write = usageEventRepository.recordPlatform.bind(usageEventRepository);
    vi.spyOn(usageEventRepository, 'recordPlatform').mockImplementationOnce(async fact => {
      entered();
      await held;
      return write(fact);
    });
    const first = run();
    await ready;
    await expect(run()).rejects.toMatchObject({ reason: 'execution_in_progress' });
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.slack).not.toHaveBeenCalled();
    release();
    await first;
    expect(h.provider).toHaveBeenCalledTimes(2);
    expect(h.slack).toHaveBeenCalledOnce();
  });

  it('keeps the actual provider outcome when storing its response fails', async () => {
    const update = cacheRepository.casUpdateDedup.bind(cacheRepository);
    const spy = vi.spyOn(cacheRepository, 'casUpdateDedup');
    spy.mockImplementation(async (...args) => {
      if ((args[3] as { calls?: Record<string, unknown> }).calls?.['triage.primary.0'])
        throw new Error('artifact unavailable');
      return update(...args);
    });
    await expect(run()).rejects.toMatchObject({ reason: 'result_persistence_failed' });
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect((await UsageEvent.findOne().lean())?.status).toBe('ok');
    spy.mockRestore();
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledOnce();
  });

  it('allows a deliberate new intent while retaining legacy-body replay safety', async () => {
    const { generationId: _id, ...legacy } = payload;
    await run(legacy);
    await run(legacy);
    expect(h.provider).toHaveBeenCalledTimes(2);
    await run({ ...payload, generationId: 'generation-two' });
    expect(h.provider).toHaveBeenCalledTimes(4);
    expect(h.slack).toHaveBeenCalledTimes(2);
  });

  it('uses distinct stable keys for all eight validation and editorial calls', async () => {
    const replies = [
      'invalid',
      triage([1]),
      'invalid',
      triage([2]),
      'invalid',
      editorial('blocked-term'),
      'invalid',
      editorial(),
    ];
    h.settings.mockResolvedValue({ releaseNotesConfig: JSON.stringify({ ...enabled, denylist: ['blocked-term'] }) });
    h.provider.mockImplementation(async (...args: Parameters<ICompletionBackend['complete']>) => {
      await args[3]([replies.shift()!], { inputTokens: 10, outputTokens: 4 });
    });
    await run({ ...payload, prs: [...payload.prs, { ...payload.prs[0], number: 2 }] });
    expect(h.provider).toHaveBeenCalledTimes(8);
    expect(await UsageEvent.countDocuments()).toBe(8);
    expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(8);
  });

  it('rolls forward only proven expired no-send registrations under owned CAS', async () => {
    const owned = await ReleaseNotesRun.acquire(payload, enabled, runtime());
    const oldCallId = createPlatformProviderCallId(owned!.context.attribution, 'triage.primary.0.admission.0');
    await platformAttemptRepository.register({
      providerCallId: oldCallId,
      attribution: owned!.context.attribution,
      provider: model.backend,
      model: model.id,
      leaseExpiresAt: new Date(Date.now() - 1000),
    });
    const attempts = await Promise.allSettled([
      owned!.completeCall({ complete: h.provider } as never, model as never, 'You triage', 'triage.primary.0'),
      owned!.completeCall({ complete: h.provider } as never, model as never, 'You triage', 'triage.primary.0'),
    ]);
    expect(attempts.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await PlatformAttempt.countDocuments({ state: 'registered' })).toBe(1);
    expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(1);
  });

  it('joins provider abort and persists known timeout usage before returning', async () => {
    const owned = await ReleaseNotesRun.acquire(payload, enabled, runtime());
    owned!.context.deadlineAt = Date.now() + 15_050;
    let joined = false;
    h.provider.mockImplementationOnce(async (...args: Parameters<ICompletionBackend['complete']>) => {
      await new Promise<void>(resolve =>
        args[2].abortSignal!.addEventListener('abort', () => resolve(), { once: true })
      );
      await args[3](['partial'], { inputTokens: 3, outputTokens: 1 });
      joined = true;
      throw new Error('aborted');
    });
    await expect(
      owned!.completeCall({ complete: h.provider } as never, model as never, 'You triage', 'triage.primary.0')
    ).rejects.toThrow('aborted');
    expect(joined).toBe(true);
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect((await UsageEvent.findOne().lean())?.status).toBe('timeout');
  });
  it('keeps a fast provider success successful while response storage crosses its cutoff', async () => {
    const owned = await ReleaseNotesRun.acquire(payload, enabled, runtime());
    owned!.context.deadlineAt = Date.now() + 15_500;
    const update = cacheRepository.casUpdateDedup.bind(cacheRepository);
    vi.spyOn(cacheRepository, 'casUpdateDedup').mockImplementation(async (...args) => {
      if ((args[3] as { calls?: Record<string, unknown> }).calls?.['triage.primary.0'])
        await new Promise(resolve => setTimeout(resolve, 750));
      return update(...args);
    });
    await expect(
      owned!.completeCall({ complete: h.provider } as never, model as never, 'You triage', 'triage.primary.0')
    ).resolves.toBe(triage());
    expect(h.provider).toHaveBeenCalledOnce();
    expect((await UsageEvent.findOne().lean())?.status).toBe('ok');
  });

  it('does not reopen terminal completion after a late write and stale recovery read', async () => {
    const update = cacheRepository.casUpdateDedup.bind(cacheRepository);
    const read = cacheRepository.readDedup.bind(cacheRepository);
    let delayed: (() => Promise<boolean>) | undefined;
    vi.spyOn(cacheRepository, 'casUpdateDedup').mockImplementation(async (...args) => {
      if (args[3].state === 'completed' && !delayed) {
        delayed = () => update(...args);
        throw new Error('completion acknowledgment lost');
      }
      return update(...args);
    });
    vi.spyOn(cacheRepository, 'readDedup').mockImplementation(async cacheKey => {
      const snapshot = await read(cacheKey);
      if (delayed && snapshot?.state === 'running') {
        const finish = delayed;
        delayed = undefined;
        await finish();
      }
      return snapshot;
    });
    await expect(run()).rejects.toMatchObject({ reason: 'execution_persistence_failed' });
    expect(await read(key)).toMatchObject({ state: 'completed' });
    await run();
    expect(h.provider).toHaveBeenCalledTimes(2);
    expect(h.slack).toHaveBeenCalledOnce();
  });

  it('fences a lost acknowledgment of no-send admission rollover until its old owner expires', async () => {
    const owned = await ReleaseNotesRun.acquire(payload, enabled, runtime());
    const oldCallId = createPlatformProviderCallId(owned!.context.attribution, 'triage.primary.0.admission.0');
    await platformAttemptRepository.register({
      providerCallId: oldCallId,
      attribution: owned!.context.attribution,
      provider: model.backend,
      model: model.id,
      leaseExpiresAt: new Date(Date.now() - 1000),
    });
    const update = cacheRepository.casUpdateDedup.bind(cacheRepository);
    let lost = false;
    const spy = vi.spyOn(cacheRepository, 'casUpdateDedup').mockImplementation(async (...args) => {
      const admissions = args[3].admissions as Record<string, { generation: number }>;
      const result = await update(...args);
      if (!lost && admissions?.['triage.primary.0']?.generation === 1) {
        lost = true;
        throw new Error('admission acknowledgment lost');
      }
      return result;
    });
    await expect(
      owned!.completeCall({ complete: h.provider } as never, model as never, 'You triage', 'triage.primary.0')
    ).rejects.toMatchObject({ reason: 'execution_persistence_failed' });
    expect(h.provider).not.toHaveBeenCalled();
    await expect(ReleaseNotesRun.acquire(payload, enabled, runtime())).rejects.toMatchObject({
      reason: 'execution_in_progress',
    });
    spy.mockRestore();
    const persisted = (await cacheRepository.readDedup(key))!;
    await update(key, 'ownerToken', persisted.ownerToken as string, { ...persisted, leaseExpiresAt: Date.now() - 1 });
    const next = await ReleaseNotesRun.acquire(payload, enabled, runtime());
    await next!.completeCall({ complete: h.provider } as never, model as never, 'You triage', 'triage.primary.0');
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(1);
  });

  it('uses the typed terminal refusal usage rather than an earlier stream snapshot', async () => {
    h.provider.mockImplementationOnce(async (...args: Parameters<ICompletionBackend['complete']>) => {
      await args[3](['partial'], { inputTokens: 999, outputTokens: 999 });
      throw new SafetyRefusalError(model.id, { inputTokens: 3, outputTokens: 1 });
    });
    await expect(run()).rejects.toThrow('safety classifier refusal');
    const row = await UsageEvent.findOne().lean();
    expect(row).toMatchObject({ providerInputTokens: 3, providerOutputTokens: 1, status: 'error' });
    await expect(run()).rejects.toThrow('safety classifier refusal');
    expect(h.provider).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('refuses invalid usage instead of manufacturing an estimated event', async () => {
    h.provider.mockImplementationOnce(async (...args: Parameters<ICompletionBackend['complete']>) => {
      await args[3]([triage()], { inputTokens: -1, outputTokens: 1 });
    });
    await expect(run()).rejects.toMatchObject({ reason: 'invalid_provider_usage' });
    expect(await UsageEvent.countDocuments()).toBe(0);
    expect(await PlatformAttempt.countDocuments({ state: 'unresolved' })).toBe(1);
    expect(h.slack).not.toHaveBeenCalled();
  });

  it('preserves empty and disabled no-generation behavior', async () => {
    await run({ ...payload, generationId: 'empty', prs: [] });
    expect(h.provider).not.toHaveBeenCalled();
    expect(await UsageEvent.countDocuments()).toBe(0);
    h.settings.mockResolvedValue({ releaseNotesConfig: JSON.stringify({ ...enabled, enabled: false }) });
    await run({ ...payload, generationId: 'disabled' });
    expect(h.provider).not.toHaveBeenCalled();
  });
  it('does not hide a repair-phase admission-store failure behind a usable editorial draft', async () => {
    const repairId = createPlatformProviderCallId(
      { executionId: `release-${hash(['test', payload.generationId])}`, operation: 'release_note_generation' },
      'editorial.0.1.admission.0'
    );
    const get = platformAttemptRepository.get.bind(platformAttemptRepository);
    vi.spyOn(platformAttemptRepository, 'get').mockImplementation(async id => {
      if (id === repairId) throw new Error('attempt lookup unavailable');
      return get(id);
    });
    h.provider.mockImplementation(async (...args: Parameters<ICompletionBackend['complete']>) => {
      const prompt = String(args[1][0].content);
      await args[3]([prompt.includes('You triage') ? triage() : editorial('a'.repeat(300))], {
        inputTokens: 10,
        outputTokens: 4,
      });
    });
    await expect(run()).rejects.toMatchObject({ reason: 'admission_failed' });
    expect(h.provider).toHaveBeenCalledTimes(2);
    expect(await ReleaseNote.countDocuments()).toBe(0);
    expect(h.slack).not.toHaveBeenCalled();
  });

  it('does not swallow a repair response persistence failure as an ordinary editorial fallback', async () => {
    const replies = [triage(), editorial('a'.repeat(300)), editorial()];
    h.provider.mockImplementation(async (...args: Parameters<ICompletionBackend['complete']>) => {
      await args[3]([replies.shift()!], { inputTokens: 10, outputTokens: 4 });
    });
    const update = cacheRepository.casUpdateDedup.bind(cacheRepository);
    const spy = vi.spyOn(cacheRepository, 'casUpdateDedup').mockImplementation(async (...args) => {
      if ((args[3].calls as Record<string, unknown>)?.['editorial.0.1']) throw new Error('repair receipt unavailable');
      return update(...args);
    });
    await expect(run()).rejects.toMatchObject({ reason: 'result_persistence_failed' });
    expect(h.provider).toHaveBeenCalledTimes(3);
    expect(await UsageEvent.countDocuments()).toBe(3);
    expect(await ReleaseNote.countDocuments()).toBe(0);
    expect(h.slack).not.toHaveBeenCalled();
    spy.mockRestore();
    await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
    expect(h.provider).toHaveBeenCalledTimes(3);
  });

  it('retains ordinary provider-error fallback only after its usage is recorded', async () => {
    let call = 0;
    h.provider.mockImplementation(async (...args: Parameters<ICompletionBackend['complete']>) => {
      call++;
      if (call === 3) {
        await args[3]([], { inputTokens: 2, outputTokens: 1 });
        throw new Error('provider unavailable');
      }
      await args[3]([call === 1 ? triage() : editorial('a'.repeat(300))], { inputTokens: 10, outputTokens: 4 });
    });
    await run();
    await run();
    expect(h.provider).toHaveBeenCalledTimes(3);
    expect(await UsageEvent.countDocuments()).toBe(3);
    expect(await UsageEvent.countDocuments({ status: 'error' })).toBe(1);
    expect(await ReleaseNote.countDocuments()).toBe(1);
    expect(h.slack).toHaveBeenCalledOnce();
  });

  describe('replies that fail validation twice', () => {
    const malformed = '{"entries":[{"number":1 "customerFacing":true}]}';
    const isTriage = (prompt: string) => prompt.includes('You triage');
    const replyWith = (reply: (prompt: string) => string) =>
      h.provider.mockImplementation(async (...args: Parameters<ICompletionBackend['complete']>) => {
        await args[3]([reply(String(args[1][0].content))], { inputTokens: 10, outputTokens: 4 });
      });
    const valid = (prompt: string) => (isTriage(prompt) ? triage() : editorial());
    const triageCalls = () => h.provider.mock.calls.filter(([, messages]) => isTriage(messages[0].content)).length;

    it('asks the model again on redelivery after two malformed triage replies and stores the note', async () => {
      replyWith(() => malformed);
      await expect(run()).rejects.toThrow(/triage output invalid after one repair/);
      expect(h.provider).toHaveBeenCalledTimes(2);

      replyWith(valid);
      await run();
      await run();
      expect(h.provider).toHaveBeenCalledTimes(4);
      expect(await ReleaseNote.countDocuments()).toBe(1);
      expect(h.slack).toHaveBeenCalledOnce();
      // One ledger row per call proves every extra call had its own call id.
      expect(await UsageEvent.countDocuments()).toBe(4);
      expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(4);
    });

    it('retries only the editorial phase and replays the valid triage reply', async () => {
      replyWith(prompt => (isTriage(prompt) ? triage() : malformed));
      await expect(run()).rejects.toThrow(/editorial output invalid after one repair/);
      expect(h.provider).toHaveBeenCalledTimes(3);

      replyWith(valid);
      await run();
      expect(h.provider).toHaveBeenCalledTimes(4);
      expect(triageCalls()).toBe(1);
      expect(await UsageEvent.countDocuments()).toBe(4);
      expect(await ReleaseNote.countDocuments()).toBe(1);
    });

    it('retries the editorial rewrite without repeating the first draft', async () => {
      h.settings.mockResolvedValue({ releaseNotesConfig: JSON.stringify({ ...enabled, denylist: ['blocked-term'] }) });
      const isRewrite = (prompt: string) => prompt.includes('Fix these problems found in an earlier draft');
      const reply = (rewrite: string) => (prompt: string) =>
        isTriage(prompt) ? triage() : isRewrite(prompt) ? rewrite : editorial('blocked-term');
      replyWith(reply(malformed));
      await expect(run()).rejects.toThrow(/editorial output invalid after one repair/);
      expect(h.provider).toHaveBeenCalledTimes(4);

      replyWith(reply(editorial()));
      await run();
      expect(h.provider).toHaveBeenCalledTimes(5);
      expect(await ReleaseNote.countDocuments()).toBe(1);
    });

    it('stops calling the model once the bound is reached, however often the job is redelivered', async () => {
      replyWith(() => malformed);
      await expect(run()).rejects.toThrow(/invalid after one repair/);
      await expect(run()).rejects.toThrow(/invalid after one repair/);
      await expect(run()).rejects.toThrow(/no more model calls/);
      expect(h.provider).toHaveBeenCalledTimes(6);

      replyWith(valid);
      for (let redelivery = 0; redelivery < 3; redelivery++) await expect(run()).rejects.toThrow(/no more model calls/);
      expect(h.provider).toHaveBeenCalledTimes(6);
      expect(await UsageEvent.countDocuments()).toBe(6);
      expect(await ReleaseNote.countDocuments()).toBe(0);
      expect(h.metrics.mock.calls.flatMap(([metrics]) => metrics)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'Failure',
            dimensions: expect.objectContaining({ errorType: 'ReleaseNotesRetriesExhaustedError' }),
          }),
        ])
      );
    });

    it('shares one bound between the triage and editorial phases', async () => {
      replyWith(() => malformed);
      await expect(run()).rejects.toThrow(/triage output invalid/);
      replyWith(prompt => (isTriage(prompt) ? triage() : malformed));
      await expect(run()).rejects.toThrow(/editorial output invalid/);
      await expect(run()).rejects.toThrow(/no more model calls/);
      expect(h.provider).toHaveBeenCalledTimes(7);
      await expect(run()).rejects.toThrow(/no more model calls/);
      expect(h.provider).toHaveBeenCalledTimes(7);
    });

    it('keeps replaying a malformed follow-up triage, which is not fatal, so later prompts do not change', async () => {
      const p = { ...payload, prs: [...payload.prs, { ...payload.prs[0], number: 2 }] };
      let calls = 0;
      replyWith(prompt => {
        if (!isTriage(prompt)) return malformed;
        return ++calls <= 2 ? triage([1]) : malformed;
      });
      await expect(run(p)).rejects.toThrow(/editorial output invalid/);
      expect(h.provider).toHaveBeenCalledTimes(6);

      replyWith(valid);
      await run(p);
      expect(h.provider).toHaveBeenCalledTimes(7);
      expect(triageCalls()).toBe(4);
      expect(await ReleaseNote.countDocuments()).toBe(1);
    });

    it('recovers a stored receipt that holds two malformed replies and no rejection record', async () => {
      replyWith(() => malformed);
      await expect(run()).rejects.toThrow(/triage output invalid/);
      await Cache.updateOne({ key }, { $unset: { 'result.rejectedRounds': 1 } });
      expect(await cacheRepository.readDedup(key)).not.toHaveProperty('rejectedRounds');

      replyWith(valid);
      await expect(run()).rejects.toThrow(/triage output invalid/);
      expect(h.provider).toHaveBeenCalledTimes(2);
      await run();
      expect(h.provider).toHaveBeenCalledTimes(4);
      expect(await ReleaseNote.countDocuments()).toBe(1);
    });

    it('does not ask again when the rejection could not be stored', async () => {
      replyWith(() => malformed);
      const update = cacheRepository.casUpdateDedup.bind(cacheRepository);
      const spy = vi.spyOn(cacheRepository, 'casUpdateDedup').mockImplementation(async (...args) => {
        if (args[3].rejectedRounds) throw new Error('receipt store unavailable');
        return update(...args);
      });
      await expect(run()).rejects.toMatchObject({ reason: 'execution_persistence_failed' });
      await expect(run()).rejects.toMatchObject({ reason: 'execution_persistence_failed' });
      expect(h.provider).toHaveBeenCalledTimes(2);

      spy.mockRestore();
      replyWith(valid);
      await expect(run()).rejects.toThrow(/triage output invalid/);
      await run();
      expect(h.provider).toHaveBeenCalledTimes(4);
    });

    it('keeps unresolved spend in a fresh round behind manual recovery', async () => {
      replyWith(() => malformed);
      await expect(run()).rejects.toThrow(/triage output invalid/);
      h.provider.mockImplementationOnce(async (...args: Parameters<ICompletionBackend['complete']>) => {
        await args[3]([triage()]);
      });
      await expect(run()).rejects.toMatchObject({ reason: 'provider_usage_unresolved' });
      await expect(run()).rejects.toMatchObject({ reason: 'manual_recovery_required' });
      expect(h.provider).toHaveBeenCalledTimes(3);
    });

    it('keeps an optional fallback working in a fresh round', async () => {
      replyWith(prompt => (isTriage(prompt) ? triage() : malformed));
      await expect(run()).rejects.toThrow(/editorial output invalid/);
      failOptionalRepair();
      vi.spyOn(ReleaseNotesRun.prototype, 'acceptOptionalFallback').mockRejectedValueOnce(
        new PlatformCompletionAccountingError('simulated_crash')
      );
      await expect(run()).rejects.toMatchObject({ reason: 'simulated_crash' });
      await run();
      expect(h.provider).toHaveBeenCalledTimes(5);
      expect(await ReleaseNote.countDocuments()).toBe(1);
      expect(await PlatformAttempt.countDocuments({ state: 'unresolved' })).toBe(1);
    });

    it.each([
      ['has no stored replies', 'triage.primary', 0],
      ['is not fatal', 'triage.omitted', 2],
      ['has a stored provider error', 'triage.primary', 2],
    ])('refuses to reject a phase that %s', async (reason, phase, storedCalls) => {
      const owned = await ReleaseNotesRun.acquire(payload, enabled, runtime());
      const call = (attempt: number) =>
        owned!.completeCall({ complete: h.provider } as never, model as never, 'You triage', `${phase}.${attempt}`);
      if (storedCalls > 0) await call(0);
      if (storedCalls > 1 && reason.includes('error')) {
        h.provider.mockImplementationOnce(async (...args: Parameters<ICompletionBackend['complete']>) => {
          await args[3]([], { inputTokens: 2, outputTokens: 1 });
          throw new Error('provider unavailable');
        });
        await expect(call(1)).rejects.toThrow('provider unavailable');
      } else if (storedCalls > 1) await call(1);
      expect(Object.keys((await cacheRepository.readDedup(key))!.calls as object)).toHaveLength(storedCalls);
      await expect(owned!.rejectReplies(phase, 'bad')).rejects.toMatchObject({ reason: 'invalid_rejection' });
    });
  });
});
