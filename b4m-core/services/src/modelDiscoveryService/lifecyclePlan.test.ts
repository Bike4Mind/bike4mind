import {
  ModelBackend,
  successorCostDelta,
  type IModelCatalogRow,
  type IModelDiscoveryState,
  type ModelInfo,
  type ModelRecord,
} from '@bike4mind/common';
import { mergeCatalogWithDrops, type ResolvedCatalogRecord } from '@bike4mind/llm-adapters';
import { describe, expect, it } from 'vitest';
import { testCredentials, testRecord } from './__fixtures__/fakes';
import { planCatalogWrites, type CatalogWritePlan } from './catalogWrite';
import {
  ABSENCE_NOTE_PREFIX,
  detectParserRowShifts,
  knownSuccessorFrom,
  planLifecycle,
  planLifecycleSignals,
  verifyReplacement,
  type LifecyclePlanInput,
} from './lifecyclePlan';
import type { DiscoveredModel, PerTokenRates, SourceContribution } from './types';

const RUN_AT = new Date('2026-07-26T10:00:00Z');
const HOUR = 60 * 60_000;

const resolved = (record: Partial<ModelRecord> & { id: string }): [string, ResolvedCatalogRecord] => [
  record.id,
  { modelId: record.id, record: record as Record<string, unknown>, ownedGroups: ['identity', 'lifecycle'] },
];

/** An active catalog model on the OpenAI backend, priced unless a test says otherwise. */
const active = (id: string, overrides: Partial<ModelRecord> = {}) =>
  resolved({ ...testRecord({ id, name: id }), lifecycle: { status: 'active' }, ...overrides });

const emptyPlan = (): CatalogWritePlan => ({ diff: [], rows: [], dropped: [], sightedModelIds: new Set() });

const rates = (entries: Record<string, [number, number]>): Map<string, PerTokenRates> =>
  new Map(Object.entries(entries).map(([modelId, [input, output]]) => [modelId, { input, output }]));

const state = (overrides: Partial<IModelDiscoveryState> & { modelId: string }): IModelDiscoveryState => ({
  missCount: 0,
  createdAt: RUN_AT,
  updatedAt: RUN_AT,
  ...overrides,
});

const plan = (overrides: Partial<LifecyclePlanInput> = {}) =>
  planLifecycle({
    catalogPlan: emptyPlan(),
    base: new Map(),
    docs: new Map(),
    missed: [],
    statesBeforeRun: new Map(),
    ratesInForce: new Map(),
    autoRemap: 'suggest',
    operatorOwnedModelIds: new Set(),
    runStartedAt: RUN_AT,
    runId: 'run-1',
    ...overrides,
  });

/** The catalog plan a run would produce from these source records. */
const catalogPlan = (contributions: SourceContribution[], base: Map<string, ResolvedCatalogRecord>) =>
  planCatalogWrites({
    contributions,
    base,
    coveredBackends: new Set<string>([ModelBackend.OpenAI]),
    providerSourceNames: new Set(['openai']),
    operatorOwnedModelIds: new Set(),
    credentials: testCredentials(),
    policy: 'priced',
    runStartedAt: RUN_AT,
    runId: 'run-1',
  });

const provider = (name: string, records: DiscoveredModel[]): SourceContribution => ({
  name,
  kind: 'provider',
  records,
});

const aggregator = (name: string, records: DiscoveredModel[]): SourceContribution => ({
  name,
  kind: 'aggregator',
  records,
});

