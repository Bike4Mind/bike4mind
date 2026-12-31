import { highlightsTestStorage } from './whatsNewHighlights.test-fixtures';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context, SQSEvent } from 'aws-lambda';
import { dispatch } from './whatsNewJob';
import {
  AdminSettings,
  releaseNoteRepository,
  slackDevWorkspaceRepository,
  adminSettingsRepository,
} from '@bike4mind/database';
import { getAvailableModels, getLlmByModel, SafetyRefusalError } from '@bike4mind/llm-adapters';
import { ChatModels, CHAT_MODELS, ModelBackend, type ModelInfo } from '@bike4mind/common';
import { apiKeyService } from '@bike4mind/services';
import { getSettingsByNames } from '@bike4mind/utils';
import { Logger } from '@bike4mind/observability';
import { emitModalGenerationMetrics } from '@bike4mind/server-utils/utils/cloudwatch';
import { loadReleaseNotesConfig } from '@bike4mind/server-utils/releaseNotes/adminReleaseNotes';

// Highlights reach runHighlightsJob through the merged What's New consumer, as in production.
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { STAGE: 'test', MONGODB_URI: 'mongodb://test' } }));
vi.mock('./releaseNotes', () => ({ runReleaseNotesJob: vi.fn() }));

vi.mock('@bike4mind/database', async () => ({
  ...(await import('./whatsNewHighlights.test-fixtures')).highlightsTestStorage,
  releaseNoteRepository: { findPublishedBetween: vi.fn() },
  AdminSettings: { findOne: vi.fn(), findOneAndUpdate: vi.fn() },
  slackDevWorkspaceRepository: { findBySlackTeamIdWithToken: vi.fn() },
  apiKeyRepository: {},
  adminSettingsRepository: {},
  connectDB: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));

vi.mock('@bike4mind/services', async original => ({
  ...(await original<typeof import('@bike4mind/services')>()),
  apiKeyService: {
    sharedAdminKeyProviders: vi.fn(),
    userKeyProviders: vi.fn(() => new Set<never>()),
    getEffectiveLLMApiKeys: vi.fn().mockResolvedValue({ openai: 'sk-test' }),
  },
}));

vi.mock('@bike4mind/observability', () => {
  // any: Logger has many optional methods; a partial mock is simpler than satisfying the full interface.
  const mockLogger: any = {
    info: vi.fn(),
    log: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    updateMetadata: vi.fn(),
  };
  mockLogger.withMetadata = vi.fn(() => mockLogger);
  // Static Logger.warn is called by server-utils config at import time.
  const Logger = Object.assign(
    vi.fn(function () {
      return mockLogger;
    }),
    { warn: vi.fn() }
  );
  return { Logger };
});

vi.mock('@bike4mind/utils', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/utils')>();
  return { ...actual, getSettingsByNames: vi.fn().mockResolvedValue({}) };
});

vi.mock('@bike4mind/llm-adapters', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/llm-adapters')>();
  return { ...actual, getAvailableModels: vi.fn(), getLlmByModel: vi.fn() };
});

vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({
  emitModalGenerationMetrics: vi.fn().mockResolvedValue(undefined),
}));

// Only the stored config is stubbed; the denylist matching is the real helper.
vi.mock('@bike4mind/server-utils/releaseNotes/adminReleaseNotes', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/server-utils/releaseNotes/adminReleaseNotes')>();
  return { ...actual, loadReleaseNotesConfig: vi.fn() };
});

vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({
  decryptToken: (value: string | null | undefined) => (value ? `decrypted:${value}` : null),
}));

const context = {
  functionName: 'whats-new-job',
  awsRequestId: 'req-1',
  getRemainingTimeInMillis: () => 300_000,
} as unknown as Context;

const eventFor = (payload: Record<string, unknown>): SQSEvent =>
  ({ Records: [{ messageId: 'm-1', body: JSON.stringify(payload) }] }) as unknown as SQSEvent;

const basePayload = {
  kind: 'highlights',
  correlationId: 'corr-1',
  environment: 'dev',
  startDate: '2026-09-28',
  endDate: '2026-10-04',
  slackChannelId: 'C123',
  slackTeamId: 'T123',
};

