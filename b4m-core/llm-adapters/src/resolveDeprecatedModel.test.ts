import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ALL_IMAGE_MODELS,
  isModelDeprecated,
  pricingTierForTokens,
  SCHEDULED_IMAGE_MODEL_SUNSETS,
  type ModelInfo,
} from '@bike4mind/common';
import {
  DEPRECATED_MODEL_MAP,
  REDIRECT_NOT_BEFORE,
  buildSupersededIndex,
  catalogSuccessors,
  resetReplacedByOverlay,
  resolveDeprecatedModelId,
  updateReplacedByOverlay,
} from './resolveDeprecatedModel';
import { AnthropicBackend } from './anthropicBackend';
import { AWSBackend } from './awsBackend';
import { UndifferentiatedBedrockBackend } from './bedrockBackend/undifferentiated';
import { BFLBackend } from './bflBackend';
import { DeepSeekBackend } from './deepseekBackend';
import { KimiBackend } from './kimiBackend';
import { OpenAIBackend } from './openaiBackend';
import { XAIBackend } from './xaiBackend';
import { GeminiBackend } from './geminiBackend';
import { recordDeprecatedModelRequest } from './modelSunsetMetrics';

vi.mock('./modelSunsetMetrics', () => ({
  recordDeprecatedModelRequest: vi.fn().mockResolvedValue(undefined),
}));