describe('planLifecycleSignals', () => {
  it.each([undefined, 'active'] as const)(
    'queues aggregator dates with status %s without scheduling a hide',
    status => {
      const base = new Map([active('gpt-5')]);
      const signals = planLifecycleSignals({
        contributions: [
          aggregator('litellm', [
            {
              modelId: 'gpt-5',
              patch: { lifecycle: { status, deprecationDate: '2026-08-10' }, contextWindow: 200_000 },
              lifecycleEvidence: 'typed',
            },
          ]),
        ],
        catalogModelIds: new Set(base.keys()),
      });
      expect(signals.contributions[0].records[0].patch).toEqual({ contextWindow: 200_000 });
      const result = plan({
        catalogPlan: catalogPlan(signals.contributions, base),
        base,
        aggregatorSunsets: signals.aggregatorSunsets,
      });
      expect(result.transitions).toEqual([]);
      expect(result.rows.every(row => row.patch.lifecycle?.deprecationDate === undefined)).toBe(true);
      expect(result.suggestions).toContainEqual(
        expect.objectContaining({
          modelId: 'gpt-5',
          status: 'active',
          deprecationDate: '2026-08-10',
          source: 'litellm',
        })
      );
    }
  );

  it('keeps a provider date-only announcement authoritative', () => {
    const lifecycle = { deprecationDate: '2026-08-10' };
    const signals = planLifecycleSignals({
      contributions: [provider('openai', [{ modelId: 'gpt-5', patch: { lifecycle }, lifecycleEvidence: 'typed' }])],
    });
    expect(signals.contributions[0].records[0].patch.lifecycle).toEqual(lifecycle);
  });

  it('marks a date-only aggregator suggestion active when the held model has no lifecycle status', () => {
    // With no held lifecycle, accept would default to 'deprecated' and hide the model now.
    const result = plan({
      base: new Map([active('gpt-5', { lifecycle: {} })]),
      aggregatorSunsets: new Map([
        ['gpt-5', { modelId: 'gpt-5', source: 'litellm', lifecycle: { deprecationDate: '2027-01-01' } }],
      ]),
    });
    expect(result.suggestions).toEqual([
      expect.objectContaining({ modelId: 'gpt-5', status: 'active', deprecationDate: '2027-01-01' }),
    ]);
  });

  it('does not requeue aggregator dates the catalog already confirms', () => {
    const base = new Map([
      active('gpt-5', {
        lifecycle: { status: 'active', deprecationDate: '2027-01-01', retirementDate: '2027-02-01' },
      }),
    ]);
    const result = plan({
      base,
      aggregatorSunsets: new Map([
        ['gpt-5', { modelId: 'gpt-5', source: 'litellm', lifecycle: { deprecationDate: '2027-01-01' } }],
      ]),
    });
    expect(result.suggestions).toEqual([]);
  });

  const deprecated = (evidence?: 'typed' | 'docs'): DiscoveredModel => ({
    modelId: 'gpt-5',
    patch: { lifecycle: { status: 'deprecated', deprecationDate: '2026-08-10', replacedBy: 'gpt-6' } },
    ...(evidence ? { lifecycleEvidence: evidence } : {}),
  });

  it('keeps a typed lifecycle in the overlay', () => {
    const signals = planLifecycleSignals({ contributions: [provider('bedrock', [deprecated('typed')])] });

    expect(signals.contributions[0].records[0].patch.lifecycle).toMatchObject({ status: 'deprecated' });
    expect(signals.docs.size).toBe(0);
  });

  it('withholds an uncorroborated docs lifecycle from the overlay', () => {
    const signals = planLifecycleSignals({ contributions: [provider('anthropic', [deprecated('docs')])] });

    expect(signals.contributions[0].records[0].patch).not.toHaveProperty('lifecycle');
    expect(signals.docs.get('gpt-5')).toMatchObject({ source: 'anthropic', corroborated: false });
  });

  it('treats an unmarked lifecycle as docs-tier', () => {
    const signals = planLifecycleSignals({ contributions: [provider('anthropic', [deprecated()])] });

    expect(signals.contributions[0].records[0].patch).not.toHaveProperty('lifecycle');
  });

  it('lets a corroborated docs lifecycle through without its replacedBy', () => {
    const signals = planLifecycleSignals({
      contributions: [
        provider('anthropic', [deprecated('docs')]),
        aggregator('litellm', [
          { modelId: 'gpt-5', patch: { lifecycle: { status: 'deprecated' } }, lifecycleEvidence: 'typed' },
        ]),
      ],
    });

    const anthropic = signals.contributions.find(contribution => contribution.name === 'anthropic');
    // The dates are what docs corroboration is for; replacedBy stays behind the remap gate.
    expect(anthropic?.records[0].patch.lifecycle).toEqual({ status: 'deprecated', deprecationDate: '2026-08-10' });
    expect(signals.docs.get('gpt-5')?.corroborated).toBe(true);
  });

  const providerPage: DiscoveredModel = {
    modelId: 'gpt-5',
    patch: {
      lifecycle: {
        status: 'deprecated',
        deprecationDate: '2026-08-10',
        retirementDate: '2026-11-30',
        replacedBy: 'gpt-6',
      },
    },
    lifecycleEvidence: 'docs',
  };
  const typedDate = (modelId = 'gpt-5'): DiscoveredModel => ({
    modelId,
    patch: { lifecycle: { deprecationDate: '2026-08-10' } },
    lifecycleEvidence: 'typed',
  });

  it('writes a provider page sunset when a typed feed announces a date for the model', () => {
    const signals = planLifecycleSignals({
      contributions: [provider('anthropic', [providerPage]), aggregator('litellm', [typedDate()])],
    });

    const anthropic = signals.contributions.find(contribution => contribution.name === 'anthropic');
    const litellm = signals.contributions.find(contribution => contribution.name === 'litellm');
    expect(anthropic?.records[0].patch.lifecycle).toEqual({
      status: 'deprecated',
      deprecationDate: '2026-08-10',
      retirementDate: '2026-11-30',
    });
    expect(signals.docs.get('gpt-5')?.corroborated).toBe(true);
    expect(litellm?.records[0].patch).not.toHaveProperty('lifecycle');
  });

  it('lets a corroborated provider page replace an uncorroborated first writer for the same model', () => {
    const stalePage: DiscoveredModel = {
      ...providerPage,
      patch: { lifecycle: { status: 'deprecated', deprecationDate: '2026-01-01' } },
    };
    const signals = planLifecycleSignals({
      contributions: [
        provider('anthropic-mirror', [stalePage]),
        provider('anthropic', [providerPage]),
        aggregator('litellm', [typedDate()]),
      ],
    });

    expect(signals.docs.get('gpt-5')).toMatchObject({ source: 'anthropic', corroboration: 'provider-date' });
  });

  it('still withholds a provider page sunset with no typed date anywhere', () => {
    const signals = planLifecycleSignals({ contributions: [provider('anthropic', [providerPage])] });

    expect(signals.contributions[0].records[0].patch).not.toHaveProperty('lifecycle');
    expect(signals.docs.get('gpt-5')?.corroborated).toBe(false);
  });

  it('withholds a provider page sunset when the typed date disagrees with its dates', () => {
    const signals = planLifecycleSignals({
      contributions: [
        provider('anthropic', [providerPage]),
        aggregator('litellm', [
          { modelId: 'gpt-5', patch: { lifecycle: { deprecationDate: '2027-01-15' } }, lifecycleEvidence: 'typed' },
        ]),
      ],
    });

    const anthropic = signals.contributions.find(contribution => contribution.name === 'anthropic');
    expect(anthropic?.records[0].patch).not.toHaveProperty('lifecycle');
    expect(signals.docs.get('gpt-5')?.corroborated).toBe(false);
  });

  it('accepts a typed date that matches the page retirement date', () => {
    const signals = planLifecycleSignals({
      contributions: [
        provider('anthropic', [providerPage]),
        aggregator('litellm', [
          { modelId: 'gpt-5', patch: { lifecycle: { deprecationDate: '2026-11-30' } }, lifecycleEvidence: 'typed' },
        ]),
      ],
    });

    expect(signals.docs.get('gpt-5')?.corroborated).toBe(true);
  });

  it('does not let a typed date on a different model corroborate the page', () => {
    const signals = planLifecycleSignals({
      contributions: [provider('anthropic', [providerPage]), aggregator('litellm', [typedDate('gpt-4o')])],
    });

    expect(signals.docs.get('gpt-5')?.corroborated).toBe(false);
  });

  it('does not let an aggregator docs page corroborate itself', () => {
    const signals = planLifecycleSignals({
      contributions: [aggregator('scraper', [providerPage]), aggregator('litellm', [typedDate()])],
    });

    const scraper = signals.contributions.find(contribution => contribution.name === 'scraper');
    expect(scraper?.records[0].patch).not.toHaveProperty('lifecycle');
    expect(signals.docs.get('gpt-5')?.corroborated).toBe(false);
  });

  it('does not treat a typed active status as corroboration', () => {
    const signals = planLifecycleSignals({
      contributions: [
        provider('anthropic', [deprecated('docs')]),
        aggregator('litellm', [
          { modelId: 'gpt-5', patch: { lifecycle: { status: 'active' } }, lifecycleEvidence: 'typed' },
        ]),
      ],
    });

    const anthropic = signals.contributions.find(contribution => contribution.name === 'anthropic');
    expect(anthropic?.records[0].patch).not.toHaveProperty('lifecycle');
  });

  it('drops every docs signal of a source whose parser shifted, suggestions included', () => {
    const signals = planLifecycleSignals({
      contributions: [provider('anthropic', [deprecated('docs')])],
      droppedDocsSources: new Set(['anthropic']),
    });

    expect(signals.contributions[0].records[0].patch).not.toHaveProperty('lifecycle');
    expect(signals.docs.size).toBe(0);
  });

  it('leaves records with no lifecycle untouched', () => {
    const record: DiscoveredModel = { modelId: 'gpt-6', patch: { contextWindow: 400_000 } };
    const signals = planLifecycleSignals({ contributions: [provider('openai', [record])] });

    expect(signals.contributions[0].records[0]).toBe(record);
  });

  describe('aggregator sunsets of a held model', () => {
    const aggregatorSunset = (name: string) =>
      aggregator(name, [
        {
          modelId: 'gpt-5',
          patch: { lifecycle: { status: 'deprecated', deprecationDate: '2026-01-01' } },
          lifecycleEvidence: 'typed',
        },
      ]);
    const listed = provider('openai', [{ modelId: 'gpt-5', patch: { contextWindow: 400_000 } }]);
    const held = new Set(['gpt-5']);
    const lifecycleFrom = (signals: ReturnType<typeof planLifecycleSignals>, name: string) =>
      signals.contributions.find(contribution => contribution.name === name)?.records[0].patch.lifecycle;

    it('withholds a lone aggregator sunset while the provider still lists the model', () => {
      const signals = planLifecycleSignals({
        contributions: [listed, aggregatorSunset('litellm')],
        catalogModelIds: held,
      });

      expect(lifecycleFrom(signals, 'litellm')).toBeUndefined();
      expect(signals.aggregatorSunsets.get('gpt-5')).toMatchObject({
        source: 'litellm',
        lifecycle: { status: 'deprecated', deprecationDate: '2026-01-01' },
      });
    });

    it('fails closed when the catalog ids are not supplied', () => {
      const signals = planLifecycleSignals({ contributions: [listed, aggregatorSunset('models.dev')] });

      expect(lifecycleFrom(signals, 'models.dev')).toBeUndefined();
      expect(signals.aggregatorSunsets.has('gpt-5')).toBe(true);
    });

    it('writes it when both aggregators agree', () => {
      const signals = planLifecycleSignals({
        contributions: [listed, aggregatorSunset('litellm'), aggregatorSunset('models.dev')],
        catalogModelIds: held,
      });

      expect(lifecycleFrom(signals, 'litellm')).toMatchObject({ status: 'deprecated' });
      expect(lifecycleFrom(signals, 'models.dev')).toMatchObject({ status: 'deprecated' });
      expect(signals.aggregatorSunsets.size).toBe(0);
    });

    it('writes it when the provider sunsets the model too', () => {
      const signals = planLifecycleSignals({
        contributions: [
          provider('openai', [
            { modelId: 'gpt-5', patch: { lifecycle: { status: 'deprecated' } }, lifecycleEvidence: 'typed' },
          ]),
          aggregatorSunset('litellm'),
        ],
        catalogModelIds: held,
      });

      expect(lifecycleFrom(signals, 'litellm')).toMatchObject({ status: 'deprecated' });
      expect(signals.aggregatorSunsets.size).toBe(0);
    });

    it('leaves a model the catalog does not hold yet alone', () => {
      const signals = planLifecycleSignals({
        contributions: [listed, aggregatorSunset('litellm')],
        catalogModelIds: new Set(),
      });

      expect(lifecycleFrom(signals, 'litellm')).toMatchObject({ status: 'deprecated' });
      expect(signals.aggregatorSunsets.size).toBe(0);
    });

    it('queues the withheld sunset as a suggestion rather than a transition', () => {
      const signals = planLifecycleSignals({
        contributions: [listed, aggregatorSunset('litellm')],
        catalogModelIds: held,
      });
      const base = new Map([active('gpt-5')]);

      const result = plan({
        catalogPlan: catalogPlan(signals.contributions, base),
        base,
        aggregatorSunsets: signals.aggregatorSunsets,
      });

      expect(result.transitions).toEqual([]);
      expect(result.rows.some(row => row.patch.lifecycle?.status === 'deprecated')).toBe(false);
      expect(result.suggestions).toEqual([
        expect.objectContaining({
          modelId: 'gpt-5',
          status: 'deprecated',
          deprecationDate: '2026-01-01',
          source: 'litellm',
        }),
      ]);
    });
  });

  describe('providerUndated', () => {
    const active = (patch: Record<string, unknown> = {}, evidence?: 'typed' | 'docs'): DiscoveredModel => ({
      modelId: 'claude-x',
      patch: { lifecycle: { status: 'active', ...patch } },
      ...(evidence ? { lifecycleEvidence: evidence } : {}),
    });

    it('names the provider that reports a model active with no deprecation date, docs-tier included', () => {
      const docs = planLifecycleSignals({ contributions: [provider('anthropic', [active({}, 'docs')])] });
      const typed = planLifecycleSignals({ contributions: [provider('bedrock', [active({}, 'typed')])] });

      expect(docs.providerUndated).toEqual(new Map([['claude-x', ['anthropic']]]));
      // The docs claim itself still never reaches the overlay.
      expect(docs.contributions[0].records[0].patch).not.toHaveProperty('lifecycle');
      expect(typed.providerUndated).toEqual(new Map([['claude-x', ['bedrock']]]));
    });

    it('ignores an aggregator, a dated or sunset claim, and a source whose parser shifted', () => {
      const signals = planLifecycleSignals({
        contributions: [
          aggregator('litellm', [active({}, 'typed')]),
          provider('openai', [{ ...active({ deprecationDate: '2027-01-01' }, 'typed'), modelId: 'dated' }]),
          provider('bedrock', [{ ...deprecated('typed'), modelId: 'sunset' }]),
        ],
      });
      const shifted = planLifecycleSignals({
        contributions: [provider('anthropic', [active({}, 'docs')])],
        droppedDocsSources: new Set(['anthropic']),
      });

      expect(signals.providerUndated.size).toBe(0);
      expect(shifted.providerUndated.size).toBe(0);
    });
  });
});