const note = {
  id: 'note-1',
  releaseTag: 'v2026.10.01',
  headline: 'Faster uploads',
  summary: 'Uploads got sturdier.',
  items: [
    { category: 'improved', text: 'Large uploads resume after a dropped connection', importance: 1 },
    { category: 'fixed', text: 'Upload progress no longer stalls at 99%', importance: 2 },
  ],
  publishAt: new Date('2026-10-01T00:00:00Z'),
};

const mockNotes = (notes: unknown[]) => {
  vi.mocked(releaseNoteRepository.findPublishedBetween).mockResolvedValue(notes as never);
};

const mockReleaseNotesConfig = (config: { enabled: boolean; denylist?: string[] }, malformed = false) => {
  vi.mocked(loadReleaseNotesConfig).mockResolvedValue({
    config: { denylist: [], ...config },
    malformed,
  } as never);
};

const mockConfig = (settingValue: Record<string, unknown> | null) => {
  vi.mocked(AdminSettings.findOne).mockResolvedValue(settingValue ? ({ settingValue } as never) : null);
};

const complete = vi.fn();

const lastStatusUpdate = () => {
  const calls = vi.mocked(AdminSettings.findOneAndUpdate).mock.calls;
  return (calls.at(-1)?.[1] as { $set: Record<string, unknown> } | undefined)?.$set;
};

const testModel = (id: ModelInfo['id'], backend: ModelBackend): ModelInfo => ({
  id,
  name: id,
  type: 'text',
  backend,
  contextWindow: 8192,
  max_tokens: 2048,
  pricing: { 1000000: { input: 1e-6, output: 2e-6 } },
  supportsImageVariation: false,
});

const configureUnsupportedModel = () => {
  vi.mocked(apiKeyService.getEffectiveLLMApiKeys).mockResolvedValue({
    gemini: 'test-gemini-key',
    openai: 'test-openai-key',
    anthropic: null,
    bfl: null,
    xai: null,
    kimi: null,
    deepseek: null,
    voyageai: null,
    typesafe: null,
    subq: null,
    ollama: null,
    imageGen: null,
  });
  mockNotes([note]);
  mockConfig({ llmModel: ChatModels.GEMINI_4_NEON });
  vi.mocked(getAvailableModels).mockResolvedValue([
    testModel(ChatModels.GEMINI_4_NEON, ModelBackend.Gemini),
    testModel(ChatModels.GPT6_LUNA, ModelBackend.OpenAI),
  ]);
};

const fetchMock = vi.fn();

const slackOk = (extra: Record<string, unknown> = {}) => ({ ok: true, json: async () => ({ ok: true, ...extra }) });

describe('whatsNewHighlights module', () => {
  // The legacy queue is gone; a kind-less entry point would let a handler bypass the kind router again.
  it('exposes only the job function, not a queue entry point', async () => {
    const highlights = await import('./whatsNewHighlights');
    expect(highlights).not.toHaveProperty('dispatch');
    expect(highlights.runHighlightsJob).toBeTypeOf('function');
  });
});