describe('resolveDeprecatedModelId', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(recordDeprecatedModelRequest).mockClear();
  });

  afterEach(() => {
    resetReplacedByOverlay();
    vi.restoreAllMocks();
  });

  describe('a mapping held until its deprecationDate', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('keeps the model through the day before its date and redirects from the date on', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-10T23:59:59Z'));
      expect(resolveDeprecatedModelId('gpt-5')).toBe('gpt-5');
      expect(recordDeprecatedModelRequest).not.toHaveBeenCalled();

      vi.setSystemTime(new Date('2026-12-11T00:00:00Z'));
      expect(resolveDeprecatedModelId('gpt-5')).toBe('gpt-6.2-sol');
    });

    it('keeps Gemini 4 Argon until Google shuts it down, then sends it to Carbon', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-14T23:59:59Z'));
      expect(resolveDeprecatedModelId('gemini-4-argon')).toBe('gemini-4-argon');

      vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));
      expect(resolveDeprecatedModelId('gemini-4-argon')).toBe('gemini-4-carbon');
    });

    it('never holds an id with no table entry, whatever the date', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2020-01-01T00:00:00Z'));
      expect(resolveDeprecatedModelId('gpt-5-chat-latest')).toBe('gpt-5.5');
    });

    it('leaves a held id out of the superseded index until its date', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const gpt5 = { id: 'gpt-5', name: 'GPT-5' } as ModelInfo;
      const sol = { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' } as ModelInfo;
      vi.setSystemTime(new Date('2026-12-10T12:00:00Z'));
      expect(buildSupersededIndex([gpt5, sol], [gpt5, sol]).some(e => e.id === 'gpt-5')).toBe(false);

      vi.setSystemTime(new Date('2026-12-11T12:00:00Z'));
      expect(buildSupersededIndex([gpt5, sol], [sol]).find(e => e.id === 'gpt-5')?.replacementId).toBe('gpt-6.2-sol');
    });
  });

  it('should resolve deprecated Bedrock model IDs', () => {
    expect(resolveDeprecatedModelId('anthropic.claude-3-5-sonnet-20240620-v1:0')).toBe(
      'global.anthropic.claude-sonnet-5-5'
    );
    expect(resolveDeprecatedModelId('us.anthropic.claude-3-5-sonnet-20241022-v2:0')).toBe(
      'global.anthropic.claude-sonnet-5-5'
    );
    expect(resolveDeprecatedModelId('us.anthropic.claude-3-7-sonnet-20250219-v1:0')).toBe(
      'global.anthropic.claude-sonnet-5-5'
    );
    expect(resolveDeprecatedModelId('anthropic.claude-3-haiku-20240307-v1:0')).toBe(
      'global.anthropic.claude-haiku-5-5'
    );
    expect(resolveDeprecatedModelId('anthropic.claude-3-opus-20240229-v1:0')).toBe('global.anthropic.claude-opus-5-5');
    expect(resolveDeprecatedModelId('us.anthropic.claude-3-5-haiku-20241022-v1:0')).toBe(
      'global.anthropic.claude-haiku-5-5'
    );
  });

  it('should resolve deprecated Anthropic-hosted model IDs', () => {
    expect(resolveDeprecatedModelId('claude-3-5-sonnet-20241022')).toBe('claude-sonnet-4-6');
    expect(resolveDeprecatedModelId('claude-3-7-sonnet-20250219')).toBe('claude-sonnet-4-6');
    expect(resolveDeprecatedModelId('claude-sonnet-4-20250514')).toBe('claude-sonnet-4-6');
    expect(resolveDeprecatedModelId('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-5-5');
    expect(resolveDeprecatedModelId('claude-opus-4-20250514')).toBe('claude-opus-4-8');
    expect(resolveDeprecatedModelId('claude-opus-4-1-20250805')).toBe('claude-opus-4-8');
    expect(resolveDeprecatedModelId('claude-3-opus-20240229')).toBe('claude-opus-4-8');
    expect(resolveDeprecatedModelId('claude-3-haiku-20240307')).toBe('claude-haiku-5-5');
    expect(resolveDeprecatedModelId('claude-3-5-haiku-20241022')).toBe('claude-haiku-5-5');
  });

  it('should pass through unknown model IDs unchanged', () => {
    expect(resolveDeprecatedModelId('claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
    expect(resolveDeprecatedModelId('gpt-5.5')).toBe('gpt-5.5');
    expect(resolveDeprecatedModelId('some-future-model')).toBe('some-future-model');
  });

  it('should log a warning when resolving a deprecated model', () => {
    resolveDeprecatedModelId('claude-3-5-sonnet-20241022', 'test-context');

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[model-sunset]'));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('test-context'));
  });

  it('should not log a warning for non-deprecated models', () => {
    resolveDeprecatedModelId('claude-sonnet-4-6');

    expect(console.warn).not.toHaveBeenCalled();
  });

  it('should resolve superseded xAI model IDs to Grok 4.5', () => {
    expect(resolveDeprecatedModelId('grok-3')).toBe('grok-4.5');
    expect(resolveDeprecatedModelId('grok-3-fast')).toBe('grok-4.5');
    expect(resolveDeprecatedModelId('grok-2-1212')).toBe('grok-4.5');
    expect(resolveDeprecatedModelId('grok-2-vision-1212')).toBe('grok-4.5');
    expect(resolveDeprecatedModelId('grok-beta')).toBe('grok-4.5');
    expect(resolveDeprecatedModelId('grok-vision-beta')).toBe('grok-4.5');
  });

  it('maps Grok 3 Mini and Grok 3 Mini Fast to grok-4.5', () => {
    expect(resolveDeprecatedModelId('grok-3-mini-fast')).toBe('grok-4.5');
    expect(resolveDeprecatedModelId('grok-3-mini')).toBe('grok-4.5');
  });

  it('maps Kimi K2.5 to kimi-k3.1-pro', () => {
    expect(resolveDeprecatedModelId('kimi-k2.5')).toBe('kimi-k3.1-pro');
  });

  /**
   * This is the only place the metric can be emitted: getAvailableModels drops
   * every model at or past its deprecationDate, so anything downstream of it has
   * already lost the pinned id.
   */
  describe('staleness metric', () => {
    it('emits one datapoint per resolution, naming the pinned id and its successor', () => {
      resolveDeprecatedModelId('grok-3', 'test-context');

      expect(recordDeprecatedModelRequest).toHaveBeenCalledTimes(1);
      expect(recordDeprecatedModelRequest).toHaveBeenCalledWith('grok-3', 'grok-4.5');
    });

    it('emits the endpoints of a multi-hop chain, not each hop', () => {
      updateReplacedByOverlay({ 'model-a': 'model-b', 'model-b': 'model-c' });

      resolveDeprecatedModelId('model-a');

      expect(recordDeprecatedModelRequest).toHaveBeenCalledTimes(1);
      expect(recordDeprecatedModelRequest).toHaveBeenCalledWith('model-a', 'model-c');
    });

    it('does not emit for a current model', () => {
      resolveDeprecatedModelId('claude-sonnet-4-6');

      expect(recordDeprecatedModelRequest).not.toHaveBeenCalled();
    });
  });
});

/**
 * Drift guards. The bug these prevent: `grok-3` sat in the picker for ten months after
 * Grok 4.5 shipped, with no mapping, so every session pinned to it silently kept running a
 * non-reasoning, non-vision model at 1.5x the price of the current one. Hiding a model from
 * the picker is not enough -- a session's `lastUsedModel` still reaches it.
 *
 * Every backend with a static table, not just xAI: scoping the guard to one adapter is how
 * `kimi-k2.5` shipped hidden with no successor at all, which is worse than the grok-3 case.
 * That id 404s upstream, so the lookup in ChatCompletionProcess missed and the run died with
 * "Invalid LLM backend specified" before the fallback loop could rescue it.
 *
 * The static map is what this asserts on, not `lifecycle.replacedBy`: replacedBy reaches the
 * resolver through the catalog overlay, so it redirects nothing until the seed has been
 * loaded, while the map is the cold-start table that always holds.
 */
/**
 * Deprecated models that predate this guard, exempted so it can be turned on at all. Every
 * one of these is the same latent bug as kimi-k2.5 - a session pinned to it has no successor
 * to land on - and mapping one is a per-model pricing decision (see the "must not silently
 * raise a user's cost" rule in resolveDeprecatedModel), not a mechanical fix. Shrink this
 * list, never grow it: a NEW deprecated model has to carry a mapping, which is what the guard
 * below is for. The paired test fails on an entry that has stopped exempting anything.
 */
const UNMAPPED_LEGACY: ReadonlySet<string> = new Set<string>([
  'gpt-4',
  'gpt-4-turbo',
  'gpt-4.1-nano-2025-04-14',
  'gpt-4.5-preview-2025-02-27',
  'gpt-5.2-chat-latest',
  'o1-2024-12-17',
  'o1-mini-2024-09-12',
  'o1-preview-2024-09-12',
  'o3-2025-04-16',
  'o3-mini-2025-01-31',
  'o4-mini-2025-04-16',
  'gpt-image-1',
  'gpt-image-1-mini',
  'gpt-image-1.5',
  'gemini-1.5-flash',
  'gemini-1.5-flash-8b',
  'gemini-1.5-pro',
  'gemini-2.0-flash-exp',
  'gemini-2.5-flash-preview-09-25',
  'gemini-2.5-pro-preview-05-06',
  'flux-pro',
  // Dated to mirror AWS's lifecycle; no same-family successor on Bedrock to map them to.
  'meta.llama3-8b-instruct-v1:0',
  'meta.llama3-70b-instruct-v1:0',
  'us.meta.llama4-maverick-17b-instruct-v1:0',
  'us.meta.llama4-scout-17b-instruct-v1:0',
  'us.deepseek.r1-v1:0',
]);

/**
 * Redirects that raise the bill and were accepted when added (rationale on each
 * entry in resolveDeprecatedModel.ts): the source is retired or closed upstream
 * and no cheaper successor keeps its intent. Anything not listed must not cost more.
 */
const KNOWN_COST_RAISES: ReadonlySet<string> = new Set<string>([
  'gemini-2.5-flash-lite -> gemini-3.1-flash-lite',
  'grok-3-mini -> grok-4.5',
  'grok-4-0709 -> grok-4.5',
  'gpt-5 -> gpt-6.2-sol',
  'gpt-5-nano -> gpt-6-luna',
  'gemini-2.5-flash-image -> gemini-3.1-flash-image',
]);

describe('DEPRECATED_MODEL_MAP invariants', () => {
  // Every getModelInfo() here returns a static array, so these keys never reach the network.
  // Ollama and LocalImage are absent because their listings are live server calls.
  const staticCatalog = async () => {
    const backends = [
      new OpenAIBackend('test-key-not-used'),
      new AnthropicBackend('test-key-not-used'),
      new UndifferentiatedBedrockBackend(),
      new GeminiBackend('test-key-not-used'),
      new XAIBackend('test-key-not-used'),
      new KimiBackend('test-key-not-used'),
      new DeepSeekBackend('test-key-not-used'),
      new AWSBackend(),
      new BFLBackend('test-key-not-used'),
    ];
    const models = (await Promise.all(backends.map(b => b.getModelInfo()))).flat();
    return {
      models,
      ids: new Set(models.map(m => String(m.id))),
      deprecated: new Set(models.filter(m => m.deprecationDate).map(m => String(m.id))),
      disabled: new Set(models.filter(m => m.disabled).map(m => String(m.id))),
    };
  };

  it('maps every deprecated model so pinned sessions cannot be stranded', async () => {
    const { deprecated } = await staticCatalog();
    const unmapped = [...deprecated].filter(id => !DEPRECATED_MODEL_MAP[id] && !UNMAPPED_LEGACY.has(id));

    expect(
      unmapped,
      `models carrying a deprecationDate with no DEPRECATED_MODEL_MAP entry: ${unmapped.join(', ')}`
    ).toEqual([]);
  });

  it('holds the redirect of every mapped, still-served model until its deprecationDate', async () => {
    const { models } = await staticCatalog();
    const byId = new Map(models.map(m => [String(m.id), m]));
    const unheld = models
      .filter(m => m.deprecationDate && !isModelDeprecated(m) && !m.disabled && DEPRECATED_MODEL_MAP[m.id])
      .filter(m => REDIRECT_NOT_BEFORE[m.id] !== m.deprecationDate)
      .map(m => `${m.id} (${m.deprecationDate})`);
    const drifted = Object.entries(REDIRECT_NOT_BEFORE)
      .filter(
        ([id, date]) => byId.get(id)?.deprecationDate !== date || byId.get(id)?.disabled || !DEPRECATED_MODEL_MAP[id]
      )
      .map(([id, date]) => `${id} (${date})`);

    expect(unheld, `future-dated mappings missing from REDIRECT_NOT_BEFORE: ${unheld.join(', ')}`).toEqual([]);
    expect(drifted, `REDIRECT_NOT_BEFORE entries out of sync with the tables: ${drifted.join(', ')}`).toEqual([]);
  });

  it('agrees with the scheduled image sunsets that image requests resolve through', () => {
    for (const [id, { from, successor }] of Object.entries(SCHEDULED_IMAGE_MODEL_SUNSETS)) {
      expect(DEPRECATED_MODEL_MAP[id], id).toBe(successor);
      expect(REDIRECT_NOT_BEFORE[id], id).toBe(from);
    }
  });

  it('has a scheduled image sunset for every held image redirect', () => {
    const imageIds = new Set<string>(ALL_IMAGE_MODELS);
    for (const [id, date] of Object.entries(REDIRECT_NOT_BEFORE).filter(([id]) => imageIds.has(id))) {
      expect(SCHEDULED_IMAGE_MODEL_SUNSETS[id], id).toEqual({ from: date, successor: DEPRECATED_MODEL_MAP[id] });
    }
  });

  it('keeps the legacy exemption list honest', async () => {
    const { deprecated } = await staticCatalog();
    // An entry that has since been mapped, or whose model has left the tables,
    // is an exemption covering nothing - and a silent widening of the guard's
    // blind spot for whatever id is added next.
    const stale = [...UNMAPPED_LEGACY].filter(id => DEPRECATED_MODEL_MAP[id] || !deprecated.has(id));

    expect(stale, `UNMAPPED_LEGACY entries that no longer exempt anything: ${stale.join(', ')}`).toEqual([]);
  });

  it('never maps a deprecated model to another deprecated model', async () => {
    const { deprecated } = await staticCatalog();

    const badTargets = Object.entries(DEPRECATED_MODEL_MAP)
      .filter(([, target]) => deprecated.has(target))
      .map(([from, target]) => `${from} -> ${target}`);

    expect(badTargets, `mappings pointing at a deprecated model: ${badTargets.join(', ')}`).toEqual([]);
  });

  it('never chains: no target is itself a key, so a redirect is one hop with no loops', () => {
    const chained = Object.entries(DEPRECATED_MODEL_MAP)
      .filter(([, target]) => target in DEPRECATED_MODEL_MAP)
      .map(([from, target]) => `${from} -> ${target}`);

    expect(chained, `mappings whose target is itself redirected: ${chained.join(', ')}`).toEqual([]);
  });

  it('never maps a model to a disabled one, which no caller can run', async () => {
    const { disabled } = await staticCatalog();

    const unreachable = Object.entries(DEPRECATED_MODEL_MAP)
      .filter(([, target]) => disabled.has(target))
      .map(([from, target]) => `${from} -> ${target}`);

    expect(unreachable, `mappings pointing at a disabled model: ${unreachable.join(', ')}`).toEqual([]);
  });

  // Tiered models price a request by its prompt length, so compare the rate each side pays at every
  // tier boundary a request to the source can reach, not just the base tier.
  const costRaisingEdges = (models: ModelInfo[]): string[] => {
    const byId = new Map(models.map(m => [String(m.id), m]));
    const thresholds = (m: ModelInfo) => Object.keys(m.pricing).map(Number);
    // Prices are written as 0.003 / 1000 in one table and 3 / 1e6 in another, so equal rates
    // differ in the last float bit.
    const higher = (a: number, b: number) => a > b * 1.0001;
    return Object.entries(DEPRECATED_MODEL_MAP)
      .filter(([from, to]) => {
        const source = byId.get(from);
        const target = byId.get(to);
        if (!source || !target || source.freeToRun || thresholds(source).length === 0) return false;
        if (thresholds(target).length === 0) return !target.freeToRun;
        const sourceMax = Math.max(...thresholds(source));
        const points = [...thresholds(source), ...thresholds(target)]
          .flatMap(t => [t, t + 1])
          .filter(t => t <= sourceMax);
        return points.some(tokens => {
          const s = source.pricing[pricingTierForTokens(source, tokens)!];
          const t = target.pricing[pricingTierForTokens(target, tokens)!];
          return higher(t.input, s.input) || higher(t.output, s.output);
        });
      })
      .map(([from, to]) => `${from} -> ${to}`);
  };

  it('never redirects a model to a successor that costs more per token, at any prompt length', async () => {
    const { models } = await staticCatalog();
    const raises = costRaisingEdges(models).filter(edge => !KNOWN_COST_RAISES.has(edge));

    expect(raises, `mappings whose target costs more than its source: ${raises.join(', ')}`).toEqual([]);
  });

  it('lists only allowlisted cost raises that are still mapped and still raise cost', async () => {
    const { models } = await staticCatalog();
    const raising = new Set(costRaisingEdges(models));
    const stale = [...KNOWN_COST_RAISES].filter(edge => !raising.has(edge));

    expect(stale, `remove these from KNOWN_COST_RAISES: ${stale.join(', ')}`).toEqual([]);
  });

  it('maps only to models that exist in the catalog', async () => {
    const { ids } = await staticCatalog();

    const dangling = Object.entries(DEPRECATED_MODEL_MAP)
      .filter(([, target]) => !ids.has(target))
      .map(([from, target]) => `${from} -> ${target}`);

    expect(dangling, `mappings whose target is not in any adapter table: ${dangling.join(', ')}`).toEqual([]);
  });
});

it.each([
  ['gemini-2.5-pro', 'gemini-3.8-flash'],
  ['gemini-2.5-flash-lite', 'gemini-3.1-flash-lite'],
])('maps retired %s to %s', (retired, successor) => {
  expect(DEPRECATED_MODEL_MAP[retired]).toBe(successor);
});

describe('Gemini 2.5 Flash retirement', () => {
  // getModelInfo() returns a static array, so this key is never used for a network call.
  const geminiModels = () => new GeminiBackend('test-key-not-used').getModelInfo();

  it('keeps gemini-2.5-flash out of the picker', async () => {
    const model = (await geminiModels()).find(m => m.id === 'gemini-2.5-flash');

    expect(model).toBeDefined();
    expect(isModelDeprecated(model as ModelInfo)).toBe(true);
  });

  it('resolves a pinned gemini-2.5-flash to a model the picker still offers', async () => {
    const resolved = resolveDeprecatedModelId('gemini-2.5-flash');
    const replacement = (await geminiModels()).find(m => m.id === resolved);

    expect(resolved).not.toBe('gemini-2.5-flash');
    expect(replacement).toBeDefined();
    expect(isModelDeprecated(replacement as ModelInfo)).toBe(false);
  });
});

describe('Bedrock Claude retirements', () => {
  const bedrockModels = () => new UndifferentiatedBedrockBackend().getModelInfo();
  const now = new Date('2026-10-15T00:00:00Z');

  it.each([
    ['us.anthropic.claude-opus-4-20250514-v1:0', 'global.anthropic.claude-opus-5-5'],
    ['us.anthropic.claude-sonnet-4-20250514-v1:0', 'global.anthropic.claude-sonnet-5-5'],
    ['anthropic.claude-3-haiku-20240307-v1:0', 'global.anthropic.claude-haiku-5-5'],
  ])('drops %s from the table and resolves a pin to %s, a live successor', async (retired, successor) => {
    const models = await bedrockModels();

    expect(models.some(m => m.id === retired)).toBe(false);
    expect(resolveDeprecatedModelId(retired)).toBe(successor);
    const resolved = models.find(m => m.id === successor) as ModelInfo;
    expect(isModelDeprecated(resolved, now)).toBe(false);
    expect(resolved.disabled).toBeFalsy();
  });

  it('maps Bedrock Sonnet 4.5, Legacy on Bedrock, to the live Sonnet 5.5 profile', async () => {
    const models = await bedrockModels();
    const successor = models.find(m => m.id === 'global.anthropic.claude-sonnet-5-5') as ModelInfo;

    expect(resolveDeprecatedModelId('us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe(successor.id);
    expect(isModelDeprecated(successor, now)).toBe(false);
    expect(successor.disabled).toBeFalsy();
  });

  it('hides Opus 4.1 via disabled (Legacy lapse) and maps a pin to a live successor', async () => {
    const models = await bedrockModels();
    const opus41 = models.find(m => m.id === 'us.anthropic.claude-opus-4-1-20250805-v1:0') as ModelInfo;

    expect(opus41.disabled).toBe(true);
    expect(opus41.disabledReason).toBe('Legacy on Bedrock; account access lapsed after inactivity');
    expect(opus41.deprecationDate).toBe('2027-01-08');
    expect(resolveDeprecatedModelId(opus41.id)).toBe('global.anthropic.claude-opus-5-5');
  });
});

describe('resolveDeprecatedModelId with the catalog overlay', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    resetReplacedByOverlay();
    vi.restoreAllMocks();
  });

  it('lets a catalog successor beat the static map for the same id', () => {
    updateReplacedByOverlay({ 'claude-3-5-sonnet-20241022': 'claude-sonnet-5' });
    expect(resolveDeprecatedModelId('claude-3-5-sonnet-20241022')).toBe('claude-sonnet-5');
  });

  it('accepts either a Map or a plain record, replacing the previous overlay wholesale', () => {
    updateReplacedByOverlay(new Map([['a', 'b']]));
    expect(resolveDeprecatedModelId('a')).toBe('b');

    updateReplacedByOverlay({ c: 'd' });
    // 'a' is gone from the overlay, so it falls through to the static map (a miss).
    expect(resolveDeprecatedModelId('a')).toBe('a');
    expect(resolveDeprecatedModelId('c')).toBe('d');
  });

  it('follows a chain across both tables and warns once, naming the endpoints', () => {
    // b is a static-map entry, so the chain crosses tables mid-walk.
    updateReplacedByOverlay({ a: 'claude-3-5-sonnet-20241022' });
    expect(resolveDeprecatedModelId('a', 'chain-test')).toBe('claude-sonnet-4-6');

    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('a -> claude-sonnet-4-6'));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('chain-test'));
  });

  it('terminates on a cycle, returning the last new id rather than looping', () => {
    updateReplacedByOverlay({ a: 'b', b: 'a' });
    expect(resolveDeprecatedModelId('a')).toBe('b');
    expect(resolveDeprecatedModelId('b')).toBe('a');
  });

  it('stops at the hop cap on a runaway chain', () => {
    updateReplacedByOverlay({ a: 'b', b: 'c', c: 'd', d: 'e', e: 'f', f: 'g', g: 'h' });
    // Five hops from a: b, c, d, e, f.
    expect(resolveDeprecatedModelId('a')).toBe('f');
  });

  it('keeps the previous overlay when the caller never refreshes it (catalog fetch failure)', () => {
    updateReplacedByOverlay({ a: 'b' });
    // A failing catalog read never calls the updater at all.
    expect(resolveDeprecatedModelId('a')).toBe('b');
  });
});