describe('detectParserRowShifts', () => {
  it('flags a move past the tolerance in either direction', () => {
    const shifts = detectParserRowShifts(
      new Map([['anthropic', { deprecations: 4, pricing: 30 }]]),
      new Map([['anthropic', { deprecations: 10, pricing: 28 }]])
    );

    expect(shifts).toEqual([{ source: 'anthropic', parser: 'deprecations', previous: 10, current: 4 }]);
  });

  it('compares nothing without a previous count', () => {
    expect(detectParserRowShifts(new Map([['anthropic', { deprecations: 4 }]]), new Map())).toEqual([]);
    expect(
      detectParserRowShifts(new Map([['anthropic', { pricing: 4 }]]), new Map([['anthropic', { deprecations: 10 }]]))
    ).toEqual([]);
  });
});

describe('planLifecycle absence graduation', () => {
  const base = new Map([active('gpt-5')]);
  const twoDaysAgo = new Date(RUN_AT.getTime() - 48 * HOUR);

  it('does not transition on the second miss', () => {
    const result = plan({
      base,
      missed: ['gpt-5'],
      statesBeforeRun: new Map([['gpt-5', state({ modelId: 'gpt-5', missCount: 1, firstMissAt: twoDaysAgo })]]),
    });

    expect(result.transitions).toEqual([]);
    expect(result.rows).toEqual([]);
  });

  it('deprecates on the third miss once the streak spans 48h', () => {
    const result = plan({
      base,
      missed: ['gpt-5'],
      statesBeforeRun: new Map([['gpt-5', state({ modelId: 'gpt-5', missCount: 2, firstMissAt: twoDaysAgo })]]),
    });

    expect(result.transitions).toEqual([
      {
        modelId: 'gpt-5',
        from: 'active',
        to: 'deprecated',
        signal: 'absence',
        deprecationDate: '2026-07-26',
        retirementDate: undefined,
        replacedBy: undefined,
        autoApplied: false,
      },
    ]);
    expect(result.wouldDeprecate).toEqual(['gpt-5']);
    expect(result.rows[0]).toMatchObject({
      modelId: 'gpt-5',
      source: 'discovery',
      ownedGroups: ['lifecycle'],
      note: `${ABSENCE_NOTE_PREFIX}${RUN_AT.toISOString()}`,
      runId: 'run-1',
    });
    expect(result.rows[0].patch).toMatchObject({ lifecycle: { status: 'deprecated', deprecationDate: '2026-07-26' } });
    expect(result.diff[0]).toMatchObject({ modelId: 'gpt-5', kind: 'updated', changedKeys: ['lifecycle'] });
  });

  it('keeps the superseded row credits on the row it appends, crediting the lifecycle it moves to absence', () => {
    const held = new Map<string, ResolvedCatalogRecord>([
      [
        'gpt-5',
        {
          modelId: 'gpt-5',
          record: {
            ...testRecord({ id: 'gpt-5', name: 'GPT-5' }),
            lifecycle: { status: 'discovered' },
            autoDisabled: true,
            autoDisabledReason: 'not entitled in this AWS account',
          },
          ownedGroups: ['identity', 'lifecycle', 'availability'],
        },
      ],
    ]);
    const credits = [
      { group: 'identity' as const, source: 'bedrock' },
      { group: 'lifecycle' as const, source: 'bedrock' },
      { group: 'availability' as const, source: 'bedrock' },
    ];

    const result = plan({
      base: held,
      priorDiscoveryGroups: new Map([['gpt-5', ['identity', 'lifecycle', 'availability'] as const]]),
      priorContributors: new Map([['gpt-5', credits]]),
      missed: ['gpt-5'],
      statesBeforeRun: new Map([['gpt-5', state({ modelId: 'gpt-5', missCount: 2, firstMissAt: twoDaysAgo })]]),
    });

    expect(result.rows[0].contributors).toEqual([
      { group: 'identity', source: 'bedrock' },
      { group: 'lifecycle', source: 'absence' },
      { group: 'availability', source: 'bedrock' },
    ]);

    // Blanket-crediting discovery would let the read path reclaim the group as its own verdict and
    // serve a model the provider declared uncallable.
    const curated: ModelInfo = {
      id: 'gpt-5' as ModelInfo['id'],
      type: 'text',
      name: 'GPT-5',
      backend: ModelBackend.OpenAI,
      contextWindow: 400_000,
      max_tokens: 8_192,
      pricing: {},
      can_stream: true,
      supportsTools: true,
      supportsImageVariation: false,
      rank: 1,
      description: 'the curated description',
    };
    const { models } = mergeCatalogWithDrops([curated], result.rows as unknown as IModelCatalogRow[], {
      apiKeys: null,
      isSelfHost: false,
      bedrockReachable: true,
    });

    expect(models[0]).toMatchObject({ disabled: true, disabledReason: 'not entitled in this AWS account' });
  });

  it('folds the graduation into a catalog row the same run already planned', () => {
    // The reachable shape: an aggregator still lists a model the provider
    // dropped, so the same model has a catalog row AND an absence graduation.
    // Two rows would carry the same (modelId, effectiveFrom) and the unique
    // index would drop the second one silently, losing the deprecation while
    // the report insisted it landed.
    const catalog = catalogPlan(
      [aggregator('models.dev', [{ modelId: 'gpt-5', patch: { maxOutputTokens: 64_000 } }])],
      base
    );
    const result = plan({
      base,
      catalogPlan: catalog,
      missed: ['gpt-5'],
      statesBeforeRun: new Map([['gpt-5', state({ modelId: 'gpt-5', missCount: 2, firstMissAt: twoDaysAgo })]]),
    });

    expect(catalog.rows).toHaveLength(1);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].ownedGroups).toContain('lifecycle');
    expect(result.rows[0].patch.lifecycle).toMatchObject({ status: 'deprecated', deprecationDate: '2026-07-26' });
    expect(result.rows[0].note).toContain(ABSENCE_NOTE_PREFIX);
    expect(result.rows[0].contributors).toContainEqual({ group: 'lifecycle', source: 'absence' });
    expect(result.diff).toHaveLength(1);
    expect(result.diff[0].changedKeys).toContain('lifecycle');
  });

  it('keeps the source credit when the folded row already reports a sunset', () => {
    const catalog = catalogPlan(
      [
        aggregator('models.dev', [
          {
            modelId: 'gpt-5',
            patch: { lifecycle: { status: 'deprecated', deprecationDate: '2026-01-01' } },
            lifecycleEvidence: 'typed',
          },
        ]),
      ],
      base
    );
    const result = plan({
      base,
      catalogPlan: catalog,
      missed: ['gpt-5'],
      statesBeforeRun: new Map([['gpt-5', state({ modelId: 'gpt-5', missCount: 2, firstMissAt: twoDaysAgo })]]),
    });

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].note).toContain(ABSENCE_NOTE_PREFIX);
    expect(result.rows[0].contributors).toContainEqual({ group: 'lifecycle', source: 'models.dev' });
  });

  it('waits when three misses are packed into less than 48h', () => {
    const result = plan({
      base,
      missed: ['gpt-5'],
      statesBeforeRun: new Map([
        ['gpt-5', state({ modelId: 'gpt-5', missCount: 2, firstMissAt: new Date(RUN_AT.getTime() - 47 * HOUR) })],
      ]),
    });

    expect(result.transitions).toEqual([]);
  });

  it('counts this run as the first miss when there is no state row at all', () => {
    const result = plan({ base, missed: ['gpt-5'] });

    expect(result.transitions).toEqual([]);
  });

  it('does not re-append for a model already deprecated', () => {
    const result = plan({
      base: new Map([active('gpt-5', { lifecycle: { status: 'deprecated', deprecationDate: '2026-01-01' } })]),
      missed: ['gpt-5'],
      statesBeforeRun: new Map([['gpt-5', state({ modelId: 'gpt-5', missCount: 9, firstMissAt: twoDaysAgo })]]),
    });

    expect(result.rows).toEqual([]);
    expect(result.transitions).toEqual([]);
  });

  it('graduates nothing for a model the catalog does not hold', () => {
    const result = plan({
      missed: ['ghost'],
      statesBeforeRun: new Map([['ghost', state({ modelId: 'ghost', missCount: 5, firstMissAt: twoDaysAgo })]]),
    });

    expect(result.transitions).toEqual([]);
  });

  it('drops rather than writes a graduation whose record cannot satisfy the append schema', () => {
    const result = plan({
      base: new Map([resolved({ id: 'gpt-5', lifecycle: { status: 'active' } })]),
      missed: ['gpt-5'],
      statesBeforeRun: new Map([['gpt-5', state({ modelId: 'gpt-5', missCount: 2, firstMissAt: twoDaysAgo })]]),
    });

    expect(result.rows).toEqual([]);
    expect(result.dropped[0]).toMatchObject({ source: 'absence', modelId: 'gpt-5' });
    // The reason has to name the field that failed, not just the schema.
    expect(result.dropped[0].reason).toMatch(/append schema: [\w.]+: /);
  });
});