describe('whatsNewHighlights queue handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    highlightsTestStorage.reset();
    vi.mocked(getSettingsByNames).mockResolvedValue({});
    vi.mocked(apiKeyService.sharedAdminKeyProviders).mockReturnValue(undefined);
    vi.mocked(apiKeyService.userKeyProviders).mockReturnValue(new Set<never>());
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation(async (url: string) =>
      String(url).includes('getUploadURLExternal')
        ? slackOk({ upload_url: 'https://files.slack.test/upload', file_id: 'F1' })
        : slackOk({ ts: '1.2', channel: 'C123' })
    );
    vi.mocked(slackDevWorkspaceRepository.findBySlackTeamIdWithToken).mockResolvedValue({
      slackBotToken: 'enc-token',
    } as never);
    vi.mocked(getAvailableModels).mockResolvedValue([testModel(ChatModels.GPT6_LUNA, ModelBackend.OpenAI)]);
    complete.mockImplementation(async (_model, _messages, _options, onChunk) => {
      await onChunk(['## Highlights\n', '- Faster uploads'], { inputTokens: 10, outputTokens: 2 });
    });
    vi.mocked(getLlmByModel).mockReturnValue({ complete } as never);
    mockConfig(null);
    mockReleaseNotesConfig({ enabled: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('posts the generated highlights to Slack, attaches the markdown, and records success', async () => {
    mockNotes([note]);

    await dispatch(eventFor(basePayload), context);

    expect(complete).toHaveBeenCalledOnce();
    expect(complete.mock.calls[0][0]).toBe(ChatModels.GPT6_LUNA);
    const prompt = complete.mock.calls[0][1][0].content;
    expect(prompt).toContain('Faster uploads');
    expect(prompt).toContain('v2026.10.01');
    expect(prompt).toContain('Large uploads resume after a dropped connection');

    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual([
      'https://slack.com/api/chat.postMessage',
      expect.stringContaining('https://slack.com/api/files.getUploadURLExternal?'),
      'https://files.slack.test/upload',
      'https://slack.com/api/files.completeUploadExternal',
    ]);
    const postInit = fetchMock.mock.calls[0][1] as RequestInit;
    expect((postInit.headers as Record<string, string>).Authorization).toBe('Bearer decrypted:enc-token');
    expect(JSON.parse(postInit.body as string).channel).toBe('C123');

    expect(lastStatusUpdate()).toMatchObject({
      'settingValue.lastStatus': 'success',
      'settingValue.lastHighlights': '## Highlights\n- Faster uploads',
      'settingValue.lastCorrelationId': 'corr-1',
    });
    const metricNames = vi
      .mocked(emitModalGenerationMetrics)
      .mock.calls.flatMap(([metrics]) => metrics.map(m => m.name));
    expect(metricNames).toEqual(['HighlightsSuccess', 'HighlightsDuration']);
  });

  it('skips the markdown snippet when attachMarkdownFile is false', async () => {
    mockNotes([note]);
    mockConfig({ attachMarkdownFile: false });

    await dispatch(eventFor(basePayload), context);

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(['https://slack.com/api/chat.postMessage']);
    expect(lastStatusUpdate()?.['settingValue.lastStatus']).toBe('success');
  });

  it('falls back to the default model when the configured one is not a known model', async () => {
    mockNotes([note]);
    mockConfig({ llmModel: 'not-a-real-model' });

    await dispatch(eventFor(basePayload), context);

    expect(complete.mock.calls[0][0]).toBe(ChatModels.GPT6_LUNA);
  });

  it('records no_modals and posts a release-notes warning without calling the LLM when none were published', async () => {
    mockNotes([]);

    await dispatch(eventFor(basePayload), context);

    expect(getLlmByModel).not.toHaveBeenCalled();
    expect(lastStatusUpdate()?.['settingValue.lastStatus']).toBe('no_modals');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://slack.com/api/chat.postMessage');
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer decrypted:enc-token');
    expect(JSON.parse(init.body as string).text).toContain('No release notes were published');
  });

  it('queries through the end of a date-only endDate, capped at now', async () => {
    mockNotes([note]);

    await dispatch(eventFor(basePayload), context);

    const [start, end, now] = vi.mocked(releaseNoteRepository.findPublishedBetween).mock.calls[0];
    expect(start.toISOString()).toBe('2026-09-28T00:00:00.000Z');
    expect(end.toISOString()).toBe('2026-10-04T23:59:59.999Z');
    expect(now).toBeInstanceOf(Date);
  });

  it.each([
    ['disabled', { enabled: false }, false],
    ['malformed', { enabled: true }, true],
  ])(
    'records skipped and posts a notice without querying or calling the LLM when release notes are %s',
    async (_label, config, malformed) => {
      mockReleaseNotesConfig(config, malformed);
      mockNotes([note]);

      await dispatch(eventFor(basePayload), context);

      expect(releaseNoteRepository.findPublishedBetween).not.toHaveBeenCalled();
      expect(getLlmByModel).not.toHaveBeenCalled();
      expect(lastStatusUpdate()?.['settingValue.lastStatus']).toBe('skipped');
      expect(fetchMock).toHaveBeenCalledOnce();
      const init = fetchMock.mock.calls[0][1] as RequestInit;
      expect(JSON.parse(init.body as string).text).toContain('release notes are disabled');
    }
  );

  it('withholds a release note that matches the denylist from the prompt', async () => {
    mockReleaseNotesConfig({ enabled: true, denylist: ['sturdier'] });
    mockNotes([note, { ...note, id: 'note-2', releaseTag: 'v2026.10.02', headline: 'Dark mode', summary: '' }]);

    await dispatch(eventFor(basePayload), context);

    const prompt = complete.mock.calls[0][1][0].content;
    expect(prompt).toContain('Dark mode');
    expect(prompt).not.toContain('Faster uploads');
  });

  it('does not post to Slack when no channel is configured', async () => {
    mockNotes([note]);

    await dispatch(eventFor({ kind: 'highlights', correlationId: 'corr-1', environment: 'dev' }), context);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(lastStatusUpdate()?.['settingValue.lastStatus']).toBe('success');
  });

  it('records failed, emits the failure metric and rethrows so the message reaches the DLQ', async () => {
    mockNotes([note]);
    complete.mockRejectedValue(new Error('provider down'));

    await expect(dispatch(eventFor(basePayload), context)).rejects.toMatchObject({
      reason: 'provider_usage_unresolved',
    });

    expect(lastStatusUpdate()).toMatchObject({
      'settingValue.lastStatus': 'failed',
      'settingValue.lastCorrelationId': 'corr-1',
    });
    expect(vi.mocked(emitModalGenerationMetrics).mock.calls.at(-1)?.[0][0]).toMatchObject({
      name: 'HighlightsFailure',
      dimensions: { environment: 'dev', errorType: 'PlatformCompletionAccountingError' },
    });
  });

  it('uses one cancellable provider attempt and clears its deadline after success', async () => {
    vi.useFakeTimers();
    mockNotes([note]);
    await dispatch(eventFor({ ...basePayload, slackChannelId: undefined, slackTeamId: undefined }), context);

    expect(complete).toHaveBeenCalledOnce();
    expect(complete.mock.calls[0][2]).toMatchObject({ retryMode: 'single-attempt', stream: false });
    expect(complete.mock.calls[0][2].abortSignal).toBeInstanceOf(AbortSignal);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts at its deadline and waits for provider cleanup before failing the job', async () => {
    vi.useFakeTimers();
    mockNotes([note]);
    let finishProvider!: () => void;
    let started!: () => void;
    const providerStarted = new Promise<void>(resolve => {
      started = resolve;
    });
    complete.mockImplementation(async (_model, _messages, options, onChunk) => {
      started();
      await new Promise<void>(resolve => {
        finishProvider = resolve;
      });
      await onChunk(['late text'], { inputTokens: 12, outputTokens: 0, cacheWrite1hInputTokens: 0 });
      options.abortSignal.throwIfAborted();
    });
    let settled = false;
    const run = dispatch(eventFor(basePayload), context).finally(() => {
      settled = true;
    });
    const rejection = expect(run).rejects.toBeInstanceOf(Error);
    await providerStarted;
    await vi.advanceTimersByTimeAsync(120000);

    expect(complete.mock.calls[0][2].abortSignal.aborted).toBe(true);
    expect(settled).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(AdminSettings.findOneAndUpdate).not.toHaveBeenCalled();
    finishProvider();
    await rejection;
    expect(highlightsTestStorage.usageEvents()).toEqual([
      expect.objectContaining({ status: 'timeout', providerInputTokens: 12, providerOutputTokens: 0 }),
    ]);
    expect(complete).toHaveBeenCalledOnce();
    expect(lastStatusUpdate()?.['settingValue.lastStatus']).toBe('failed');
    expect(vi.getTimerCount()).toBe(0);
    const logger = vi.mocked(Logger).mock.results.at(-1)?.value;
    expect(logger.log).toHaveBeenCalledWith(
      'Highlights provider completion finished',
      expect.objectContaining({
        failed: true,
        aborted: true,
        usage: { inputTokens: 12, outputTokens: 0, cacheWrite1hInputTokens: 0 },
      })
    );
  });

  it('aborts on an oversized response and joins cleanup without another paid call', async () => {
    mockNotes([note]);
    let finishProvider!: () => void;
    let callbackFailed!: () => void;
    const failedCallback = new Promise<void>(resolve => {
      callbackFailed = resolve;
    });
    complete.mockImplementation(async (_model, _messages, options, onChunk) => {
      try {
        await onChunk(['x'.repeat(100001)], { inputTokens: 10, outputTokens: 20 });
      } catch {
        callbackFailed();
        await new Promise<void>(resolve => {
          finishProvider = resolve;
        });
      }
      expect(options.abortSignal.aborted).toBe(true);
    });
    let settled = false;
    const run = dispatch(eventFor(basePayload), context).finally(() => {
      settled = true;
    });
    const rejection = expect(run).rejects.toThrow('maximum size limit');
    await failedCallback;
    expect(settled).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    finishProvider();
    await rejection;
    expect(complete).toHaveBeenCalledOnce();
  });

  it('ignores callbacks after the provider boundary has completed', async () => {
    mockNotes([note]);
    let callback!: (...args: unknown[]) => Promise<void>;
    complete.mockImplementation(async (_model, _messages, _options, onChunk) => {
      callback = onChunk;
      await onChunk(['original'], { inputTokens: 0, outputTokens: 2 });
    });
    await dispatch(eventFor({ ...basePayload, slackChannelId: undefined, slackTeamId: undefined }), context);
    await callback(['late'], { inputTokens: 999, outputTokens: 999 });
    expect(lastStatusUpdate()?.['settingValue.lastHighlights']).toBe('original');
    const logger = vi.mocked(Logger).mock.results.at(-1)?.value;
    expect(logger.log).toHaveBeenCalledWith(
      'Highlights provider completion finished',
      expect.objectContaining({
        usage: { inputTokens: 0, outputTokens: 2 },
      })
    );
  });

  it('captures cumulative usage snapshots without retaining provider-owned mutable arrays', async () => {
    mockNotes([note]);
    const turnUsage = [{ model: ChatModels.GPT6_LUNA, inputTokens: 17, outputTokens: 4 }];
    complete.mockImplementation(async (_model, _messages, _options, onChunk) => {
      await onChunk(['first'], { inputTokens: 17, cacheReadInputTokens: 0, turnUsage });
      turnUsage[0].inputTokens = 999;
      await onChunk(['second'], { outputTokens: 4, cacheCreationInputTokens: 2, cacheWrite1hInputTokens: 1 });
    });
    await dispatch(eventFor({ ...basePayload, slackChannelId: undefined, slackTeamId: undefined }), context);
    const logger = vi.mocked(Logger).mock.results.at(-1)?.value;
    expect(logger.log).toHaveBeenCalledWith(
      'Highlights provider completion finished',
      expect.objectContaining({
        failed: false,
        usage: {
          inputTokens: 17,
          outputTokens: 4,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 2,
          cacheWrite1hInputTokens: 1,
        },
      })
    );
    expect(highlightsTestStorage.usageEvents()).toEqual([
      expect.objectContaining({ providerInputTokens: 17, providerOutputTokens: 4 }),
    ]);
  });

  it('retains refusal usage without a replacement inference', async () => {
    mockNotes([note]);
    const error = new SafetyRefusalError(ChatModels.GPT6_LUNA, {
      inputTokens: 9,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
    complete.mockRejectedValue(error);
    await expect(dispatch(eventFor(basePayload), context)).rejects.toBe(error);
    expect(complete).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    const logger = vi.mocked(Logger).mock.results.at(-1)?.value;
    expect(logger.log).toHaveBeenCalledWith(
      'Highlights provider completion finished',
      expect.objectContaining({
        failed: true,
        usage: {
          inputTokens: 9,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          stopReason: 'refusal',
        },
      })
    );
  });

  it('keeps callback-reported usage when the provider later fails', async () => {
    mockNotes([note]);
    const error = new Error('failed after usage');
    complete.mockImplementation(async (_model, _messages, _options, onChunk) => {
      await onChunk([], { inputTokens: 6, outputTokens: 3 });
      throw error;
    });
    await expect(dispatch(eventFor(basePayload), context)).rejects.toBe(error);
    expect(complete).toHaveBeenCalledOnce();
    const logger = vi.mocked(Logger).mock.results.at(-1)?.value;
    expect(logger.log).toHaveBeenCalledWith(
      'Highlights provider completion finished',
      expect.objectContaining({
        failed: true,
        usage: { inputTokens: 6, outputTokens: 3 },
      })
    );
  });

  it('records a known unsupported configured model as terminal and posts a notice without falling back', async () => {
    expect(CHAT_MODELS).toContain(ChatModels.GEMINI_4_NEON);
    configureUnsupportedModel();

    await expect(dispatch(eventFor(basePayload), context)).resolves.toBeUndefined();

    expect(lastStatusUpdate()).toMatchObject({
      'settingValue.lastStatus': 'failed',
      'settingValue.lastCorrelationId': 'corr-1',
    });
    expect(vi.mocked(emitModalGenerationMetrics).mock.calls.at(-1)?.[0][0]).toMatchObject({
      name: 'HighlightsFailure',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe('https://slack.com/api/chat.postMessage');
    expect(getLlmByModel).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it('keeps an unsupported configuration terminal without Slack targets', async () => {
    configureUnsupportedModel();
    await expect(
      dispatch(eventFor({ ...basePayload, slackChannelId: undefined, slackTeamId: undefined }), context)
    ).resolves.toBeUndefined();
    expect(lastStatusUpdate()?.['settingValue.lastStatus']).toBe('failed');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getLlmByModel).not.toHaveBeenCalled();
  });

  it('keeps an unsupported configuration terminal when its best-effort notice fails', async () => {
    configureUnsupportedModel();
    fetchMock.mockRejectedValue(new Error('notice unavailable'));
    await expect(dispatch(eventFor(basePayload), context)).resolves.toBeUndefined();
    expect(lastStatusUpdate()?.['settingValue.lastStatus']).toBe('failed');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(getLlmByModel).not.toHaveBeenCalled();
  });

  it('rethrows a runtime error even when its message matches an unsupported model error', async () => {
    mockNotes([note]);
    const message = `Highlights model ${ChatModels.GPT6_LUNA} does not support cancellable single-attempt completion`;
    complete.mockRejectedValue(new Error(message));
    await expect(dispatch(eventFor(basePayload), context)).rejects.toMatchObject({
      reason: 'provider_usage_unresolved',
    });
    expect(complete).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).text).toBe('Highlights needs manual recovery');
    expect(lastStatusUpdate()?.['settingValue.lastStatus']).toBe('failed');
  });

  it.each([
    ['gemini', undefined],
    ['openai', 'gemini'],
    ['anthropic', 'bedrock-anthropic'],
  ])('reports unsupported transport %s/%s before constructing the backend', async (backend, adapterFamily) => {
    mockNotes([note]);
    vi.mocked(getAvailableModels).mockResolvedValue([{ id: ChatModels.GPT6_LUNA, backend, adapterFamily }] as never);
    await expect(dispatch(eventFor(basePayload), context)).resolves.toBeUndefined();
    expect(getLlmByModel).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(lastStatusUpdate()?.['settingValue.lastStatus']).toBe('failed');
  });

  it('preserves federation provenance and reports the unsupported shared transport before sending', async () => {
    vi.stubEnv('B4M_PROVIDER_AUTH', 'federated');
    vi.mocked(getSettingsByNames).mockResolvedValue({ openaiCredentialMode: 'federated' });
    mockNotes([note]);
    vi.mocked(apiKeyService.sharedAdminKeyProviders).mockReturnValue({ openai: true, anthropic: false });
    await expect(dispatch(eventFor(basePayload), context)).resolves.toBeUndefined();
    expect(getLlmByModel).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(lastStatusUpdate()?.['settingValue.lastStatus']).toBe('failed');
    vi.unstubAllEnvs();
  });

  it.each([
    ['static mode on a capable deploy', 'federated', 'static', false],
    ['federated mode without deploy capability', 'static', 'federated', false],
    ['a user key on a federated deploy', 'federated', 'federated', true],
  ] as const)('keeps the direct transport for %s', async (_label, capability, mode, userKey) => {
    vi.stubEnv('B4M_PROVIDER_AUTH', capability);
    vi.mocked(getSettingsByNames).mockResolvedValue({ openaiCredentialMode: mode });
    vi.mocked(apiKeyService.sharedAdminKeyProviders).mockReturnValue({ openai: true, anthropic: false });
    vi.mocked(apiKeyService.userKeyProviders).mockReturnValue(new Set<'openai'>(userKey ? ['openai'] : []));
    mockNotes([note]);
    await dispatch(eventFor(basePayload), context);
    expect(complete).toHaveBeenCalledOnce();
    expect(getSettingsByNames).toHaveBeenCalledWith(
      ['openaiCredentialMode', 'anthropicCredentialMode'],
      { adminSettings: adminSettingsRepository },
      { logger: expect.anything() }
    );
  });

  it('fails before provider dispatch when credential settings cannot be read', async () => {
    mockNotes([note]);
    vi.mocked(getSettingsByNames).mockRejectedValueOnce(new Error('settings unavailable'));
    await expect(dispatch(eventFor(basePayload), context)).rejects.toThrow('settings unavailable');
    expect(getLlmByModel).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a payload that fails schema validation', async () => {
    await expect(dispatch(eventFor({ kind: 'highlights', environment: 'staging' }), context)).rejects.toThrow();

    expect(releaseNoteRepository.findPublishedBetween).not.toHaveBeenCalled();
  });
});