describe('buildSupersededIndex', () => {
  const model = (id: string, name: string) => ({ id, name }) as ModelInfo;

  afterEach(() => resetReplacedByOverlay());

  it('names a pin the deprecation filter already hid, from the pre-filter list', () => {
    const allModels = [model('grok-3', 'Grok 3'), model('grok-4.5', 'Grok 4.5')];
    const currentModels = [model('grok-4.5', 'Grok 4.5')];

    expect(buildSupersededIndex(allModels, currentModels)).toContainEqual({
      id: 'grok-3',
      name: 'Grok 3',
      replacementId: 'grok-4.5',
      replacementName: 'Grok 4.5',
    });
  });

  it('falls back to the raw id when this deployment never listed the model', () => {
    const currentModels = [model('grok-4.5', 'Grok 4.5')];

    expect(buildSupersededIndex([], currentModels)).toContainEqual({
      id: 'grok-3',
      name: 'grok-3',
      replacementId: 'grok-4.5',
      replacementName: 'Grok 4.5',
    });
  });

  it('drops mappings whose replacement this deployment cannot run, so no prompt is dead', () => {
    // No xAI credentials: grok-4.5 is absent, so every grok mapping must drop out.
    const index = buildSupersededIndex([], [model('claude-sonnet-4-6', 'Claude Sonnet 4.6')]);

    expect(index.some(e => e.replacementId === 'grok-4.5')).toBe(false);
    expect(index.map(e => e.id)).toContain('claude-3-5-sonnet-20241022');
  });

  it('offers the catalog successor over the static map, matching what a pinned request resolves to', () => {
    updateReplacedByOverlay({ 'claude-3-5-sonnet-20241022': 'claude-sonnet-5' });
    const current = [model('claude-sonnet-5', 'Claude Sonnet 5'), model('claude-sonnet-4-6', 'Claude Sonnet 4.6')];

    const entry = buildSupersededIndex([], current).find(e => e.id === 'claude-3-5-sonnet-20241022');
    expect(entry).toMatchObject({ replacementId: 'claude-sonnet-5', replacementName: 'Claude Sonnet 5' });
  });

  it('includes catalog-only ids that the static map has never heard of', () => {
    updateReplacedByOverlay({ 'some-catalog-model': 'grok-4.5' });

    const index = buildSupersededIndex(
      [model('some-catalog-model', 'Some Catalog Model')],
      [model('grok-4.5', 'Grok 4.5')]
    );
    expect(index).toContainEqual({
      id: 'some-catalog-model',
      name: 'Some Catalog Model',
      replacementId: 'grok-4.5',
      replacementName: 'Grok 4.5',
    });
  });

  it('follows a multi-hop chain to the id the resolver would land on', () => {
    updateReplacedByOverlay({ a: 'b', b: 'grok-4.5' });

    const entry = buildSupersededIndex([], [model('grok-4.5', 'Grok 4.5')]).find(e => e.id === 'a');
    expect(entry?.replacementId).toBe('grok-4.5');
  });

  it('emits no [model-sunset] warnings: an index build is not traffic being redirected', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    buildSupersededIndex([], [model('grok-4.5', 'Grok 4.5')]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('catalogSuccessors', () => {
  it('takes replacedBy only from sunset models: an active plan is not a redirect', () => {
    const successors = catalogSuccessors(
      new Map([
        ['dep', { status: 'deprecated', replacedBy: 'next' }],
        ['ret', { status: 'retired', replacedBy: 'next' }],
        ['live', { status: 'active', replacedBy: 'next' }],
        ['silent', { status: 'deprecated' }],
      ])
    );

    expect([...successors]).toEqual([
      ['dep', 'next'],
      ['ret', 'next'],
    ]);
  });

  it('holds a deprecated row with a future deprecationDate until that UTC day', () => {
    const lifecycles = new Map([
      ['soon', { status: 'deprecated', deprecationDate: '2027-01-14', replacedBy: 'next' }],
      ['gone', { status: 'retired', deprecationDate: '2027-01-14', replacedBy: 'next' }],
    ]);

    expect([...catalogSuccessors(lifecycles, new Date('2027-01-13T23:59:59Z'))]).toEqual([['gone', 'next']]);
    expect([...catalogSuccessors(lifecycles, new Date('2027-01-14T00:00:00Z'))]).toEqual([
      ['soon', 'next'],
      ['gone', 'next'],
    ]);
  });

  it('skips a successor chat cannot call, and keeps sunset or code-only targets', () => {
    const successors = catalogSuccessors(
      new Map([
        ['to-dedicated', { status: 'retired', replacedBy: 'deep-research-preview-04-2026' }],
        ['to-discovered', { status: 'retired', replacedBy: 'found' }],
        ['to-deprecated', { status: 'retired', replacedBy: 'old' }],
        ['to-code-only', { status: 'retired', replacedBy: 'no-row' }],
        ['found', { status: 'discovered' }],
        ['old', { status: 'deprecated' }],
      ])
    );

    expect([...successors]).toEqual([
      ['to-deprecated', 'old'],
      ['to-code-only', 'no-row'],
    ]);
  });
});