describe('planLifecycle typed transitions', () => {
  const base = new Map([active('gpt-5')]);

  const typedRun = (patch: ModelRecord['lifecycle'], overrides: Partial<LifecyclePlanInput> = {}) => {
    const view = overrides.base ?? base;
    const signals = planLifecycleSignals({
      contributions: [
        provider('openai', [{ modelId: 'gpt-5', patch: { lifecycle: patch }, lifecycleEvidence: 'typed' }]),
      ],
    });
    return plan({
      ...overrides,
      catalogPlan: catalogPlan(signals.contributions, view),
      base: view,
      docs: signals.docs,
    });
  };

  it('transitions on the first run a typed source reports a sunset', () => {
    const result = typedRun({ status: 'legacy', deprecationDate: '2026-07-30', retirementDate: '2027-01-01' });

    expect(result.transitions[0]).toMatchObject({
      modelId: 'gpt-5',
      from: 'active',
      to: 'legacy',
      signal: 'typed',
      deprecationDate: '2026-07-30',
      retirementDate: '2027-01-01',
    });
  });

  it('reports nothing when the status the source reports is the one in force', () => {
    const result = typedRun({ status: 'active' });

    expect(result.transitions).toEqual([]);
  });

  it('computes no successor for a legacy transition, which still serves traffic', () => {
    const result = typedRun(
      { status: 'legacy' },
      { base: new Map([active('gpt-5'), active('gpt-6')]), ratesInForce: rates({ 'gpt-5': [2, 8], 'gpt-6': [1, 4] }) }
    );

    expect(result.suggestions).toEqual([]);
  });

  it('reports a future date a typed source set without moving the status', () => {
    // A catalog deprecationDate hides the model the day it passes, so this is a
    // sunset in slow motion, not a no-op run.
    const result = typedRun({ status: 'active', deprecationDate: '2026-12-01', retirementDate: '2027-06-01' });

    expect(result.transitions).toEqual([]);
    expect(result.dateChanges).toEqual([
      {
        modelId: 'gpt-5',
        status: 'active',
        signal: 'typed',
        previousDeprecationDate: undefined,
        deprecationDate: '2026-12-01',
        previousRetirementDate: undefined,
        retirementDate: '2027-06-01',
      },
    ]);
  });

  it('reports nothing when the dates the source publishes are the ones in force', () => {
    const held = new Map([active('gpt-5', { lifecycle: { status: 'active', deprecationDate: '2026-12-01' } })]);
    const result = typedRun({ status: 'active', deprecationDate: '2026-12-01' }, { base: held });

    expect(result.dateChanges).toEqual([]);
  });

  it('reports a held future date a docs-tier provider claim cleared', () => {
    const held = new Map([active('gpt-5', { lifecycle: { status: 'active', deprecationDate: '2026-12-01' } })]);
    const signals = planLifecycleSignals({
      contributions: [
        provider('openai', [
          { modelId: 'gpt-5', patch: { id: 'gpt-5', lifecycle: { status: 'active' } }, lifecycleEvidence: 'docs' },
        ]),
      ],
    });
    const result = plan({
      catalogPlan: planCatalogWrites({
        contributions: signals.contributions,
        base: held,
        coveredBackends: new Set<string>([ModelBackend.OpenAI]),
        priorDiscoveryGroups: new Map([['gpt-5', ['identity', 'lifecycle']]]),
        providerUndated: signals.providerUndated,
        providerSourceNames: new Set(['openai']),
        operatorOwnedModelIds: new Set(),
        credentials: testCredentials(),
        policy: 'priced',
        runStartedAt: RUN_AT,
      }),
      base: held,
      docs: signals.docs,
    });

    expect(result.rows[0].patch.lifecycle).toEqual({ status: 'active' });
    expect(result.dateChanges).toEqual([
      expect.objectContaining({ modelId: 'gpt-5', previousDeprecationDate: '2026-12-01', deprecationDate: undefined }),
    ]);
  });

  it('credits the heuristic for a typed sunset it computed a successor for', () => {
    const base = new Map([active('gpt-5'), active('gpt-6')]);
    const result = typedRun(
      { status: 'deprecated' },
      { base, ratesInForce: rates({ 'gpt-5': [2e-6, 8e-6], 'gpt-6': [1e-6, 4e-6] }) }
    );

    expect(result.suggestions[0]).toMatchObject({ modelId: 'gpt-5', replacedBy: 'gpt-6', source: 'heuristic' });
  });

  it('never names a successor that shares only the vendor word with a multi-word family', () => {
    const view = new Map([active('gpt-5-codex'), active('gpt-4.1')]);
    const signals = planLifecycleSignals({
      contributions: [
        provider('openai', [
          { modelId: 'gpt-5-codex', patch: { lifecycle: { status: 'deprecated' } }, lifecycleEvidence: 'typed' },
        ]),
      ],
    });
    const result = plan({
      catalogPlan: catalogPlan(signals.contributions, view),
      base: view,
      docs: signals.docs,
      ratesInForce: rates({ 'gpt-5-codex': [2e-6, 8e-6], 'gpt-4.1': [1e-6, 4e-6] }),
    });

    const named = [...result.suggestions, ...result.transitions].filter(
      entry => entry.modelId === 'gpt-5-codex' && 'replacedBy' in entry && entry.replacedBy
    );
    expect(named).toEqual([]);
  });
});

