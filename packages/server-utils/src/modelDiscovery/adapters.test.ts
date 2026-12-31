/**
 * The source registry (sec 5.5) as the drivers wire it.
 *
 * The registry is static data: every source is registered unconditionally and
 * `isConfigured` decides per run whether it fetches. A source that is absent
 * because of how a driver was wired is invisible - it never appears in a run
 * report at all - which is the failure this file exists to prevent.
 *
 * Real source factories, mocked repositories: no network, no AWS.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '@bike4mind/observability';

/** Sentinel alias map, so "the seed export reaches the aggregators" is an identity check. */
const MODEL_ID_ALIASES = { 'grok-3-fast': { litellm: 'xai/grok-3-fast-latest' } };

const { rowsInForce, createBedrockControlPlane, getDiscoveryCredentials, bumpModelListRevision } = vi.hoisted(() => ({
  rowsInForce: vi.fn(),
  bumpModelListRevision: vi.fn(async () => 'rev-1'),
  getDiscoveryCredentials: vi.fn(async (..._args: unknown[]) => ({})),
  createBedrockControlPlane: vi.fn(() => ({
    listFoundationModels: vi.fn(),
    getFoundationModelAvailability: vi.fn(),
  })),
}));

vi.mock('@bike4mind/database', () => ({
  MODEL_ID_ALIASES,
  whenCatalogSeeded: async () => {},
  modelCatalogRepository: { rowsInForce, append: vi.fn(), rowsInForceWithRejects: vi.fn() },
  modelDiscoveryStateRepository: { recordSighting: vi.fn(), recordMiss: vi.fn() },
  modelDiscoveryRunRepository: { create: vi.fn(), update: vi.fn(), find: vi.fn() },
  modelPriceRepository: { append: vi.fn(), rowsInForce: vi.fn(async () => []) },
  cacheRepository: { claimDedup: vi.fn(), deleteByKey: vi.fn() },
  adminSettingsRepository: { getSettingsValue: vi.fn(), findBySettingName: vi.fn() },
  apiKeyRepository: { find: vi.fn() },
}));
vi.mock('./bedrockControlPlane', () => ({ createBedrockControlPlane }));
vi.mock('./modelListRevision', () => ({ bumpModelListRevision }));

// Real factories, wrapped so the options each one was handed are readable.
const captured = {
  openai: undefined as { knownModelIds?: () => unknown } | undefined,
  bedrock: undefined as
    { client: unknown; activeModelIds?: () => unknown; catalogModelIds?: () => unknown } | undefined,
  modelsDev: undefined as { targets: () => unknown; aliases?: unknown } | undefined,
  litellm: undefined as { targets: () => unknown; aliases?: unknown } | undefined,
};

vi.mock('@bike4mind/services', async importOriginal => {
  const actual = (await importOriginal()) as typeof import('@bike4mind/services');
  const real = actual.modelDiscoveryService;
  return {
    ...actual,
    modelDiscoveryService: {
      ...real,
      createOpenAiSource: (options: never) => {
        captured.openai = options;
        return real.createOpenAiSource(options);
      },
      createBedrockSource: (options: never) => {
        captured.bedrock = options;
        return real.createBedrockSource(options);
      },
      createModelsDevSource: (options: never) => {
        captured.modelsDev = options;
        return real.createModelsDevSource(options);
      },
      createLiteLlmSource: (options: never) => {
        captured.litellm = options;
        return real.createLiteLlmSource(options);
      },
      getDiscoveryCredentials,
    },
  };
});

vi.mock('sst', () => ({
  Resource: {
    OPENAI_API_KEY: { value: 'stage-secret-sentinel' },
    ANTHROPIC_API_KEY: { value: 'stage-secret-sentinel' },
    GEMINI_API_KEY: { value: 'gemini-linked' },
  },
}));

const { buildModelDiscoveryAdapters, discoveryEnv } = await import('./adapters');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;

/** rowsInForce returns catalog rows; the merge resolves them per field group. */
const catalogRow = (modelId: string, backend: string, status: string) => ({
  modelId,
  schemaVersion: 1,
  source: 'seed',
  ownedGroups: ['identity', 'lifecycle'],
  effectiveFrom: new Date('2026-01-01T00:00:00Z'),
  patch: { id: modelId, backend, lifecycle: { status } },
});

beforeEach(() => {
  rowsInForce.mockResolvedValue([
    catalogRow('claude-sonnet-5', 'anthropic', 'active'),
    catalogRow('us.anthropic.claude-sonnet-9', 'bedrock', 'discovered'),
    catalogRow('grok-3-fast', 'xai', 'active'),
  ]);
});

