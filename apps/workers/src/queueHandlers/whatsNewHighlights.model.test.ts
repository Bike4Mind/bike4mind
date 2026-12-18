import { highlightsTestStorage } from './whatsNewHighlights.test-fixtures';
// any: vitest mock shapes; test files are not typechecked
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dispatch } from './whatsNewJob';
import { AdminSettings, ModalModel, connectDB } from '@bike4mind/database';
import { getAvailableModels, getLlmByModel } from '@bike4mind/llm-adapters';
import { apiKeyService } from '@bike4mind/services';
import { getSettingsByNames } from '@bike4mind/utils';

vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { STAGE: 'test', MONGODB_URI: 'mongodb://test' } }));
vi.mock('./releaseNotes', () => ({ runReleaseNotesJob: vi.fn() }));

vi.mock('@bike4mind/database', async () => ({
  ...(await import('./whatsNewHighlights.test-fixtures')).highlightsTestStorage,
  connectDB: vi.fn().mockResolvedValue(undefined),
  ModalModel: { find: vi.fn() },
  AdminSettings: { findOne: vi.fn(), findOneAndUpdate: vi.fn() },
  slackDevWorkspaceRepository: {},
  apiKeyRepository: {},
  adminSettingsRepository: {},
}));

vi.mock('@bike4mind/services', async original => ({
  ...(await original<typeof import('@bike4mind/services')>()),
  apiKeyService: {
    sharedAdminKeyProviders: vi.fn(),
    userKeyProviders: vi.fn(() => new Set<never>()),
    getEffectiveLLMApiKeys: vi.fn(),
  },
}));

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

vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({ decryptToken: vi.fn() }));

// The model gate runs after the release-note fetch; stub the fetch so these cases isolate the gate.
vi.mock('@bike4mind/server-utils/whatsNew/releaseNoteHighlights', () => ({
  loadHighlightsReleaseNotes: vi.fn().mockResolvedValue({
    kind: 'ok',
    truncated: false,
    entries: [
      {
        _id: 'm1',
        title: 'T',
        subtitle: 'S',
        description: 'D',
        createdAt: new Date('2026-02-07T10:00:00Z'),
      },
    ],
  }),
}));

describe('whatsNewHighlights configured model validation', () => {
  const context = { getRemainingTimeInMillis: () => 300_000 } as Parameters<typeof dispatch>[1];
  const event = {
    Records: [{ body: JSON.stringify({ kind: 'highlights', correlationId: 'c1', environment: 'dev' }) }],
  } as unknown as Parameters<typeof dispatch>[0];

  beforeEach(() => {
    vi.clearAllMocks();
    highlightsTestStorage.reset();
    vi.mocked(getSettingsByNames).mockResolvedValue({});
    vi.mocked(apiKeyService.sharedAdminKeyProviders).mockReturnValue(undefined);
    vi.mocked(apiKeyService.userKeyProviders).mockReturnValue(new Set<never>());
    (connectDB as any).mockResolvedValue(undefined);
  });

  it.each([
    ['gpt-5.4-mini-2026-03-17', 'gpt-6-luna'],
    ['gpt-5.4-mini', 'gpt-5.4-mini'],
  ])('configured model %s resolves to %s', async (configured, expected) => {
    (AdminSettings.findOne as any).mockResolvedValue({ settingValue: { llmModel: configured } });
    (ModalModel.find as any).mockReturnValue({
      sort: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      lean: vi
        .fn()
        .mockResolvedValue([
          { _id: 'm1', title: 'T', subtitle: 'S', description: 'D', createdAt: new Date('2026-02-07T10:00:00Z') },
        ]),
    });
    (apiKeyService.getEffectiveLLMApiKeys as any).mockResolvedValue({});
    // Both ids are listed, so only the servable-model check can send the snapshot to the default.
    (getAvailableModels as any).mockResolvedValue(
      [configured, 'gpt-6-luna'].map(id => ({
        id,
        name: id,
        backend: 'openai',
        type: 'text',
        contextWindow: 10000,
        pricing: { 10000: { input: 1e-6, output: 2e-6 } },
      }))
    );
    const complete = vi.fn().mockImplementation(async (_id, _messages, _options, callback) => {
      await callback(['highlights'], { inputTokens: 10, outputTokens: 2 });
    });
    (getLlmByModel as any).mockReturnValue({ complete });

    await dispatch(event, context);

    expect(complete).toHaveBeenCalledWith(expected, expect.anything(), expect.anything(), expect.any(Function));
  });
});