describe('planLifecycle provider-page sunsets', () => {
  const base = new Map([active('gpt-5'), active('gpt-6')]);
  const ratesInForce = rates({ 'gpt-5': [2, 8], 'gpt-6': [1, 4] });

  const run = (
    typedLifecycle: NonNullable<ModelRecord['lifecycle']>,
    overrides: Partial<LifecyclePlanInput> = {},
    typedPatch: Partial<ModelRecord> = {}
  ) => {
    const view = overrides.base ?? base;
    const signals = planLifecycleSignals({
      contributions: [
        provider('anthropic', [
          {
            modelId: 'gpt-5',
            patch: {
              lifecycle: {
                status: 'deprecated',
                deprecationDate: '2026-08-10',
                retirementDate: '2026-11-30',
                replacedBy: 'gpt-6',
              },
            },
            lifecycleEvidence: 'docs',
          },
        ]),
        aggregator('litellm', [
          { modelId: 'gpt-5', patch: { ...typedPatch, lifecycle: typedLifecycle }, lifecycleEvidence: 'typed' },
        ]),
      ],
      catalogModelIds: new Set(view.keys()),
    });
    return plan({
      catalogPlan: catalogPlan(signals.contributions, view),
      base: view,
      docs: signals.docs,
      aggregatorSunsets: signals.aggregatorSunsets,
      ratesInForce,
      ...overrides,
    });
  };
  const dateOnly = { deprecationDate: '2026-08-10' };
  const lifecycleRows = (result: ReturnType<typeof plan>) =>
    result.rows.filter(row => row.modelId === 'gpt-5' && row.patch.lifecycle !== undefined);

  it('holds the write under suggest when no successor resolves', () => {
    const result = run(dateOnly, { autoRemap: 'suggest' });

    expect(result.transitions).toEqual([]);
    expect(lifecycleRows(result)).toEqual([]);
    expect(result.rows.some(row => row.modelId === 'gpt-5' && row.ownedGroups.includes('lifecycle'))).toBe(false);
    expect(result.diff.filter(entry => entry.modelId === 'gpt-5' && entry.changedKeys.includes('lifecycle'))).toEqual(
      []
    );
    const suggestions = result.suggestions.filter(suggestion => suggestion.modelId === 'gpt-5');
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].replacedBy).toBe('gpt-6');
    expect(suggestions[0].detail).toMatch(/held/);
    // Appending any gpt-5 row would supersede the discovery row in force and drop its lifecycle.
    expect(result.rows.filter(row => row.modelId === 'gpt-5')).toEqual([]);
  });

  it('restates the in-force lifecycle on a held row that changes another group', () => {
    const result = run(
      dateOnly,
      { autoRemap: 'suggest', priorDiscoveryGroups: new Map([['gpt-5', ['identity', 'limits', 'lifecycle']]]) },
      { contextWindow: 123_456 }
    );

    const row = result.rows.find(candidate => candidate.modelId === 'gpt-5');
    expect(row?.patch.contextWindow).toBe(123_456);
    expect(row?.ownedGroups).toContain('lifecycle');
    expect(row?.patch.lifecycle).toEqual({ status: 'active' });
    expect(result.diff.find(entry => entry.modelId === 'gpt-5')?.changedKeys).not.toContain('lifecycle');
  });

  it('leaves the lifecycle group to its backing row when the superseded row never claimed it', () => {
    const result = run(dateOnly, { autoRemap: 'suggest' }, { contextWindow: 123_456 });

    const row = result.rows.find(candidate => candidate.modelId === 'gpt-5');
    expect(row?.patch.contextWindow).toBe(123_456);
    expect(row?.ownedGroups).not.toContain('lifecycle');
    expect(row?.patch).not.toHaveProperty('lifecycle');
  });

  it('writes it under suggest when the in-force lifecycle names a live successor, and restates it', () => {
    const result = run(dateOnly, {
      autoRemap: 'suggest',
      resolvedInForce: new Map([
        active('gpt-5', { lifecycle: { status: 'active', replacedBy: 'gpt-6' } }),
        active('gpt-6'),
      ]),
    });

    expect(result.transitions[0]).toMatchObject({ modelId: 'gpt-5', autoApplied: false, replacedBy: 'gpt-6' });
    expect(lifecycleRows(result)[0].patch.lifecycle).toMatchObject({ status: 'deprecated', replacedBy: 'gpt-6' });
  });

  it('holds it when the in-force successor is itself retired', () => {
    const result = run(dateOnly, {
      autoRemap: 'suggest',
      resolvedInForce: new Map([
        active('gpt-5', { lifecycle: { status: 'active', replacedBy: 'gpt-6' } }),
        active('gpt-6', { lifecycle: { status: 'retired' } }),
      ]),
    });

    expect(result.transitions).toEqual([]);
    expect(lifecycleRows(result)).toEqual([]);
  });

  it('holds a date-only move on a model already deprecated in force', () => {
    const deprecatedBase = new Map([
      active('gpt-5', { lifecycle: { status: 'deprecated', retirementDate: '2026-11-30' } }),
      active('gpt-6'),
    ]);
    const result = run(dateOnly, { autoRemap: 'suggest', base: deprecatedBase });

    expect(result.transitions).toEqual([]);
    expect(result.dateChanges).toEqual([]);
    expect(lifecycleRows(result)).toEqual([]);
    expect(result.suggestions.find(suggestion => suggestion.modelId === 'gpt-5')?.detail).toMatch(/held/);
  });

  it('lets a date-only move through on a deprecated model the resolver already maps', () => {
    const deprecatedBase = new Map([
      active('gpt-5', { lifecycle: { status: 'deprecated', retirementDate: '2026-11-30' } }),
      active('gpt-6'),
    ]);
    const result = run(dateOnly, { autoRemap: 'suggest', base: deprecatedBase, knownSuccessor: () => 'gpt-6' });

    expect(result.dateChanges).toEqual([expect.objectContaining({ modelId: 'gpt-5', deprecationDate: '2026-08-10' })]);
    expect(lifecycleRows(result)[0].patch.lifecycle).toMatchObject({ deprecationDate: '2026-08-10' });
  });

  it('writes it under apply when the remap is unblocked', () => {
    const result = run(dateOnly, { autoRemap: 'apply' });

    expect(result.transitions).toHaveLength(1);
    expect(result.transitions[0]).toMatchObject({ modelId: 'gpt-5', autoApplied: true, replacedBy: 'gpt-6' });
    expect(lifecycleRows(result)[0].patch.lifecycle).toMatchObject({ replacedBy: 'gpt-6' });
  });

  it('writes it under suggest when the resolver already knows a successor', () => {
    const result = run(dateOnly, { autoRemap: 'suggest', knownSuccessor: () => 'gpt-6' });

    expect(result.transitions).toHaveLength(1);
    expect(result.transitions[0]).toMatchObject({ modelId: 'gpt-5', autoApplied: false, replacedBy: undefined });
    const lifecycle = lifecycleRows(result)[0].patch.lifecycle;
    expect(lifecycle).toBeDefined();
    expect(lifecycle?.replacedBy).toBeUndefined();
  });

  it('leaves a typed-sunset corroboration unchanged', () => {
    const result = run({ status: 'deprecated', ...dateOnly }, { autoRemap: 'suggest' });

    expect(result.transitions).toHaveLength(1);
    expect(result.transitions[0]).toMatchObject({ modelId: 'gpt-5', autoApplied: false });
    expect(lifecycleRows(result)).toHaveLength(1);
  });
});