afterEach(() => {
  captured.openai = undefined;
  captured.bedrock = undefined;
  captured.modelsDev = undefined;
  captured.litellm = undefined;
  vi.clearAllMocks();
});

describe('the source registry', () => {
  it('registers every source unconditionally', () => {
    const names = buildModelDiscoveryAdapters(logger).sources.map(source => source.name);

    expect(names).toEqual(
      expect.arrayContaining([
        'openai',
        'anthropic',
        'xai',
        'kimi',
        'deepseek',
        'subq',
        'gemini',
        'ollama',
        'bfl',
        'elevenlabs',
        'bedrock',
        'models.dev',
        'litellm',
      ])
    );
    expect(names).toHaveLength(13);
  });

  it('registers no duplicates: the report and the min-interval guard key on name', () => {
    const names = buildModelDiscoveryAdapters(logger).sources.map(source => source.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('hands the runner complete sources', () => {
    for (const source of buildModelDiscoveryAdapters(logger).sources) {
      expect(typeof source.isConfigured, source.name).toBe('function');
      expect(typeof source.fetch, source.name).toBe('function');
      expect(['provider', 'aggregator']).toContain(source.kind);
    }
  });

  it('reads nothing at wiring time: every catalog and AWS touch is deferred to the run', () => {
    buildModelDiscoveryAdapters(logger);
    expect(rowsInForce).not.toHaveBeenCalled();
    expect(createBedrockControlPlane).not.toHaveBeenCalled();
  });
});

describe('bedrock wiring', () => {
  it('passes a thunk so the SDK client is built only when the source runs', async () => {
    buildModelDiscoveryAdapters(logger);
    expect(typeof captured.bedrock?.client).toBe('function');
    expect(createBedrockControlPlane).not.toHaveBeenCalled();

    await (captured.bedrock!.client as () => unknown)();
    expect(createBedrockControlPlane).toHaveBeenCalledTimes(1);
  });

  it('probes availability only for models the catalog does not already hold as active', async () => {
    buildModelDiscoveryAdapters(logger);
    const active = await captured.bedrock!.activeModelIds!();

    expect(active).toEqual(new Set(['claude-sonnet-5', 'grok-3-fast']));
    // The 'discovered' Bedrock id is absent, so it still gets its entitlement call.
    expect((active as Set<string>).has('us.anthropic.claude-sonnet-9')).toBe(false);
  });

  it('hands Bedrock its catalog ids so profile ids can carry their foundation lifecycle', async () => {
    buildModelDiscoveryAdapters(logger);
    expect(await captured.bedrock!.catalogModelIds!()).toEqual(['us.anthropic.claude-sonnet-9']);
  });

  it('passes only Bedrock ids from a mixed-backend catalog', async () => {
    rowsInForce.mockResolvedValue([
      catalogRow('claude-sonnet-5', 'anthropic', 'active'),
      catalogRow('us.anthropic.claude-sonnet-9', 'bedrock', 'active'),
      catalogRow('global.anthropic.claude-sonnet-9', 'bedrock', 'active'),
      catalogRow('grok-3-fast', 'xai', 'active'),
    ]);
    buildModelDiscoveryAdapters(logger);
    expect(await captured.bedrock!.catalogModelIds!()).toEqual([
      'us.anthropic.claude-sonnet-9',
      'global.anthropic.claude-sonnet-9',
    ]);
  });

  it('asks again about an active model a source auto-disabled, so the disable can be lifted', async () => {
    rowsInForce.mockResolvedValue([
      catalogRow('claude-sonnet-5', 'anthropic', 'active'),
      {
        ...catalogRow('anthropic.claude-opus-9-v1:0', 'bedrock', 'active'),
        ownedGroups: ['identity', 'lifecycle', 'availability'],
        patch: {
          id: 'anthropic.claude-opus-9-v1:0',
          backend: 'bedrock',
          lifecycle: { status: 'active' },
          autoDisabled: true,
          autoDisabledReason: 'not entitled in this AWS account',
        },
      },
    ]);
    buildModelDiscoveryAdapters(logger);

    expect(await captured.bedrock!.activeModelIds!()).toEqual(new Set(['claude-sonnet-5']));
  });
});

describe('openai wiring', () => {
  it('hands the source every id the catalog holds, and every static adapter id', async () => {
    buildModelDiscoveryAdapters(logger);

    const known = (await captured.openai!.knownModelIds!()) as ReadonlySet<string>;
    for (const id of ['claude-sonnet-5', 'us.anthropic.claude-sonnet-9', 'grok-3-fast']) {
      expect(known.has(id)).toBe(true);
    }
    // The seed holds the dated snapshot, not its alias; without it the alias reads as new.
    expect(known.has('gpt-4.1-2025-04-14')).toBe(true);
  });

  it('keeps the new-model docs leg off when the catalog read failed', async () => {
    // An empty `known` set would make every listed id look new, so the leg would
    // emit provider-authoritative name and window claims for models the catalog
    // already holds - the one thing this source must never do.
    rowsInForce.mockRejectedValue(new Error('mongo is down'));
    buildModelDiscoveryAdapters(logger);

    await expect(captured.openai!.knownModelIds!()).resolves.toBeUndefined();
  });
});

describe('aggregator wiring', () => {
  it('gives both aggregators the whole catalog as join targets', async () => {
    buildModelDiscoveryAdapters(logger);

    for (const options of [captured.modelsDev!, captured.litellm!]) {
      const targets = (await options.targets()) as Array<{ modelId: string; backend?: string }>;
      expect(targets).toEqual(
        expect.arrayContaining([
          { modelId: 'claude-sonnet-5', backend: 'anthropic' },
          { modelId: 'us.anthropic.claude-sonnet-9', backend: 'bedrock' },
          { modelId: 'grok-3-fast', backend: 'xai' },
        ])
      );
    }
  });

  it('passes the checked-in alias seed through to both', () => {
    buildModelDiscoveryAdapters(logger);
    expect(captured.modelsDev?.aliases).toBe(MODEL_ID_ALIASES);
    expect(captured.litellm?.aliases).toBe(MODEL_ID_ALIASES);
  });
});

describe('the shared catalog read', () => {
  it('reads once per run no matter how many sources ask', async () => {
    buildModelDiscoveryAdapters(logger);

    await Promise.all([
      captured.bedrock!.activeModelIds!(),
      captured.modelsDev!.targets(),
      captured.litellm!.targets(),
    ]);

    expect(rowsInForce).toHaveBeenCalledTimes(1);
  });

  it('re-reads the rows in force once a convergence pass refreshes it', async () => {
    const adapters = buildModelDiscoveryAdapters(logger);
    await captured.modelsDev!.targets();

    // What the runner calls between passes: without it the extra pass joins
    // against the catalog as it stood at run start and can only repeat itself.
    adapters.refreshCatalogView!();
    await Promise.all([captured.modelsDev!.targets(), captured.litellm!.targets()]);

    // Two reads, not three: the pass after the refresh still shares one.
    expect(rowsInForce).toHaveBeenCalledTimes(2);
  });

  it('takes a fresh snapshot for the next run', async () => {
    await buildModelDiscoveryAdapters(logger).sources.length;
    await captured.modelsDev!.targets();
    buildModelDiscoveryAdapters(logger);
    await captured.modelsDev!.targets();

    expect(rowsInForce).toHaveBeenCalledTimes(2);
  });

  it('degrades a failed catalog read to an empty view rather than a failed run', async () => {
    rowsInForce.mockRejectedValue(new Error('mongo is down'));
    buildModelDiscoveryAdapters(logger);

    await expect(captured.modelsDev!.targets()).resolves.toEqual([]);
    await expect(captured.bedrock!.activeModelIds!()).resolves.toEqual(new Set());
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('catalog read failed'));
  });
});

describe('credential wiring', () => {
  it('forwards the runner options, so a manual run reaches the uncached settings read', async () => {
    const { resolveCredentials } = buildModelDiscoveryAdapters(logger);

    await resolveCredentials({ skipCache: true });
    await resolveCredentials();

    expect(getDiscoveryCredentials.mock.calls[0][2]).toEqual({ skipCache: true });
    expect(getDiscoveryCredentials.mock.calls[1][2]).toBeUndefined();
  });
});

describe('model-list refresh wiring', () => {
  it('bumps the shared model-list revision when a run reports a list change', async () => {
    const { onModelListChanged } = buildModelDiscoveryAdapters(logger);

    expect(bumpModelListRevision).not.toHaveBeenCalled();
    await onModelListChanged!();

    expect(bumpModelListRevision).toHaveBeenCalledTimes(1);
  });
});

describe('discoveryEnv', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does not bridge the OpenAI or Anthropic stage secrets into the discovery env', () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;

    const env = discoveryEnv();

    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('still bridges the other linked provider secrets', () => {
    vi.stubEnv('GEMINI_API_KEY', '');
    delete process.env.GEMINI_API_KEY;

    expect(discoveryEnv().GEMINI_API_KEY).toBe('gemini-linked');
  });
});