describe('planLifecycle docs suggestions', () => {
  const docsRun = (base: Map<string, ResolvedCatalogRecord>, lifecycle: NonNullable<ModelRecord['lifecycle']>) => {
    const signals = planLifecycleSignals({
      contributions: [provider('anthropic', [{ modelId: 'gpt-5', patch: { lifecycle }, lifecycleEvidence: 'docs' }])],
    });
    return plan({ catalogPlan: catalogPlan(signals.contributions, base), base, docs: signals.docs });
  };

  it('queues an uncorroborated docs deprecation instead of writing it', () => {
    const result = docsRun(new Map([active('gpt-5')]), {
      status: 'deprecated',
      deprecationDate: '2026-08-10',
      retirementDate: '2027-01-01',
    });

    expect(result.transitions).toEqual([]);
    expect(result.rows.some(row => row.source === 'discovery' && row.patch.lifecycle)).toBe(false);
    expect(result.suggestions[0]).toMatchObject({
      modelId: 'gpt-5',
      status: 'deprecated',
      deprecationDate: '2026-08-10',
      retirementDate: '2027-01-01',
      source: 'anthropic',
    });
    expect(result.suggestions[0].detail).toContain('no typed feed corroborates it');
  });

  it('stops re-queueing once the catalog says the same thing', () => {
    const result = docsRun(
      new Map([active('gpt-5', { lifecycle: { status: 'deprecated', deprecationDate: '2026-08-10' } })]),
      { status: 'deprecated', deprecationDate: '2026-08-10' }
    );

    expect(result.suggestions).toEqual([]);
  });

  it('stops re-queueing once an OPERATOR row says the same thing', () => {
    const signals = planLifecycleSignals({
      contributions: [
        provider('anthropic', [
          { modelId: 'gpt-5', patch: { lifecycle: { status: 'deprecated' } }, lifecycleEvidence: 'docs' },
        ]),
      ],
    });
    const base = new Map([active('gpt-5')]);

    const result = plan({
      catalogPlan: catalogPlan(signals.contributions, base),
      base,
      // The operator settled this exact item; the discovery tier still says active.
      resolvedInForce: new Map([active('gpt-5', { lifecycle: { status: 'deprecated' } })]),
      docs: signals.docs,
    });

    expect(result.suggestions).toEqual([]);
  });

  it('queues a docs legacy row rather than dropping it', () => {
    const result = docsRun(new Map([active('gpt-5')]), { status: 'legacy', retirementDate: '2027-01-01' });

    expect(result.transitions).toEqual([]);
    expect(result.suggestions[0]).toMatchObject({ modelId: 'gpt-5', status: 'legacy', source: 'anthropic' });
  });
});

describe('planLifecycle snapshot-alias suggestions', () => {
  const SNAPSHOT = 'gpt-4.1-2025-04-14';

  const aliasRun = (resolvedInForce: Map<string, ResolvedCatalogRecord>, overrides: Partial<LifecyclePlanInput> = {}) =>
    plan({ base: resolvedInForce, resolvedInForce, ...overrides });

  it('queues the alias for retirement onto its snapshot, and writes nothing', () => {
    const result = aliasRun(new Map([active('gpt-4.1'), active(SNAPSHOT)]), { autoRemap: 'apply' });

    // Even under 'apply': a sunset catalog-only row leaves the merged list, so the
    // status may only land together with the successor, i.e. through accept.
    expect(result.transitions).toEqual([]);
    expect(result.rows).toEqual([]);
    expect(result.suggestions).toEqual([
      expect.objectContaining({
        modelId: 'gpt-4.1',
        status: 'deprecated',
        replacedBy: SNAPSHOT,
        source: 'snapshot-alias',
      }),
    ]);
  });

  it('names the newest active snapshot when the alias has several', () => {
    const result = aliasRun(
      new Map([
        active('gpt-4.1'),
        active('gpt-4.1-2025-01-01'),
        active(SNAPSHOT),
        active('gpt-4.1-2026-01-01', { lifecycle: { status: 'deprecated' } }),
      ])
    );

    expect(result.suggestions.map(suggestion => suggestion.replacedBy)).toEqual([SNAPSHOT]);
  });

  it('leaves an alias whose snapshot is itself sunset', () => {
    const result = aliasRun(new Map([active('o3'), active('o3-2025-04-16', { lifecycle: { status: 'deprecated' } })]));

    expect(result.suggestions).toEqual([]);
  });

  it('stops re-queueing once the alias is sunset', () => {
    const result = aliasRun(
      new Map([active('gpt-4.1', { lifecycle: { status: 'deprecated', replacedBy: SNAPSHOT } }), active(SNAPSHOT)])
    );

    expect(result.suggestions).toEqual([]);
  });

  it('leaves an alias the static adapter tables ship', () => {
    const result = aliasRun(new Map([active('gpt-5.4-mini'), active('gpt-5.4-mini-2026-03-17')]), {
      staticModelIds: new Set(['gpt-5.4-mini', 'gpt-5.4-mini-2026-03-17']),
    });

    expect(result.suggestions).toEqual([]);
  });

  it('leaves an alias served by another backend than the snapshot', () => {
    const result = aliasRun(new Map([active('gpt-4.1', { backend: ModelBackend.Bedrock }), active(SNAPSHOT)]));

    expect(result.suggestions).toEqual([]);
  });

  it('keeps a docs suggestion for the same alias ahead of its own', () => {
    const resolvedInForce = new Map([active('gpt-4.1'), active(SNAPSHOT)]);
    const signals = planLifecycleSignals({
      contributions: [
        provider('openai-docs', [
          {
            modelId: 'gpt-4.1',
            patch: { lifecycle: { status: 'deprecated', retirementDate: '2027-01-01' } },
            lifecycleEvidence: 'docs',
          },
        ]),
      ],
    });

    const result = aliasRun(resolvedInForce, {
      catalogPlan: catalogPlan(signals.contributions, resolvedInForce),
      docs: signals.docs,
    });

    expect(result.suggestions).toHaveLength(1);
    expect(result.suggestions[0]).toMatchObject({ modelId: 'gpt-4.1', source: 'openai-docs' });
  });
});

describe('planLifecycle replacedBy', () => {
  /** gpt-5 sunsets by absence, with gpt-6 as the only sibling that could replace it. */
  const sunset = (base: Map<string, ResolvedCatalogRecord>, overrides: Partial<LifecyclePlanInput> = {}) =>
    plan({
      base,
      missed: ['gpt-5'],
      statesBeforeRun: new Map([
        ['gpt-5', state({ modelId: 'gpt-5', missCount: 2, firstMissAt: new Date(RUN_AT.getTime() - 48 * HOUR) })],
      ]),
      ratesInForce: rates({ 'gpt-5': [2e-6, 8e-6], 'gpt-6': [1e-6, 4e-6] }),
      ...overrides,
    });

  const withSuccessor = (overrides: Partial<ModelRecord> = {}) =>
    new Map([active('gpt-5'), active('gpt-6', overrides)]);

  it('picks the family sibling and keeps it as a suggestion under the default policy', () => {
    const result = sunset(withSuccessor());

    expect(result.transitions[0]).toMatchObject({ replacedBy: undefined, autoApplied: false });
    // The K-miss protocol raised this item, so that is what the queue credits;
    // the detail line says the successor came from the family heuristic.
    expect(result.suggestions[0]).toMatchObject({ modelId: 'gpt-5', replacedBy: 'gpt-6', source: 'absence' });
    expect(result.suggestions[0].detail).toContain('the family heuristic picks');
    expect(result.rows[0].patch).not.toHaveProperty('lifecycle.replacedBy');
  });

  it('keeps a candidate an operator row deprecated out of the pool, whatever the discovery tier says', () => {
    const result = sunset(withSuccessor(), {
      autoRemap: 'apply',
      // The discovery-tier view still has gpt-6 active; the operator has spoken.
      resolvedInForce: new Map([active('gpt-5'), active('gpt-6', { lifecycle: { status: 'deprecated' } })]),
    });

    expect(result.transitions[0]).toMatchObject({ replacedBy: undefined, autoApplied: false });
    expect(result.suggestions).toEqual([]);
  });

  it('writes the successor into the same row under the apply policy', () => {
    const result = sunset(withSuccessor(), { autoRemap: 'apply' });

    expect(result.transitions[0]).toMatchObject({ replacedBy: 'gpt-6', autoApplied: true });
    expect(result.suggestions).toEqual([]);
    expect(result.rows[0].patch).toMatchObject({
      lifecycle: { status: 'deprecated', replacedBy: 'gpt-6' },
    });
  });

  it('prefers the provider-declared replacement over the heuristic', () => {
    const base = new Map([active('gpt-5'), active('gpt-6'), active('gpt-4-turbo')]);
    const result = sunset(base, {
      autoRemap: 'apply',
      docs: new Map([
        [
          'gpt-5',
          {
            modelId: 'gpt-5',
            source: 'openai-docs',
            lifecycle: { status: 'deprecated' as const, replacedBy: 'gpt-4-turbo' },
            corroborated: false,
          },
        ],
      ]),
      ratesInForce: rates({ 'gpt-5': [2e-6, 8e-6], 'gpt-6': [1e-6, 4e-6], 'gpt-4-turbo': [1e-6, 4e-6] }),
    });

    expect(result.transitions[0].replacedBy).toBe('gpt-4-turbo');
  });

  it('prefers the rank-adjacent sibling when more than one shares the family', () => {
    const base = new Map([
      active('gpt-5', { rank: 10 }),
      active('gpt-6-mini', { rank: 90 }),
      active('gpt-6', { rank: 12 }),
    ]);
    const result = sunset(base, {
      ratesInForce: rates({ 'gpt-5': [2e-6, 8e-6], 'gpt-6': [1e-6, 4e-6], 'gpt-6-mini': [1e-7, 4e-7] }),
    });

    expect(result.suggestions[0].replacedBy).toBe('gpt-6');
  });

  describe('constraints', () => {
    /** Each case names ONE candidate through the docs channel, so exactly one clause can fail. */
    const declaring = (candidateId: string, base: Map<string, ResolvedCatalogRecord>, rateMap = {}) =>
      sunset(base, {
        autoRemap: 'apply',
        docs: new Map([
          [
            'gpt-5',
            {
              modelId: 'gpt-5',
              source: 'openai-docs',
              lifecycle: { status: 'deprecated' as const, replacedBy: candidateId },
              corroborated: false,
            },
          ],
        ]),
        ratesInForce: rates({ 'gpt-5': [2e-6, 8e-6], ...rateMap }),
      });

    it('refuses a replacement the catalog does not hold', () => {
      const result = declaring('gpt-7', new Map([active('gpt-5')]));

      expect(result.transitions[0].autoApplied).toBe(false);
      expect(result.suggestions[0].detail).toContain('the catalog holds no such model');
    });

    it('refuses a replacement that is not active', () => {
      const base = new Map([active('gpt-5'), active('gpt-6', { lifecycle: { status: 'discovered' } })]);
      const result = declaring('gpt-6', base, { 'gpt-6': [1e-6, 4e-6] });

      expect(result.suggestions[0].detail).toContain('it is not active');
    });

    it('refuses a declared replacement an OPERATOR row deprecated', () => {
      const result = sunset(new Map([active('gpt-5'), active('gpt-6')]), {
        autoRemap: 'apply',
        resolvedInForce: new Map([active('gpt-5'), active('gpt-6', { lifecycle: { status: 'deprecated' } })]),
        ratesInForce: rates({ 'gpt-5': [2e-6, 8e-6], 'gpt-6': [1e-6, 4e-6] }),
        docs: new Map([
          [
            'gpt-5',
            {
              modelId: 'gpt-5',
              source: 'openai-docs',
              lifecycle: { status: 'deprecated' as const, replacedBy: 'gpt-6' },
              corroborated: false,
            },
          ],
        ]),
      });

      expect(result.transitions[0].autoApplied).toBe(false);
      expect(result.suggestions[0].detail).toContain('it is not active');
    });

    it('refuses a replacement on another backend', () => {
      const base = new Map([
        active('gpt-5'),
        active('gpt-6', { backend: ModelBackend.Anthropic, vendor: 'anthropic' }),
      ]);
      const result = declaring('gpt-6', base, { 'gpt-6': [1e-6, 4e-6] });

      expect(result.suggestions[0].detail).toContain('another backend');
    });

    it('refuses a replacement that costs more', () => {
      const result = declaring('gpt-6', withSuccessor(), { 'gpt-6': [2e-6, 9e-6] });

      expect(result.suggestions[0].detail).toContain('costs more than the model it would replace');
    });

    it('refuses a replacement nothing prices, because unverifiable is not verified', () => {
      const result = declaring('gpt-6', withSuccessor());

      expect(result.suggestions[0].detail).toContain('cannot be verified');
    });

    it('refuses a replacement this same run is deprecating', () => {
      const base = new Map([active('gpt-5'), active('gpt-6')]);
      const result = plan({
        base,
        missed: ['gpt-5', 'gpt-6'],
        autoRemap: 'apply',
        statesBeforeRun: new Map([
          ['gpt-5', state({ modelId: 'gpt-5', missCount: 2, firstMissAt: new Date(RUN_AT.getTime() - 48 * HOUR) })],
          ['gpt-6', state({ modelId: 'gpt-6', missCount: 2, firstMissAt: new Date(RUN_AT.getTime() - 48 * HOUR) })],
        ]),
        ratesInForce: rates({ 'gpt-5': [2e-6, 8e-6], 'gpt-6': [1e-6, 4e-6] }),
        docs: new Map([
          [
            'gpt-5',
            {
              modelId: 'gpt-5',
              source: 'openai-docs',
              lifecycle: { status: 'deprecated' as const, replacedBy: 'gpt-6' },
              corroborated: false,
            },
          ],
        ]),
      });

      expect(result.transitions.find(transition => transition.modelId === 'gpt-5')).toMatchObject({
        replacedBy: undefined,
        autoApplied: false,
      });
      expect(result.suggestions[0]).toMatchObject({ modelId: 'gpt-5', replacedBy: 'gpt-6' });
      expect(result.suggestions[0].detail).toContain('it is itself deprecated');
    });
  });
});

/**
 * The admin chip and panel in the client render `successorCostDelta`, whose
 * docblock says it must agree with the cost clause here. Nothing else pins the
 * two together, and a drift would show an operator a green delta on a successor
 * this function had already refused.
 */
describe('successorCostDelta agrees with the cost clause', () => {
  const RATES_PER_MTOK = [0, 0.02, 0.3, 0.5, 2, 6, 75];

  const constraintInput = (current: string, successor: string, perToken: Map<string, PerTokenRates>) => ({
    resolvedInForce: new Map([active(current), active(successor)]),
    ratesInForce: perToken,
  });

  it('never reads cheaper-or-equal where verifyReplacement blocks on cost', () => {
    const disagreements: string[] = [];

    for (const currentInput of RATES_PER_MTOK) {
      for (const currentOutput of RATES_PER_MTOK) {
        for (const successorInput of RATES_PER_MTOK) {
          for (const successorOutput of RATES_PER_MTOK) {
            const perMTok = {
              current: { input: currentInput, output: currentOutput },
              successor: { input: successorInput, output: successorOutput },
            };
            const perToken = rates({
              current: [currentInput / 1e6, currentOutput / 1e6],
              successor: [successorInput / 1e6, successorOutput / 1e6],
            });

            const delta = successorCostDelta('current', 'successor', perMTok);
            const blockers = verifyReplacement(
              'successor',
              'current',
              constraintInput('current', 'successor', perToken)
            );
            const blockedOnCost = blockers.includes('cost-not-lower') || blockers.includes('cost-unverifiable');

            if ((delta.verdict === 'cheaper-or-equal') === blockedOnCost) {
              disagreements.push(`${JSON.stringify(perMTok)} -> ${delta.verdict} vs ${blockers.join()}`);
            }
          }
        }
      }
    }

    expect(disagreements).toEqual([]);
  });

  it('reads unverifiable exactly where the clause cannot check the cost', () => {
    const perToken = rates({ current: [0.3 / 1e6, 0.5 / 1e6] });

    expect(successorCostDelta('current', 'successor', { current: { input: 0.3, output: 0.5 } }).verdict).toBe(
      'unverifiable'
    );
    expect(verifyReplacement('successor', 'current', constraintInput('current', 'successor', perToken))).toContain(
      'cost-unverifiable'
    );
  });
});

describe('knownSuccessorFrom', () => {
  const known = knownSuccessorFrom(modelId => (modelId === 'gpt-5' ? 'gpt-6' : modelId));

  it('reads a resolver that returns the id unchanged as no successor', () => {
    expect(known('gpt-4')).toBeUndefined();
  });

  it('returns the mapped successor', () => {
    expect(known('gpt-5')).toBe('gpt-6');
  });
});
