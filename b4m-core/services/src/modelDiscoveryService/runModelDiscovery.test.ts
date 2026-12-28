import { readFileSync } from 'node:fs';
import { ModelBackend, toModelInfo, type RenderableModelRecord, type SettingKey } from '@bike4mind/common';
import { mergeCatalogWithDrops, resolveCatalogRecords } from '@bike4mind/llm-adapters';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ENRICHED_GROUPS,
  FOUNDATION_ID,
  GRADUATED,
  PROFILE_ID,
  appendAbsenceHistory,
  appendSeedRow,
  profileRecord,
} from './__fixtures__/absenceHistory';
import {
  FakeAdminSettingsRepository,
  FakeCacheRepository,
  FakeCatalogRepository,
  FakeDiscoveryStateRepository,
  FakePriceRepository,
  FakeRunRepository,
  fakeCatalogView,
  stubSource,
  testCredentials,
  testRecord,
} from './__fixtures__/fakes';
import {
  DISCOVERY_LEASE_KEY,
  MAX_DISCOVERY_PASSES,
  MAX_PERSISTED_RUN_DETAIL,
  PROBE_MAX_ATTEMPTS,
  presentationOwnedOutsideDiscovery,
  runModelDiscovery,
} from './runModelDiscovery';
import { stubFetch } from './sources/__fixtures__/testSupport';
import { ANTHROPIC_MODELS_URL, createAnthropicSource } from './sources/anthropic';
import { ANTHROPIC_PRICING_URL } from './sources/anthropicDocs';
import { normalizeBedrockModels } from './sources/bedrock';
import { createOpenAiSource, OPENAI_DOCS_BUDGET_MS, OPENAI_MODELS_URL } from './sources/openai';
import { OPENAI_PRICING_URL, openAiModelDocUrl } from './sources/openaiDocs';
import type {
  DiscoveredModel,
  DiscoveryLogger,
  DiscoverySource,
  ModelDiscoveryAdapters,
  RunModelDiscoveryOptions,
} from './types';

const START = new Date('2026-07-26T10:00:00Z');

const gpt6: DiscoveredModel = {
  modelId: 'gpt-6',
  patch: {
    id: 'gpt-6',
    vendor: 'openai',
    backend: ModelBackend.OpenAI,
    type: 'text',
    name: 'GPT-6',
    contextWindow: 400_000,
  },
  pricing: { inputPerMTok: 2, outputPerMTok: 8 },
};

const openaiSource = (records: DiscoveredModel[] = [gpt6]) =>
  stubSource({ name: 'openai', kind: 'provider', records, authoritativeFor: [ModelBackend.OpenAI] });

const gpt6mini: DiscoveredModel = {
  modelId: 'gpt-6-mini',
  patch: { ...gpt6.patch, id: 'gpt-6-mini', name: 'GPT-6 mini' },
  pricing: { inputPerMTok: 1, outputPerMTok: 4 },
};

const pricingFixture = (provider: string) =>
  readFileSync(new URL(`./sources/__fixtures__/${provider}/pricing.md`, import.meta.url), 'utf8');

/** One listed model per provider that reads its prices from a page of its own. */
const PRICING_PAGES = {
  anthropic: {
    modelId: 'claude-sonnet-5',
    listUrl: ANTHROPIC_MODELS_URL,
    list: { data: [{ id: 'claude-sonnet-5', type: 'model' }], has_more: false },
    pricingUrl: ANTHROPIC_PRICING_URL,
    pricing: pricingFixture('anthropic'),
  },
  openai: {
    modelId: 'gpt-5.4-mini',
    listUrl: OPENAI_MODELS_URL,
    list: { data: [{ id: 'gpt-5.4-mini', object: 'model' }] },
    pricingUrl: OPENAI_PRICING_URL,
    pricing: pricingFixture('openai'),
  },
};

const dispatchResolver: ModelDiscoveryAdapters['resolveDispatch'] = () => ({
  adapterFamily: 'openai-chat',
  dispatchProfile: { maxTokensParam: 'max_completion_tokens', toolTransport: 'chat' },
});

interface Harness {
  adapters: ModelDiscoveryAdapters;
  cache: FakeCacheRepository;
  catalog: FakeCatalogRepository;
  prices: FakePriceRepository;
  state: FakeDiscoveryStateRepository;
  runs: FakeRunRepository;
  warnings: string[];
  errors: string[];
  infos: string[];
  advance: (ms: number) => void;
  options: RunModelDiscoveryOptions;
}

function harness(sources: DiscoverySource[], settings: Partial<Record<SettingKey, unknown>> = {}): Harness {
  let clock = START.getTime();
  const cache = new FakeCacheRepository();
  cache.now = () => new Date(clock);
  const catalog = new FakeCatalogRepository();
  const prices = new FakePriceRepository();
  const state = new FakeDiscoveryStateRepository();
  const runs = new FakeRunRepository();
  const warnings: string[] = [];
  const errors: string[] = [];
  const infos: string[] = [];
  const logger: DiscoveryLogger = {
    info: message => infos.push(message),
    warn: message => warnings.push(message),
    error: message => errors.push(message),
  };

  return {
    cache,
    catalog,
    prices,
    state,
    runs,
    warnings,
    errors,
    infos,
    advance: (ms: number) => {
      clock += ms;
    },
    adapters: {
      db: {
        catalog,
        discoveryState: state,
        discoveryRuns: runs,
        cache,
        adminSettings: new FakeAdminSettingsRepository({ modelDiscoveryMode: 'write', ...settings }),
        prices,
      },
      logger,
      sources,
      resolveCredentials: async () => testCredentials(),
      resolveDispatch: dispatchResolver,
      env: {},
    },
    options: {
      trigger: 'cron',
      host: 'hosted',
      // Every source is eligible on every run unless a test says otherwise.
      minSourceIntervalMs: 0,
      now: () => new Date(clock),
    },
  };
}

describe('runModelDiscovery', () => {
  let bench: Harness;

  beforeEach(() => {
    bench = harness([openaiSource()]);
  });

  it('writes a promoted catalog row and records the sighting', async () => {
    const result = await runModelDiscovery(bench.adapters, bench.options);

    expect(result.outcome).toBe('ok');
    expect(bench.catalog.rows).toHaveLength(1);
    expect(bench.catalog.rows[0]).toMatchObject({ modelId: 'gpt-6', source: 'discovery', runId: 'run-1' });
    expect(bench.catalog.rows[0].effectiveFrom).toEqual(START);
    expect(bench.state.sightings).toEqual(['gpt-6']);
    expect(result.metrics).toMatchObject({ ModelsDiscovered: 1, ModelsPromoted: 1, ModelsBlockedByDispatch: 0 });
  });

  it('does not promote on a provider price the price plan refuses to write', async () => {
    const dissenting = (name: string) =>
      stubSource({
        name,
        kind: 'aggregator',
        records: [{ modelId: 'gpt-6', patch: {}, pricing: { inputPerMTok: 20, outputPerMTok: 80 } }],
      });
    const refused = harness([openaiSource(), dissenting('models.dev'), dissenting('litellm')]);

    const result = await runModelDiscovery(refused.adapters, refused.options);

    // Every mirror dissents, so no price row lands; promoting would leave an
    // active text model with nothing in force to bill it by.
    expect(refused.prices.rows).toEqual([]);
    expect(result.metrics.ModelsPromoted).toBe(0);
    expect(result.diff[0]).toMatchObject({ modelId: 'gpt-6', promoted: false, blockedBy: ['no-trusted-price'] });
  });

  it('appends nothing on a second run over identical source data', async () => {
    await runModelDiscovery(bench.adapters, bench.options);
    bench.advance(60_000);
    const second = await runModelDiscovery(bench.adapters, bench.options);

    expect(bench.catalog.rows).toHaveLength(1);
    expect(second.diff).toEqual([]);
    expect(second.outcome).toBe('ok');
  });

  it('writes nothing at all in report mode while still emitting the diff', async () => {
    const reporting = harness([openaiSource()], { modelDiscoveryMode: 'report' });

    const result = await runModelDiscovery(reporting.adapters, reporting.options);

    expect(reporting.catalog.rows).toEqual([]);
    expect(reporting.state.sightings).toEqual([]);
    expect(reporting.state.misses).toEqual([]);
    expect(result.mode).toBe('report');
    expect(result.diff).toHaveLength(1);
    expect(result.diff[0]).toMatchObject({ modelId: 'gpt-6', kind: 'added', promoted: true });
    // The run report itself is always written: it is how the diff is read.
    expect(reporting.runs.docs).toHaveLength(1);
    // On the document, not inferred from the setting at read time: the plan below
    // it counts rows this run deliberately did not write, and a reader with no
    // mode cannot tell that from a write run whose appends all threw.
    expect(reporting.runs.docs[0]).toMatchObject({ mode: 'report', changes: { plannedPriceRows: 1 } });
    expect(reporting.runs.docs[0].changes?.appendedPriceRows).toBe(0);
  });

  it('records the mode it ran in from the moment the run document exists', async () => {
    // Written at creation rather than at the final update, so a run killed
    // mid-flight still says what it was allowed to do.
    await runModelDiscovery(bench.adapters, bench.options);

    expect(bench.runs.docs[0].mode).toBe('write');
  });

  it('defaults to report mode when the setting is unset', async () => {
    const defaulted = harness([openaiSource()], {});
    // The harness sets 'write'; an explicitly unset value must fall back to the
    // shipped default, which is the soak mode.
    defaulted.adapters.db.adminSettings = new FakeAdminSettingsRepository();

    const result = await runModelDiscovery(defaulted.adapters, defaulted.options);

    expect(result.mode).toBe('report');
    expect(defaulted.catalog.rows).toEqual([]);
  });

  it('does nothing when discovery is disabled', async () => {
    const off = harness([openaiSource()], { enableModelDiscovery: false });

    const result = await runModelDiscovery(off.adapters, off.options);

    expect(result).toMatchObject({ outcome: 'skipped', skipReason: 'disabled' });
    expect(off.runs.docs).toEqual([]);
    expect(off.cache.entries.size).toBe(0);
  });

  it('skips every source, provider APIs included, when egress is forbidden', async () => {
    const walled = harness([openaiSource(), stubSource({ name: 'models.dev', kind: 'aggregator' })], {
      modelDiscoveryAllowEgress: false,
    });

    const result = await runModelDiscovery(walled.adapters, walled.options);

    expect(result.skippedSources).toEqual([
      { name: 'openai', reason: 'egress-disabled' },
      { name: 'models.dev', reason: 'egress-disabled' },
    ]);
    // Nothing failed, so the run is not 'failed'; but nothing was refreshed
    // either, so it may not report the success that advances lastSuccessfulRun.
    expect(result.outcome).toBe('partial');
    expect(walled.runs.docs[0].status).toBe('partial');
    expect(result.sources).toEqual([]);
    expect(walled.infos.some(message => message.includes('skipped=2(egress-disabled:openai+models.dev)'))).toBe(true);
    // The run document is what the admin surfaces read, and an all-skipped run is
    // the one whose empty source list looks like a bug.
    expect(walled.runs.docs[0].sources).toEqual([]);
    expect(walled.runs.docs[0].skippedSources).toEqual([
      { name: 'openai', reason: 'egress-disabled' },
      { name: 'models.dev', reason: 'egress-disabled' },
    ]);
    expect(walled.catalog.rows).toEqual([]);
  });

  it('withholds the success a deployment with nothing configured has not earned', async () => {
    const bare = harness([
      stubSource({ name: 'openai', configured: false }),
      stubSource({ name: 'xai', configured: false }),
    ]);

    const result = await runModelDiscovery(bare.adapters, bare.options);

    // lastSuccessfulRun is findOne({status:'ok'}), so 'partial' is what stops a
    // deployment that fetches nothing from advancing it run after run.
    expect(result.outcome).toBe('partial');
    // Not 'failed': RunFailures has to keep meaning the sources themselves are
    // broken, or the consecutive-failure alarm pages for a deliberate config.
    expect(bare.runs.docs[0].status).toBe('partial');
    // Degrading the status may not cost the skips their visibility.
    expect(result.skippedSources).toEqual([
      { name: 'openai', reason: 'not-configured' },
      { name: 'xai', reason: 'not-configured' },
    ]);
    expect(bare.runs.docs[0].skippedSources).toEqual(result.skippedSources);
    expect(bare.infos.some(message => message.includes('skipped=2(not-configured:openai+xai)'))).toBe(true);
  });

  it('withholds it from an empty registry too, which has nothing even to skip', async () => {
    // Zero attempts with zero skips is the other way to refresh nothing, and the
    // one a predicate written around the skip list is likeliest to miss.
    const empty = harness([]);

    const result = await runModelDiscovery(empty.adapters, empty.options);

    expect(result.sources).toEqual([]);
    expect(result.skippedSources).toEqual([]);
    expect(result.outcome).toBe('partial');
    expect(empty.runs.docs[0].status).toBe('partial');
  });

  it('keeps a zero-attempt run ok when one of its skips was the freshness guard', async () => {
    // Mixed on purpose: ONE source skipped as fresh is a refresh that happened,
    // so the unconfigurable sources beside it cannot pull the run down.
    const fresh = harness([openaiSource(), stubSource({ name: 'xai', configured: false })]);
    await runModelDiscovery(fresh.adapters, fresh.options);
    fresh.advance(60_000);

    const result = await runModelDiscovery(fresh.adapters, { ...fresh.options, minSourceIntervalMs: 30 * 60_000 });

    expect(result.sources).toEqual([]);
    expect([...result.skippedSources].map(skip => skip.reason).sort()).toEqual(['not-configured', 'recently-fetched']);
    expect(result.outcome).toBe('ok');
  });

  it('caps the named skips in the summary line so a wide registry cannot blow it up', async () => {
    const many = harness(
      Array.from({ length: 7 }, (_, index) => stubSource({ name: `source-${index + 1}` })),
      { modelDiscoveryAllowEgress: false }
    );

    await runModelDiscovery(many.adapters, many.options);

    expect(
      many.infos.some(message =>
        message.includes('skipped=7(egress-disabled:source-1+source-2+source-3+source-4+source-5+2more)')
      )
    ).toBe(true);
  });

  it('names every skip up to the cap and marks the overflow only past it', async () => {
    const summaryFor = async (count: number) => {
      const many = harness(
        Array.from({ length: count }, (_, index) => stubSource({ name: `source-${index + 1}` })),
        { modelDiscoveryAllowEgress: false }
      );
      await runModelDiscovery(many.adapters, many.options);
      return many.infos.find(message => message.includes('skipped=')) ?? '';
    };

    // The cap decides whether a name is dropped, so both sides of it are pinned:
    // a case well past the boundary passes whether the cap is 5, 4 or 6.
    expect(await summaryFor(5)).toContain('skipped=5(egress-disabled:source-1+source-2+source-3+source-4+source-5)');
    expect(await summaryFor(6)).toContain(
      'skipped=6(egress-disabled:source-1+source-2+source-3+source-4+source-5+1more)'
    );
  });

  it('accounts for every skip in the summary when one run skips for more than one reason', async () => {
    const mixed = harness([
      openaiSource(),
      stubSource({ name: 'xai', configured: false }),
      stubSource({ name: 'models.dev', kind: 'aggregator' }),
    ]);
    await runModelDiscovery(mixed.adapters, mixed.options);
    mixed.advance(60_000);

    const result = await runModelDiscovery(mixed.adapters, { ...mixed.options, minSourceIntervalMs: 30 * 60_000 });

    expect([...result.skippedSources].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'models.dev', reason: 'recently-fetched' },
      { name: 'openai', reason: 'recently-fetched' },
      { name: 'xai', reason: 'not-configured' },
    ]);
    const summary = mixed.infos.filter(message => message.includes('skipped=')).at(-1) ?? '';
    const [, total, named] = /skipped=(\d+)\(([^)]*)\)/.exec(summary) ?? [];
    // The count before the parentheses is what an operator reads first, so it has
    // to equal the names that follow however many reasons they are grouped into.
    expect(Number(total)).toBe(result.skippedSources.length);
    expect(
      named
        .split(',')
        .flatMap(group => group.split(':')[1].split('+'))
        .sort()
    ).toEqual(result.skippedSources.map(skipped => skipped.name).sort());
  });

  it('partitions the configured registry between attempted and skipped on a mixed run', async () => {
    const mixed = harness([
      openaiSource(),
      stubSource({ name: 'litellm', kind: 'aggregator', result: { ok: false, error: 'HTTP 500' } }),
      stubSource({ name: 'xai', configured: false }),
    ]);

    const result = await runModelDiscovery(mixed.adapters, mixed.options);

    expect(result.sources.map(report => report.name).sort()).toEqual(['litellm', 'openai']);
    expect(result.skippedSources).toEqual([{ name: 'xai', reason: 'not-configured' }]);
    // Both admin surfaces read the two arrays together, so a name in both would
    // double-count the source and let a skip read as an attempt as well.
    const attempted = new Set(result.sources.map(report => report.name));
    expect(result.skippedSources.filter(skipped => attempted.has(skipped.name))).toEqual([]);
    const doc = mixed.runs.docs[0];
    expect((doc.sources ?? []).map(source => source.name).sort()).toEqual(['litellm', 'openai']);
    expect(doc.skippedSources).toEqual([{ name: 'xai', reason: 'not-configured' }]);
  });

  it('skips a source another host fetched successfully within the interval', async () => {
    await runModelDiscovery(bench.adapters, bench.options);
    bench.advance(60_000);

    const result = await runModelDiscovery(bench.adapters, { ...bench.options, minSourceIntervalMs: 30 * 60_000 });

    expect(result.skippedSources).toEqual([{ name: 'openai', reason: 'recently-fetched' }]);
    expect(bench.runs.docs.at(-1)?.skippedSources).toEqual([{ name: 'openai', reason: 'recently-fetched' }]);
    // A source skipped as fresh is fresh data, not a degraded run.
    expect(result.outcome).toBe('ok');
  });

  it('fetches a recently-fetched source anyway when an operator asks for it', async () => {
    await runModelDiscovery(bench.adapters, bench.options);
    bench.advance(10 * 60_000);

    const result = await runModelDiscovery(bench.adapters, {
      ...bench.options,
      trigger: 'manual',
      minSourceIntervalMs: 60 * 60_000,
    });

    // Run now producing attempts=0 is the button reading as broken exactly when
    // an operator wants a fetch.
    expect(result.skippedSources).toEqual([]);
    expect(result.sources.map(report => report.name)).toEqual(['openai']);
  });

  it('reads credentials past the settings cache for a manual run only', async () => {
    const resolveCredentials = vi.fn(async () => testCredentials());
    const adapters = { ...bench.adapters, resolveCredentials };

    for (const trigger of ['manual', 'cron', 'startup'] as const) {
      await runModelDiscovery(adapters, { ...bench.options, trigger });
      bench.advance(60_000);
    }

    // One call per run, so a manual run does not multiply uncached settings reads.
    expect(resolveCredentials.mock.calls).toEqual([
      [{ skipCache: true }],
      [{ skipCache: false }],
      [{ skipCache: false }],
    ]);
  });

  it('logs the self-host Bedrock skip once per run, and only when Bedrock is unconfigured', async () => {
    const cases = [
      { creds: testCredentials({ isSelfHost: true, bedrock: false, awsIam: false }), lines: 1 },
      { creds: testCredentials({ isSelfHost: true, bedrock: true, awsIam: false }), lines: 0 },
      { creds: testCredentials(), lines: 0 },
      { creds: testCredentials({ isSelfHost: false, bedrock: false }), lines: 0 },
    ];

    for (const { creds, lines } of cases) {
      const bench = harness([openaiSource(), stubSource({ name: 'bedrock', configured: false })]);
      await runModelDiscovery({ ...bench.adapters, resolveCredentials: async () => creds }, bench.options);

      expect(bench.infos.filter(line => line.includes('bedrock skipped'))).toHaveLength(lines);
    }
  });

  it('warns when a hosted run has no openai or anthropic platform key, and only then', async () => {
    const cases = [
      { creds: testCredentials({ isSelfHost: false, openai: null, anthropic: null }), lines: 1 },
      { creds: testCredentials({ isSelfHost: false, openai: 'k', anthropic: null }), lines: 1 },
      { creds: testCredentials({ isSelfHost: false, openai: 'k', anthropic: 'k' }), lines: 0 },
      { creds: testCredentials({ isSelfHost: true, openai: null, anthropic: null, awsIam: false }), lines: 0 },
    ];

    for (const { creds, lines } of cases) {
      const bench = harness([openaiSource()]);
      await runModelDiscovery({ ...bench.adapters, resolveCredentials: async () => creds }, bench.options);

      expect(bench.warnings.filter(line => line.includes('no platform key'))).toHaveLength(lines);
    }
  });

  it('skips a source with no credential without failing the run', async () => {
    const partial = harness([openaiSource(), stubSource({ name: 'xai', configured: false })]);

    const result = await runModelDiscovery(partial.adapters, partial.options);

    expect(result.skippedSources).toEqual([{ name: 'xai', reason: 'not-configured' }]);
    // A structurally unconfigurable source (bedrock under self-host, xai with no
    // key) must not make every run 'partial' forever: lastSuccessfulRun reads
    // status === 'ok', and without one the startup staleness gate never trips.
    expect(result.outcome).toBe('ok');
    expect(partial.runs.docs[0].status).toBe('ok');
    expect(partial.runs.docs[0].skippedSources).toEqual([{ name: 'xai', reason: 'not-configured' }]);
    expect(partial.catalog.rows).toHaveLength(1);
  });

  describe('deadlines', () => {
    it('commits the sources that finished and reports partial when one hangs', async () => {
      const hung = harness([openaiSource(), stubSource({ name: 'slow-provider', hang: true })]);

      const result = await runModelDiscovery(hung.adapters, { ...hung.options, budgetMs: 1_000 });

      expect(result.outcome).toBe('partial');
      // lastSuccessfulRun is derived from status === 'ok', so a partial run
      // cannot advance it.
      expect(hung.runs.docs[0].status).toBe('partial');
      expect(hung.catalog.rows).toHaveLength(1);
      expect(result.sources.find(report => report.name === 'slow-provider')).toMatchObject({ ok: false });
      expect(result.metrics.SourceFailures).toEqual({ openai: 0, 'slow-provider': 1 });
    });

    it('retries a failed source once and gives up', async () => {
      let calls = 0;
      const flaky = harness([
        stubSource({
          name: 'flaky',
          onFetch: () => {
            calls += 1;
          },
          result: { ok: false, error: 'HTTP 500' },
        }),
      ]);

      const result = await runModelDiscovery(flaky.adapters, flaky.options);

      expect(calls).toBe(2);
      expect(result.outcome).toBe('failed');
      expect(result.sources[0]).toMatchObject({ name: 'flaky', ok: false, error: 'HTTP 500' });
    });
  });

  describe('lease', () => {
    it('is a no-op for a second concurrent invocation', async () => {
      await bench.cache.claimDedup(DISCOVERY_LEASE_KEY, { claimedAt: START.toISOString() }, 10 * 60_000);

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(result).toMatchObject({ outcome: 'skipped', skipReason: 'lease-held' });
      expect(bench.runs.docs).toEqual([]);
      expect(bench.catalog.rows).toEqual([]);
    });

    it('is reclaimable once a crashed run lets it expire', async () => {
      await bench.cache.claimDedup(DISCOVERY_LEASE_KEY, { claimedAt: START.toISOString() }, 60_000);
      bench.advance(61_000);

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(result.outcome).toBe('ok');
    });

    it('is released on a successful terminal outcome', async () => {
      await runModelDiscovery(bench.adapters, bench.options);

      expect(bench.cache.entries.has(DISCOVERY_LEASE_KEY)).toBe(false);
      expect(bench.cache.deleteCalls).toBe(1);
    });

    it('is released when the run throws', async () => {
      bench.catalog.rowsInForceWithRejects = vi.fn().mockRejectedValue(new Error('mongo is down'));

      await expect(runModelDiscovery(bench.adapters, bench.options)).rejects.toThrow('mongo is down');

      expect(bench.cache.entries.has(DISCOVERY_LEASE_KEY)).toBe(false);
    });

    it('sizes the lease at twice the global deadline', async () => {
      await bench.cache.claimDedup(DISCOVERY_LEASE_KEY, {}, 1);
      bench.advance(2);
      const claimed: number[] = [];
      const original = bench.cache.claimDedup.bind(bench.cache);
      bench.cache.claimDedup = async (key, data, ttlMs) => {
        claimed.push(ttlMs);
        return original(key, data, ttlMs);
      };

      await runModelDiscovery(bench.adapters, { ...bench.options, budgetMs: 300_000 });

      expect(claimed).toEqual([2 * (300_000 - 60_000)]);
    });
  });

  describe('absence bookkeeping', () => {
    it('freezes the counters of a backend whose source failed', async () => {
      // Seed the catalog with a model, then fail the only source that lists it.
      await runModelDiscovery(bench.adapters, bench.options);
      bench.advance(60_000);
      const failing = stubSource({ name: 'openai', kind: 'provider', result: { ok: false, error: 'HTTP 503' } });
      bench.adapters.sources = [failing];

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(result.absence.missed).toEqual([]);
      expect(result.absence.frozenBackends).toEqual([ModelBackend.OpenAI]);
      expect(bench.state.misses).toEqual([]);
    });

    it('counts a miss when the source succeeds and the model is gone', async () => {
      await runModelDiscovery(bench.adapters, bench.options);
      bench.advance(60_000);
      bench.adapters.sources = [openaiSource([])];

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(result.absence.missed).toEqual(['gpt-6']);
      expect(bench.state.misses).toEqual(['gpt-6']);
      // One miss is bookkeeping; the transition waits for K misses over 48h.
      expect(bench.catalog.rows).toHaveLength(1);
      expect(result.metrics.ModelsDeprecated).toBe(0);
    });

    it('still counts a miss while an aggregator lists a model the provider dropped', async () => {
      await runModelDiscovery(bench.adapters, bench.options);
      bench.advance(60_000);
      // litellm and models.dev keep retired ids forever, so an aggregator record
      // must neither reset the streak nor prevent the miss.
      bench.adapters.sources = [
        openaiSource([]),
        stubSource({
          name: 'models.dev',
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: { supportsTools: true } }],
        }),
      ];

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(result.absence.missed).toEqual(['gpt-6']);
      expect(result.absence.sighted).toEqual([]);
      expect(bench.state.misses).toEqual(['gpt-6']);
    });

    it('resets the streak the moment the provider lists it again', async () => {
      await runModelDiscovery(bench.adapters, bench.options);
      bench.adapters.sources = [openaiSource([])];
      bench.advance(60_000);
      await runModelDiscovery(bench.adapters, bench.options);
      expect(bench.state.states.get('gpt-6')?.missCount).toBe(1);

      bench.adapters.sources = [openaiSource()];
      bench.advance(60_000);
      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(result.absence.sighted).toEqual(['gpt-6']);
      expect(bench.state.states.get('gpt-6')?.missCount).toBe(0);
    });
  });

  describe('lifecycle', () => {
    const DAY = 24 * 60 * 60_000;

    /** A seed row for gpt-6, so a report-mode run has a catalog to diff against. */
    const seedGpt6 = (harnessed: Harness) =>
      harnessed.catalog.append({
        modelId: 'gpt-6',
        source: 'seed',
        patch: testRecord({ id: 'gpt-6', name: 'GPT-6', contextWindow: 400_000, lifecycle: { status: 'active' } }),
        ownedGroups: ['identity', 'limits', 'dispatch', 'lifecycle'],
        effectiveFrom: new Date(START.getTime() - DAY),
      });

    /** Seed the catalog with gpt-6, then run again `misses` times without it. */
    const missFor = async (harnessed: Harness, misses: number, gapMs = DAY) => {
      let result = await runModelDiscovery(harnessed.adapters, harnessed.options);
      harnessed.adapters.sources = [openaiSource([])];
      for (let miss = 0; miss < misses; miss += 1) {
        harnessed.advance(gapMs);
        result = await runModelDiscovery(harnessed.adapters, harnessed.options);
      }
      return result;
    };

    describe('absence protocol', () => {
      it('deprecates on the third miss of a streak spanning 48h', async () => {
        const result = await missFor(bench, 3);

        expect(result.lifecycle.transitions).toEqual([
          {
            modelId: 'gpt-6',
            from: 'active',
            to: 'deprecated',
            signal: 'absence',
            deprecationDate: '2026-07-29',
            retirementDate: undefined,
            replacedBy: undefined,
            autoApplied: false,
          },
        ]);
        expect(result.lifecycle.wouldDeprecate).toEqual(['gpt-6']);
        expect(result.metrics.ModelsDeprecated).toBe(1);
        expect(bench.runs.docs[3].changes?.deprecated).toEqual(['gpt-6']);
        // The count says one model moved; only the transition says from what, on
        // what signal, and with which dates.
        expect(bench.runs.docs[3].lifecycleTransitions).toEqual([
          {
            modelId: 'gpt-6',
            from: 'active',
            to: 'deprecated',
            signal: 'absence',
            deprecationDate: '2026-07-29',
            autoApplied: false,
          },
        ]);
        expect(bench.catalog.rows).toHaveLength(2);
        expect(bench.catalog.rows[1].patch).toMatchObject({
          id: 'gpt-6',
          name: 'GPT-6',
          lifecycle: { status: 'deprecated', deprecationDate: '2026-07-29' },
        });
      });

      it('reports a never-promoted model it deprecates without counting it toward the alarm', async () => {
        bench.catalog.append({
          modelId: 'gpt-6',
          source: 'discovery',
          patch: testRecord({
            id: 'gpt-6',
            name: 'GPT-6',
            contextWindow: 400_000,
            lifecycle: { status: 'discovered' },
            autoDisabled: true,
          }),
          ownedGroups: ['identity', 'limits', 'dispatch', 'lifecycle', 'availability'],
          effectiveFrom: new Date(START.getTime() - DAY),
        });

        // Missing from the first run on, so no run ever sees it and promotes it.
        bench.adapters.sources = [openaiSource([])];
        let result = await runModelDiscovery(bench.adapters, bench.options);
        for (let miss = 1; miss < 3; miss += 1) {
          bench.advance(DAY);
          result = await runModelDiscovery(bench.adapters, bench.options);
        }

        expect(result.lifecycle.transitions).toMatchObject([
          { modelId: 'gpt-6', from: 'discovered', to: 'deprecated', signal: 'absence' },
        ]);
        expect(bench.runs.docs[2].changes?.deprecated).toEqual(['gpt-6']);
        expect(result.metrics.ModelsDeprecated).toBe(0);
      });

      it('waits while only two misses have accrued', async () => {
        const result = await missFor(bench, 2);

        expect(result.lifecycle.transitions).toEqual([]);
        expect(bench.catalog.rows).toHaveLength(1);
      });

      it('waits while three misses fit inside 48h', async () => {
        const result = await missFor(bench, 3, 6 * 60 * 60_000);

        expect(result.lifecycle.transitions).toEqual([]);
      });

      it('neither increments nor resets the streak on a failed fetch', async () => {
        await runModelDiscovery(bench.adapters, bench.options);
        bench.adapters.sources = [openaiSource([])];
        bench.advance(DAY);
        await runModelDiscovery(bench.adapters, bench.options);

        bench.adapters.sources = [stubSource({ name: 'openai', result: { ok: false, error: 'HTTP 503' } })];
        bench.advance(DAY);
        const frozen = await runModelDiscovery(bench.adapters, bench.options);
        expect(frozen.absence.frozenBackends).toEqual([ModelBackend.OpenAI]);
        expect(bench.state.states.get('gpt-6')?.missCount).toBe(1);

        bench.adapters.sources = [openaiSource([])];
        bench.advance(DAY);
        const third = await runModelDiscovery(bench.adapters, bench.options);
        // Two misses so far: the failed run in the middle bought the provider a
        // free pass rather than a strike.
        expect(third.lifecycle.transitions).toEqual([]);

        bench.advance(DAY);
        const fourth = await runModelDiscovery(bench.adapters, bench.options);
        expect(fourth.lifecycle.transitions).toHaveLength(1);
      });

      it('resets the streak on a sighting', async () => {
        await missFor(bench, 2);
        bench.adapters.sources = [openaiSource()];
        bench.advance(DAY);
        await runModelDiscovery(bench.adapters, bench.options);
        expect(bench.state.states.get('gpt-6')?.missCount).toBe(0);

        bench.adapters.sources = [openaiSource([])];
        bench.advance(DAY);
        const result = await runModelDiscovery(bench.adapters, bench.options);

        expect(result.lifecycle.transitions).toEqual([]);
      });

      it('appends nothing more once the model is deprecated', async () => {
        await missFor(bench, 3);
        bench.advance(DAY);

        const result = await runModelDiscovery(bench.adapters, bench.options);

        expect(result.lifecycle.transitions).toEqual([]);
        expect(bench.catalog.rows).toHaveLength(2);
        // Still counted as missing, which is only possible if the graduation row
        // kept the identity group it took over from the row it superseded.
        expect(result.absence.missed).toEqual(['gpt-6']);
      });

      it('keeps the credits of the discovery row it graduates', async () => {
        await missFor(bench, 3);

        const [sighted, graduation] = bench.catalog.rows;
        expect(sighted.contributors).toContainEqual({ group: 'identity', source: 'openai' });
        // planPass hands planLifecycle the in-force credits; without them the graduation would
        // blanket-credit discovery, and the read path interprets the availability credit.
        expect(graduation.contributors).toEqual(
          expect.arrayContaining([
            { group: 'identity', source: 'openai' },
            { group: 'limits', source: 'openai' },
          ])
        );
        // The deprecation is the absence protocol's, not the provider's that listed the model before.
        expect(graduation.contributors).toContainEqual({ group: 'lifecycle', source: 'absence' });
      });

      it('plans the graduation but writes nothing in report mode', async () => {
        // Report mode never applies a miss, so the plan has to reach the same
        // verdict from the counters as they stood when the run started.
        const reporting = harness([openaiSource([])], { modelDiscoveryMode: 'report' });
        await seedGpt6(reporting);
        reporting.state.states.set('gpt-6', {
          modelId: 'gpt-6',
          missCount: 2,
          firstMissAt: new Date(START.getTime() - 72 * 60 * 60_000),
          createdAt: START,
          updatedAt: START,
        });

        const result = await runModelDiscovery(reporting.adapters, reporting.options);

        expect(result.lifecycle.wouldDeprecate).toEqual(['gpt-6']);
        expect(result.lifecycle.transitions[0]).toMatchObject({ from: 'active', to: 'deprecated' });
        expect(reporting.catalog.rows).toHaveLength(1);
        expect(reporting.state.misses).toEqual([]);
      });
    });

    describe('bedrock inference profiles', () => {
      const bedrockRecord = (id: string, name: string) =>
        testRecord({
          id,
          vendor: 'anthropic',
          backend: ModelBackend.Bedrock,
          name,
          adapterFamily: 'bedrock-anthropic',
          dispatchProfile: { maxTokensParam: 'max_tokens', toolTransport: 'native' },
          lifecycle: { status: 'active' },
        });

      const seedActive = (harnessed: Harness, id: string, name: string) =>
        harnessed.catalog.append({
          modelId: id,
          source: 'seed',
          patch: bedrockRecord(id, name),
          ownedGroups: ['identity', 'limits', 'dispatch', 'lifecycle'],
          effectiveFrom: new Date(START.getTime() - DAY),
        });

      // The listing carries the bare foundation id, never a profile id; the
      // catalog holds the profile id it is built from.
      const bareFoundation: DiscoveredModel = {
        modelId: 'anthropic.claude-sonnet-4-6',
        patch: bedrockRecord('anthropic.claude-sonnet-4-6', 'Claude Sonnet 4.6 (Bedrock)'),
        lifecycleEvidence: 'typed',
      };

      it('never absence-graduates a profile id the foundation listing covers', async () => {
        const bedrock = harness([
          stubSource({
            name: 'bedrock',
            kind: 'provider',
            records: [bareFoundation],
            authoritativeFor: [ModelBackend.Bedrock],
          }),
        ]);
        await seedActive(bedrock, 'global.anthropic.claude-sonnet-4-6', 'Claude Sonnet 4.6 (global)');
        // Control: a bare Bedrock id the listing does NOT carry must still
        // graduate, or a fix that disabled absence for all of Bedrock would pass.
        await seedActive(bedrock, 'anthropic.foo-v1:0', 'Foo');

        for (let run = 0; run < 3; run += 1) {
          if (run > 0) bedrock.advance(DAY);
          await runModelDiscovery(bedrock.adapters, bedrock.options);
        }

        const profileRows = bedrock.catalog.rows.filter(row => row.modelId === 'global.anthropic.claude-sonnet-4-6');
        expect(profileRows.some(row => row.patch.lifecycle?.status === 'deprecated')).toBe(false);
        expect(bedrock.state.states.get('global.anthropic.claude-sonnet-4-6')?.missCount ?? 0).toBe(0);

        const controlRows = bedrock.catalog.rows.filter(row => row.modelId === 'anthropic.foo-v1:0');
        expect(controlRows.some(row => row.patch.lifecycle?.status === 'deprecated')).toBe(true);
      });

      it('writes the base lifecycle onto a catalogued profile row and surfaces source gaps', async () => {
        const legacy = { status: 'legacy' as const, deprecationDate: '2026-07-08', retirementDate: '2027-01-08' };
        const gap = { source: 'bedrock', modelId: 'meta.llama3-70b-instruct-v1:0', reason: 'no lifecycle' };
        const bedrock = harness([
          stubSource({
            name: 'bedrock',
            kind: 'provider',
            result: {
              ok: true,
              authoritativeFor: [ModelBackend.Bedrock],
              records: [
                { ...bareFoundation, patch: { ...bareFoundation.patch, lifecycle: legacy } },
                {
                  modelId: 'global.anthropic.claude-sonnet-4-6',
                  patch: { lifecycle: legacy },
                  lifecycleEvidence: 'typed',
                },
              ],
              dropped: [gap],
            },
          }),
        ]);
        await seedActive(bedrock, 'global.anthropic.claude-sonnet-4-6', 'Claude Sonnet 4.6 (global)');

        await runModelDiscovery(bedrock.adapters, bedrock.options);

        const profileRow = bedrock.catalog.rows.find(
          row => row.modelId === 'global.anthropic.claude-sonnet-4-6' && row.source === 'discovery'
        );
        expect(profileRow?.patch.lifecycle).toMatchObject(legacy);
        expect(bedrock.runs.docs.at(-1)?.droppedRecords).toContainEqual(gap);
      });

      it('keeps an aggregator deprecation for a profile id whose foundation is still active', async () => {
        const profileId = 'global.anthropic.claude-sonnet-4-6';
        const bedrock = harness([
          stubSource({
            name: 'bedrock',
            kind: 'provider',
            records: normalizeBedrockModels({
              summaries: [{ modelId: 'anthropic.claude-sonnet-4-6', modelLifecycle: { status: 'ACTIVE' } }],
              catalogModelIds: [profileId],
            }),
            authoritativeFor: [ModelBackend.Bedrock],
          }),
          // Two agreeing aggregators, since a lone aggregator sunset of a held model is only a suggestion.
          ...['litellm', 'models.dev'].map(name =>
            stubSource({
              name,
              kind: 'aggregator',
              records: [
                {
                  modelId: profileId,
                  lifecycleEvidence: 'typed',
                  patch: { lifecycle: { status: 'deprecated', deprecationDate: '2026-07-01' } },
                },
              ],
            })
          ),
        ]);
        await seedActive(bedrock, profileId, 'Claude Sonnet 4.6 (global)');

        await runModelDiscovery(bedrock.adapters, bedrock.options);

        const profileRow = bedrock.catalog.rows.find(row => row.modelId === profileId && row.source === 'discovery');
        expect(profileRow?.patch.lifecycle).toMatchObject({ status: 'deprecated', deprecationDate: '2026-07-01' });
      });

      describe('frozen profile ids', () => {
        it('persists and warns on a profile id whose foundation id the listing omitted', async () => {
          const bedrock = harness([
            stubSource({
              name: 'bedrock',
              kind: 'provider',
              records: [bareFoundation],
              authoritativeFor: [ModelBackend.Bedrock],
            }),
          ]);
          await seedActive(bedrock, 'global.anthropic.claude-opus-9-v1:0', 'Claude Opus 9 (global)');

          const result = await runModelDiscovery(bedrock.adapters, bedrock.options);

          expect(result.absence.frozenProfileIds).toEqual(['global.anthropic.claude-opus-9-v1:0']);
          expect(bedrock.runs.docs.at(-1)?.frozenProfileIds).toEqual(['global.anthropic.claude-opus-9-v1:0']);
          expect(bedrock.warnings.some(message => message.includes('global.anthropic.claude-opus-9-v1:0'))).toBe(true);
        });

        it('persists an empty list and stays quiet when nothing is frozen', async () => {
          const bedrock = harness([
            stubSource({
              name: 'bedrock',
              kind: 'provider',
              records: [bareFoundation],
              authoritativeFor: [ModelBackend.Bedrock],
            }),
          ]);

          await runModelDiscovery(bedrock.adapters, bedrock.options);

          expect(bedrock.runs.docs.at(-1)?.frozenProfileIds).toEqual([]);
          expect(bedrock.warnings.some(message => message.includes('frozen'))).toBe(false);
        });

        it('caps the logged profile ids at 20 and counts the rest', async () => {
          const bedrock = harness([
            stubSource({
              name: 'bedrock',
              kind: 'provider',
              records: [bareFoundation],
              authoritativeFor: [ModelBackend.Bedrock],
            }),
          ]);
          for (let index = 0; index < 21; index += 1) {
            await seedActive(bedrock, `global.anthropic.claude-opus-${index}-v1:0`, `Opus ${index}`);
          }

          const result = await runModelDiscovery(bedrock.adapters, bedrock.options);

          expect(result.absence.frozenProfileIds).toHaveLength(21);
          const warning = bedrock.warnings.find(message => message.includes('frozen'));
          expect(warning).toContain('21 Bedrock profile id(s) frozen');
          expect(warning).toContain('(+1 more)');
        });
      });
    });

    describe('absence recovery', () => {
      const RECOVERY_AT = new Date('2026-12-01T10:00:00Z');
      const READ_CTX = { apiKeys: null, isSelfHost: false, bedrockReachable: true };
      const foundation: DiscoveredModel = {
        modelId: FOUNDATION_ID,
        patch: profileRecord({ id: FOUNDATION_ID, name: 'Claude Sonnet 4.6' }),
      };
      const bedrockListing = (extra: DiscoverySource[] = [], settings: Partial<Record<SettingKey, unknown>> = {}) =>
        harness(
          [
            stubSource({
              name: 'bedrock',
              kind: 'provider',
              records: [foundation],
              authoritativeFor: [ModelBackend.Bedrock],
            }),
            ...extra,
          ],
          settings
        );
      const toRecoveryRun = (harnessed: Harness) => harnessed.advance(RECOVERY_AT.getTime() - START.getTime());
      const rowsInForce = async (harnessed: Harness) =>
        (await harnessed.catalog.rowsInForceWithRejects(new Date(8_640_000_000_000_000))).rows;
      const resolvedLifecycleOf = async (harnessed: Harness, modelId: string) =>
        resolveCatalogRecords(await rowsInForce(harnessed)).get(modelId)?.record.lifecycle;
      const recoveryWritten = (harnessed: Harness) =>
        harnessed.catalog.rows.some(row => row.note?.includes('discovery:absence-recovery@'));
      const aggregatorsReporting = (feeds: string[], modelId: string, patch: DiscoveredModel['patch']) =>
        feeds.map(name =>
          stubSource({ name, kind: 'aggregator', records: [{ modelId, lifecycleEvidence: 'typed', patch }] })
        );
      const GPT6_GRADUATED = { status: 'deprecated' as const, deprecationDate: '2026-07-29' };
      /** A vendor sunset a day after gpt-6's graduation: mergeLifecycle clamps it back to the graduation. */
      const LATER_SUNSET = { status: 'deprecated' as const, deprecationDate: '2026-07-30' };

      /** gpt-6 as a catalog that never missed it holds it after one more run of `sources`. */
      const neverMissed = async (sources: DiscoverySource[]) => {
        const control = harness([openaiSource()]);
        await runModelDiscovery(control.adapters, control.options);
        control.adapters.sources = sources;
        control.advance(DAY);
        await runModelDiscovery(control.adapters, control.options);
        return resolvedLifecycleOf(control, 'gpt-6');
      };

      /** The profile id as the read path sees it: the merged lifecycle, and the date /api/models hides it from. */
      const readProfile = async (harnessed: Harness) => {
        const own = (await rowsInForce(harnessed)).filter(row => row.modelId === PROFILE_ID);
        return {
          lifecycle: resolveCatalogRecords(own).get(PROFILE_ID)?.record.lifecycle,
          servedDeprecationDate: mergeCatalogWithDrops(
            [toModelInfo(profileRecord() as RenderableModelRecord)],
            own,
            READ_CTX
          ).models[0].deprecationDate,
        };
      };
      const profileRowsAt = (harnessed: Harness, effectiveFrom: Date) =>
        harnessed.catalog.rows.filter(
          row => row.modelId === PROFILE_ID && row.effectiveFrom.getTime() === effectiveFrom.getTime()
        );

      it('heals the graduation-repair-restatement sequence on the next run that sights the profile', async () => {
        const bedrock = bedrockListing();
        await appendAbsenceHistory(bedrock.catalog);
        toRecoveryRun(bedrock);

        expect(await readProfile(bedrock)).toEqual({ lifecycle: GRADUATED, servedDeprecationDate: '2026-08-03' });

        const result = await runModelDiscovery(bedrock.adapters, bedrock.options);

        const [recovery] = profileRowsAt(bedrock, RECOVERY_AT);
        expect(recovery).toMatchObject({
          source: 'discovery',
          note: 'discovery:absence-recovery@2026-12-01T10:00:00.000Z',
          ownedGroups: ENRICHED_GROUPS,
        });
        expect(recovery.patch).not.toHaveProperty('lifecycle');
        expect(await readProfile(bedrock)).toEqual({
          lifecycle: { status: 'active' },
          servedDeprecationDate: undefined,
        });
        expect(result.diff).toContainEqual(
          expect.objectContaining({ modelId: PROFILE_ID, changedKeys: ['lifecycle'], lifecycleStatus: 'active' })
        );
        expect(result.metrics.ModelsDeprecated).toBe(0);
        expect(bedrock.infos).toContainEqual(expect.stringContaining(`${PROFILE_ID} sighted again`));

        const written = bedrock.catalog.rows.length;
        bedrock.advance(DAY);
        await runModelDiscovery(bedrock.adapters, bedrock.options);
        expect(bedrock.catalog.rows).toHaveLength(written);
      });

      it('restores the lifecycle an OpenAI model held before a graduation once the provider lists it again', async () => {
        await missFor(bench, 3);
        expect(resolveCatalogRecords(bench.catalog.rows.slice(1)).get('gpt-6')?.record.lifecycle).toMatchObject({
          status: 'deprecated',
        });

        bench.adapters.sources = [openaiSource()];
        bench.advance(DAY);
        const result = await runModelDiscovery(bench.adapters, bench.options);

        const [introduced, graduation, recovery] = bench.catalog.rows;
        expect(graduation.note).toMatch(/^discovery:absence@/);
        expect(recovery.note).toMatch(/^discovery:absence-recovery@/);
        expect(recovery.patch.lifecycle).toEqual(introduced.patch.lifecycle);
        expect(recovery.ownedGroups).toEqual(graduation.ownedGroups);
        expect(await resolvedLifecycleOf(bench, 'gpt-6')).toEqual({ status: 'active' });
        expect(result.absence.sighted).toEqual(['gpt-6']);
      });

      it('keeps the deprecation a restatement by the previous writer credits to a feed', async () => {
        const bedrock = bedrockListing();
        await appendAbsenceHistory(bedrock.catalog, 'legacy');
        toRecoveryRun(bedrock);

        await runModelDiscovery(bedrock.adapters, bedrock.options);

        expect(recoveryWritten(bedrock)).toBe(false);
        expect(await readProfile(bedrock)).toEqual({ lifecycle: GRADUATED, servedDeprecationDate: '2026-08-03' });
      });

      // mergeLifecycle stores both with the graduation's own status and date; only the credit says a feed spoke.
      it.each([
        { name: 'a later date', lifecycle: { status: 'deprecated' as const, deprecationDate: '2026-09-15' } },
        { name: 'a status-only sunset', lifecycle: { status: 'deprecated' as const } },
      ])('keeps a deprecation two aggregators reported after the graduation: $name', async ({ lifecycle }) => {
        await missFor(bench, 3);
        bench.adapters.sources = [
          openaiSource([]),
          ...aggregatorsReporting(['litellm', 'models.dev'], 'gpt-6', { maxOutputTokens: 64_000, lifecycle }),
        ];
        bench.advance(DAY);
        await runModelDiscovery(bench.adapters, bench.options);

        const [, graduation, reported] = bench.catalog.rows;
        expect(graduation.patch.lifecycle).toEqual(GPT6_GRADUATED);
        expect(reported.patch.lifecycle).toEqual(GPT6_GRADUATED);
        expect(reported.contributors?.find(credit => credit.group === 'lifecycle')?.source).toMatch(
          /^(litellm|models\.dev)$/
        );

        bench.adapters.sources = [openaiSource()];
        bench.advance(DAY);
        const result = await runModelDiscovery(bench.adapters, bench.options);

        expect(result.absence.sighted).toEqual(['gpt-6']);
        expect(recoveryWritten(bench)).toBe(false);
        expect(await resolvedLifecycleOf(bench, 'gpt-6')).toEqual(GPT6_GRADUATED);
      });

      it('recovers after a run that skipped it, where the provider claimed active with a future date', async () => {
        const activeWithDate: DiscoveredModel = {
          ...gpt6,
          lifecycleEvidence: 'typed',
          patch: { ...gpt6.patch, lifecycle: { status: 'active', retirementDate: '2027-06-01' } },
        };
        await missFor(bench, 3);
        bench.adapters.sources = [openaiSource([activeWithDate])];
        // Every pass of the run fails the read; the next run's succeeds.
        const history = vi.spyOn(bench.catalog, 'historyForModel').mockRejectedValue(new Error('cursor timed out'));
        bench.advance(DAY);
        await runModelDiscovery(bench.adapters, bench.options);

        // The date merged into the deprecation in force, but the claim reports no sunset, so absence keeps the credit.
        const skipped = bench.catalog.rows.at(-1);
        expect(skipped?.patch.lifecycle).toEqual({ ...GPT6_GRADUATED, retirementDate: '2027-06-01' });
        expect(skipped?.contributors).toContainEqual({ group: 'lifecycle', source: 'absence' });
        expect(bench.warnings).toContainEqual(expect.stringContaining('gpt-6 history read failed'));
        expect(recoveryWritten(bench)).toBe(false);

        history.mockRestore();
        for (let run = 0; run < 2; run += 1) {
          bench.advance(DAY);
          await runModelDiscovery(bench.adapters, bench.options);
        }

        expect(recoveryWritten(bench)).toBe(true);
        const recovered = await resolvedLifecycleOf(bench, 'gpt-6');
        expect(recovered).toEqual({ status: 'active', retirementDate: '2027-06-01' });
        expect(recovered).toEqual(await neverMissed([openaiSource([activeWithDate])]));
      });

      it('recovers to the never-missed state when the provider claims active with a past retirement date', async () => {
        // The picker hides a model by its deprecationDate only, so this claim leaves a never-missed model visible.
        const pastRetirement: DiscoveredModel = {
          ...gpt6,
          lifecycleEvidence: 'typed',
          patch: { ...gpt6.patch, lifecycle: { status: 'active', retirementDate: '2026-07-15' } },
        };
        await missFor(bench, 3);
        bench.adapters.sources = [openaiSource([pastRetirement])];
        bench.advance(DAY);
        await runModelDiscovery(bench.adapters, bench.options);

        expect(recoveryWritten(bench)).toBe(true);
        const recovered = await resolvedLifecycleOf(bench, 'gpt-6');
        expect(recovered).toEqual({ status: 'active', retirementDate: '2026-07-15' });
        expect(recovered).toEqual(await neverMissed([openaiSource([pastRetirement])]));
      });

      it('recovers to the never-missed state when one aggregator alone reports a sunset', async () => {
        const lone = aggregatorsReporting(['litellm'], 'gpt-6', {
          lifecycle: { status: 'deprecated', deprecationDate: '2026-07-01' },
        });
        await missFor(bench, 3);
        bench.adapters.sources = [openaiSource(), ...lone];
        bench.advance(DAY);
        await runModelDiscovery(bench.adapters, bench.options);

        expect(recoveryWritten(bench)).toBe(true);
        const recovered = await resolvedLifecycleOf(bench, 'gpt-6');
        expect(recovered).toEqual({ status: 'active' });
        expect(recovered).toEqual(await neverMissed([openaiSource(), ...lone]));
      });

      it('credits a corroborated sunset that moves no value to its source once, then writes nothing', async () => {
        await missFor(bench, 3);
        bench.adapters.sources = [
          openaiSource([]),
          ...aggregatorsReporting(['litellm', 'models.dev'], 'gpt-6', { lifecycle: LATER_SUNSET }),
        ];
        bench.advance(DAY);
        const first = await runModelDiscovery(bench.adapters, bench.options);

        const recredited = bench.catalog.rows.at(-1);
        expect(recredited?.patch.lifecycle).toEqual(GPT6_GRADUATED);
        expect(recredited?.contributors?.find(credit => credit.group === 'lifecycle')?.source).toMatch(
          /^(litellm|models\.dev)$/
        );
        expect(first.diff).toContainEqual(expect.objectContaining({ modelId: 'gpt-6', changedKeys: ['contributors'] }));
        expect(first.lifecycle.transitions).toEqual([]);
        expect(first.metrics.ModelsDeprecated).toBe(0);

        const written = bench.catalog.rows.length;
        for (let run = 0; run < 3; run += 1) {
          bench.advance(DAY);
          const result = await runModelDiscovery(bench.adapters, bench.options);
          expect(result.metrics.ModelsDeprecated).toBe(0);
        }
        expect(bench.catalog.rows).toHaveLength(written);
      });

      it('keeps a re-credited deprecation through a relisting run the aggregators miss', async () => {
        const reporting = aggregatorsReporting(['litellm', 'models.dev'], 'gpt-6', { lifecycle: LATER_SUNSET });
        await missFor(bench, 3);
        bench.adapters.sources = [openaiSource([]), ...reporting];
        bench.advance(DAY);
        await runModelDiscovery(bench.adapters, bench.options);

        bench.adapters.sources = [
          openaiSource(),
          ...['litellm', 'models.dev'].map(name =>
            stubSource({ name, kind: 'aggregator', result: { ok: false, error: 'HTTP 503' } })
          ),
        ];
        bench.advance(DAY);
        const relisted = await runModelDiscovery(bench.adapters, bench.options);

        expect(relisted.absence.sighted).toEqual(['gpt-6']);
        expect(recoveryWritten(bench)).toBe(false);
        expect(await resolvedLifecycleOf(bench, 'gpt-6')).toEqual(GPT6_GRADUATED);

        // Their return finds the model already deprecated, so nothing transitions or counts.
        bench.adapters.sources = [openaiSource(), ...reporting];
        bench.advance(DAY);
        const returned = await runModelDiscovery(bench.adapters, bench.options);

        expect(returned.lifecycle.transitions).toEqual([]);
        expect(returned.metrics.ModelsDeprecated).toBe(0);
      });

      it('keeps an operator lifecycle in force over a recovered model', async () => {
        const bedrock = bedrockListing();
        await appendAbsenceHistory(bedrock.catalog);
        await bedrock.catalog.append({
          modelId: PROFILE_ID,
          source: 'operator',
          patch: { lifecycle: { status: 'deprecated', deprecationDate: '2026-10-01' } },
          ownedGroups: ['lifecycle'],
          effectiveFrom: new Date('2026-09-15T00:00:00Z'),
          note: 'retired by hand',
        });
        toRecoveryRun(bedrock);

        await runModelDiscovery(bedrock.adapters, bedrock.options);

        expect(profileRowsAt(bedrock, RECOVERY_AT)).toHaveLength(1);
        expect(await readProfile(bedrock)).toEqual({
          lifecycle: { status: 'deprecated', deprecationDate: '2026-10-01' },
          servedDeprecationDate: '2026-10-01',
        });
      });

      it('leaves a seed deprecation standing under the recovery', async () => {
        const bedrock = bedrockListing();
        await appendAbsenceHistory(bedrock.catalog);
        const seedSunset = { status: 'deprecated' as const, deprecationDate: '2026-11-15' };
        await appendSeedRow(bedrock.catalog, seedSunset, new Date('2026-10-01T00:00:00Z'));
        toRecoveryRun(bedrock);

        await runModelDiscovery(bedrock.adapters, bedrock.options);

        expect(profileRowsAt(bedrock, RECOVERY_AT)).toHaveLength(1);
        expect(await readProfile(bedrock)).toEqual({ lifecycle: seedSunset, servedDeprecationDate: '2026-11-15' });
      });

      it('leaves the deprecation in force while two aggregators agree on a sunset this run', async () => {
        const bedrock = bedrockListing(
          aggregatorsReporting(['litellm', 'models.dev'], PROFILE_ID, {
            lifecycle: { status: 'deprecated', deprecationDate: '2026-11-20' },
          })
        );
        await appendAbsenceHistory(bedrock.catalog);
        toRecoveryRun(bedrock);

        const result = await runModelDiscovery(bedrock.adapters, bedrock.options);

        expect(recoveryWritten(bedrock)).toBe(false);
        expect(await readProfile(bedrock)).toEqual({ lifecycle: GRADUATED, servedDeprecationDate: '2026-08-03' });
        // Hidden when the run started, so nothing transitions and the alarm does not count it.
        expect(result.lifecycle.transitions.filter(transition => transition.modelId === PROFILE_ID)).toEqual([]);
        expect(result.metrics.ModelsDeprecated).toBe(0);
      });

      it('settles when the sunset two aggregators report equals the graduation', async () => {
        await missFor(bench, 3);
        bench.adapters.sources = [
          openaiSource(),
          ...aggregatorsReporting(['litellm', 'models.dev'], 'gpt-6', { lifecycle: GPT6_GRADUATED }),
        ];

        const counts: number[] = [];
        for (let run = 0; run < 3; run += 1) {
          bench.advance(DAY);
          const result = await runModelDiscovery(bench.adapters, bench.options);
          expect(result.metrics.ModelsDeprecated).toBe(0);
          counts.push(bench.catalog.rows.length);
        }

        expect(new Set(counts).size).toBe(1);
        expect(recoveryWritten(bench)).toBe(false);
        expect(await resolvedLifecycleOf(bench, 'gpt-6')).toEqual(GPT6_GRADUATED);
      });

      it('keeps a model the provider still omits deprecated, with the lifecycle credited to absence', async () => {
        await missFor(bench, 3);
        bench.adapters.sources = [
          openaiSource([]),
          stubSource({
            name: 'models.dev',
            kind: 'aggregator',
            records: [{ modelId: 'gpt-6', patch: { maxOutputTokens: 64_000 } }],
          }),
        ];
        bench.advance(DAY);

        const result = await runModelDiscovery(bench.adapters, bench.options);

        const restated = bench.catalog.rows.at(-1);
        expect(restated?.note).toMatch(/^discovery:models\.dev@/);
        expect(restated?.patch.lifecycle).toMatchObject({ status: 'deprecated' });
        expect(restated?.contributors).toContainEqual({ group: 'lifecycle', source: 'absence' });
        expect(bench.catalog.rows.some(row => row.note?.includes('absence-recovery'))).toBe(false);
        expect(result.absence.missed).toEqual(['gpt-6']);
      });

      it('plans the recovery but writes nothing in report mode', async () => {
        const reporting = bedrockListing([], { modelDiscoveryMode: 'report' });
        await appendAbsenceHistory(reporting.catalog);
        const written = reporting.catalog.rows.length;
        toRecoveryRun(reporting);

        const result = await runModelDiscovery(reporting.adapters, reporting.options);

        expect(result.diff).toContainEqual(
          expect.objectContaining({ modelId: PROFILE_ID, changedKeys: ['lifecycle'] })
        );
        expect(reporting.catalog.rows).toHaveLength(written);
      });
    });

    describe('typed and docs signals', () => {
      const sunset = (lifecycle: NonNullable<DiscoveredModel['patch']['lifecycle']>, evidence: 'typed' | 'docs') => ({
        ...gpt6,
        patch: { ...gpt6.patch, lifecycle },
        lifecycleEvidence: evidence,
      });

      /** Seed gpt-6 as active, then report it again with the lifecycle under test. */
      const secondRun = async (harnessed: Harness, sources: DiscoverySource[]) => {
        await runModelDiscovery(harnessed.adapters, harnessed.options);
        harnessed.adapters.sources = sources;
        harnessed.advance(60_000);
        return runModelDiscovery(harnessed.adapters, harnessed.options);
      };

      describe('a future date an aggregator repeats after the provider reported the model undated', () => {
        const FUTURE = '2026-12-01';
        const undated = sunset({ status: 'active' }, 'typed');
        const aggregator = () =>
          stubSource({
            name: 'models.dev',
            kind: 'aggregator',
            records: [
              {
                modelId: 'gpt-6',
                patch: { lifecycle: { status: 'active', deprecationDate: FUTURE } },
                lifecycleEvidence: 'typed',
              },
            ],
          });
        const writtenDates = (harnessed: Harness) =>
          harnessed.catalog.rows
            .filter(row => row.modelId === 'gpt-6')
            .map(row => (row.patch.lifecycle as { deprecationDate?: string } | undefined)?.deprecationDate)
            .filter(date => date !== undefined);

        /** A second provider on the backend keeps the aggregator from being gap-fill only. */
        const azure = () =>
          stubSource({ name: 'azure', kind: 'provider', records: [gpt6], authoritativeFor: [ModelBackend.OpenAI] });

        const firstPass = async (harnessed: Harness) => {
          harnessed.adapters.sources = [openaiSource([undated]), azure(), aggregator()];
          await runModelDiscovery(harnessed.adapters, harnessed.options);
          expect(writtenDates(harnessed)).toEqual([]);
          harnessed.advance(60_000);
        };

        it.each([
          {
            name: 'stays refused on a run where the provider fetch fails',
            openai: () => stubSource({ name: 'openai', kind: 'provider', result: { ok: false, error: 'HTTP 503' } }),
            expected: [] as string[],
          },
          {
            name: 'stays refused when the provider is not configured',
            openai: () => stubSource({ name: 'openai', kind: 'provider', configured: false }),
            expected: [] as string[],
          },
        ])('$name', async ({ openai, expected }) => {
          await firstPass(bench);
          bench.adapters.sources = [openai(), azure(), aggregator()];

          const result = await runModelDiscovery(bench.adapters, bench.options);

          expect(writtenDates(bench)).toEqual(expected);
          expect(result.lifecycle.suggestions).toContainEqual(
            expect.objectContaining({
              modelId: 'gpt-6',
              status: 'active',
              deprecationDate: FUTURE,
              source: 'models.dev',
            })
          );
        });
      });

      it('transitions on the first run a typed source reports it', async () => {
        const result = await secondRun(bench, [
          openaiSource([sunset({ status: 'legacy', deprecationDate: '2026-07-30' }, 'typed')]),
        ]);

        expect(result.lifecycle.transitions[0]).toMatchObject({
          modelId: 'gpt-6',
          from: 'active',
          to: 'legacy',
          signal: 'typed',
          deprecationDate: '2026-07-30',
        });
        expect(bench.catalog.rows[1].patch).toMatchObject({ lifecycle: { status: 'legacy' } });
        expect(bench.warnings.some(message => message.startsWith('[model-sunset]'))).toBe(true);
      });

      it('reports and logs a future date a typed source set without a status change', async () => {
        const result = await secondRun(bench, [
          openaiSource([sunset({ status: 'active', deprecationDate: '2026-12-01' }, 'typed')]),
        ]);

        // Not a deprecation this run, but the picker drops the model the day the
        // date passes, so it cannot be invisible until then.
        expect(result.lifecycle.transitions).toEqual([]);
        expect(result.metrics.ModelsDeprecated).toBe(0);
        expect(result.lifecycle.dateChanges).toEqual([
          {
            modelId: 'gpt-6',
            status: 'active',
            signal: 'typed',
            previousDeprecationDate: undefined,
            deprecationDate: '2026-12-01',
            previousRetirementDate: undefined,
            retirementDate: undefined,
          },
        ]);
        expect(bench.warnings.some(message => message.startsWith('[model-sunset]'))).toBe(true);
      });

      it('queues a docs-only deprecation instead of writing it', async () => {
        const result = await secondRun(bench, [
          openaiSource([sunset({ status: 'deprecated', deprecationDate: '2026-07-30' }, 'docs')]),
        ]);

        expect(result.lifecycle.transitions).toEqual([]);
        expect(result.metrics.ModelsDeprecated).toBe(0);
        expect(bench.catalog.rows).toHaveLength(1);
        expect(result.lifecycle.suggestions[0]).toMatchObject({
          modelId: 'gpt-6',
          status: 'deprecated',
          deprecationDate: '2026-07-30',
          source: 'openai',
        });
        expect(bench.state.suggestions[0]).toMatchObject({
          modelId: 'gpt-6',
          suggestion: { status: 'deprecated', source: 'openai' },
        });
      });

      it('records no suggestion in report mode', async () => {
        const docs = sunset({ status: 'deprecated', deprecationDate: '2026-07-30' }, 'docs');
        const reporting = harness([openaiSource([docs])], { modelDiscoveryMode: 'report' });
        await seedGpt6(reporting);

        const result = await runModelDiscovery(reporting.adapters, reporting.options);

        expect(result.lifecycle.suggestions).toHaveLength(1);
        expect(reporting.state.suggestions).toEqual([]);
      });

      it('writes the docs dates once a typed source corroborates the sunset', async () => {
        const result = await secondRun(bench, [
          openaiSource([sunset({ status: 'deprecated', deprecationDate: '2026-07-30' }, 'docs')]),
          stubSource({
            name: 'litellm',
            kind: 'aggregator',
            records: [{ modelId: 'gpt-6', patch: { lifecycle: { status: 'deprecated' } }, lifecycleEvidence: 'typed' }],
          }),
        ]);

        expect(result.lifecycle.transitions[0]).toMatchObject({ to: 'deprecated', deprecationDate: '2026-07-30' });
        expect(bench.catalog.rows[1].patch).toMatchObject({
          lifecycle: { status: 'deprecated', deprecationDate: '2026-07-30' },
        });
      });

      const litellmSunset = (name: string) =>
        stubSource({
          name,
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: { lifecycle: { status: 'deprecated' } }, lifecycleEvidence: 'typed' }],
        });

      it('queues a lone aggregator sunset of a listed model instead of writing it', async () => {
        const result = await secondRun(bench, [openaiSource([gpt6]), litellmSunset('litellm')]);

        expect(result.lifecycle.transitions).toEqual([]);
        expect(bench.catalog.rows.some(row => row.patch.lifecycle?.status === 'deprecated')).toBe(false);
        expect(result.lifecycle.suggestions).toEqual([
          expect.objectContaining({ modelId: 'gpt-6', status: 'deprecated', source: 'litellm' }),
        ]);
      });

      it('withholds a lone aggregator sunset of a static model that has no catalog row yet', async () => {
        const gpt4o: DiscoveredModel = { ...gpt6, modelId: 'gpt-4o', patch: { ...gpt6.patch, id: 'gpt-4o' } };
        const fresh = harness([
          openaiSource([gpt4o]),
          stubSource({
            name: 'litellm',
            kind: 'aggregator',
            records: [
              { modelId: 'gpt-4o', patch: { lifecycle: { status: 'deprecated' } }, lifecycleEvidence: 'typed' },
            ],
          }),
        ]);

        await runModelDiscovery(fresh.adapters, fresh.options);

        expect(fresh.catalog.rows.some(row => row.patch.lifecycle?.status === 'deprecated')).toBe(false);
      });

      it('writes an aggregator sunset both aggregators agree on', async () => {
        const result = await secondRun(bench, [
          openaiSource([gpt6]),
          litellmSunset('litellm'),
          litellmSunset('models.dev'),
        ]);

        expect(result.lifecycle.transitions[0]).toMatchObject({ modelId: 'gpt-6', to: 'deprecated' });
        expect(bench.catalog.rows.some(row => row.patch.lifecycle?.status === 'deprecated')).toBe(true);
      });

      it('drops a docs signal whose parser row count moved more than 20%', async () => {
        const docsSource = (rows: number) =>
          stubSource({
            name: 'openai',
            kind: 'provider',
            result: {
              ok: true,
              records: [sunset({ status: 'deprecated', deprecationDate: '2026-07-30' }, 'docs')],
              authoritativeFor: [ModelBackend.OpenAI],
              parserRows: { deprecations: rows },
            },
          });
        const shifting = harness([docsSource(10)]);

        await runModelDiscovery(shifting.adapters, shifting.options);
        shifting.adapters.sources = [docsSource(4)];
        shifting.advance(60_000);
        const result = await runModelDiscovery(shifting.adapters, shifting.options);

        expect(result.metrics.DocsParserRowShift).toBe(1);
        expect(result.lifecycle.suggestions).toEqual([]);
        expect(shifting.warnings.some(message => message.includes('parser "deprecations"'))).toBe(true);
      });

      it.each([
        ['every count', undefined],
        ['only that count', { deprecations: 9 }],
      ])('catches a row shift one run late when the run it happened in left out %s', async (_label, partialRows) => {
        const pagesSource = (parserRows: Record<string, number> | undefined) =>
          stubSource({
            name: 'openai',
            result: { ok: true, records: [gpt6], authoritativeFor: [ModelBackend.OpenAI], parserRows },
          });
        const bench = harness([]);
        const shifts: number[] = [];
        for (const rows of [{ pricing: 36 }, partialRows, { pricing: 25 }, { pricing: 25 }]) {
          bench.adapters.sources = [pagesSource(rows)];
          shifts.push((await runModelDiscovery(bench.adapters, bench.options)).metrics.DocsParserRowShift);
          bench.advance(60_000);
        }
        expect(shifts).toEqual([0, 0, 1, 0]);
      });
    });
  });

  describe('pricing', () => {
    /** A row already in force for gpt-6, at the rate and provenance under test. */
    const seedPrice = async (bench: Harness, tier: { input: number; output: number }, note = 'adapter-seed') => {
      await bench.prices.append({
        modelId: 'gpt-6',
        unit: 'per_token',
        pricing: { '0': tier },
        effectiveFrom: new Date(START.getTime() - 60_000),
        note,
      });
    };

    it('appends the price row alongside the catalog row in write mode', async () => {
      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(bench.prices.rows).toHaveLength(1);
      expect(bench.prices.rows[0]).toMatchObject({
        modelId: 'gpt-6',
        unit: 'per_token',
        effectiveFrom: START,
        repricedBy: 'model-discovery',
      });
      // $2/$8 per MTok as the collection stores it: USD per single token.
      expect(bench.prices.rows[0].pricing['0']).toEqual({ input: 2e-6, output: 8e-6 });
      expect(result.metrics.PriceRowsAppended).toBe(1);
      expect(bench.runs.docs[0].changes?.repriced).toEqual(['gpt-6']);
    });

    it('appends no price row on a second run over identical source data', async () => {
      await runModelDiscovery(bench.adapters, bench.options);
      bench.advance(60_000);

      await runModelDiscovery(bench.adapters, bench.options);

      expect(bench.prices.rows).toHaveLength(1);
    });

    it('reports the plan and writes nothing in report mode', async () => {
      const reporting = harness([openaiSource()], { modelDiscoveryMode: 'report' });

      const result = await runModelDiscovery(reporting.adapters, reporting.options);

      expect(reporting.prices.rows).toEqual([]);
      expect(result.metrics.PriceRowsAppended).toBe(0);
      expect(result.prices.rows).toEqual([
        {
          modelId: 'gpt-6',
          unit: 'per_token',
          inputPerMTok: 2,
          outputPerMTok: 8,
          effectiveFrom: START,
          sources: ['openai'],
          note: `discovery:openai@${START.toISOString()}`,
        },
      ]);
    });

    it('flags a move beyond the band under its own log prefix and applies nothing', async () => {
      // $8/MTok in force against the $2 the source reports: a 4x cut, which the
      // band scores as 300%, past the 50% default.
      await seedPrice(bench, { input: 8e-6, output: 8e-6 });

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(bench.prices.rows).toHaveLength(1);
      expect(result.metrics.PriceFlagged).toBe(1);
      expect(result.prices.flags[0]).toMatchObject({ modelId: 'gpt-6', kind: 'band-exceeded' });
      expect(bench.runs.docs[0].changes?.flagged).toEqual(['gpt-6']);
      expect(bench.warnings.some(message => message.startsWith('[PRICE_BAND]'))).toBe(true);
    });

    describe('new price flags', () => {
      const SIX_HOURS = 6 * 60 * 60_000;
      const listing = (records: DiscoveredModel[] = [gpt6]) =>
        stubSource({
          name: 'openai',
          result: {
            ok: true,
            records,
            authoritativeFor: [ModelBackend.OpenAI],
            parserRows: { pricing: 40 },
          },
        });
      const failing = (name: string) => stubSource({ name, result: { ok: false, error: 'HTTP 500' } });
      const mirror = (name: string, inputPerMTok: number) =>
        stubSource({
          name,
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: {}, pricing: { inputPerMTok, outputPerMTok: 8 } }],
        });

      const runWith = async (sources: DiscoverySource[], options: Partial<RunModelDiscoveryOptions> = {}) => {
        bench.adapters.sources = sources;
        const result = await runModelDiscovery(bench.adapters, { ...bench.options, ...options });
        bench.advance(SIX_HOURS);
        return result;
      };

      const seedMini = () =>
        bench.prices.append({
          modelId: 'gpt-6-mini',
          unit: 'per_token',
          pricing: { '0': { input: 8e-6, output: 8e-6 } },
          effectiveFrom: new Date(START.getTime() - 60_000),
          note: 'adapter-seed',
        });

      beforeEach(() => seedPrice(bench, { input: 8e-6, output: 8e-6 }));

      it('counts every flag on the first run and none when the next run repeats them', async () => {
        const first = await runWith([listing()]);
        expect(first.metrics).toMatchObject({ PriceFlagged: 1, NewPriceFlags: 1 });
        expect(bench.warnings.some(message => message.startsWith('[PRICE_BAND] gpt-6 band-exceeded (new):'))).toBe(
          true
        );

        bench.warnings.length = 0;
        const second = await runWith([listing()]);
        expect(second.metrics).toMatchObject({ PriceFlagged: 1, NewPriceFlags: 0 });
        expect(bench.warnings.some(message => message.startsWith('[PRICE_BAND] gpt-6 band-exceeded:'))).toBe(true);
      });

      it('counts only the flag that was added', async () => {
        await seedMini();
        await runWith([listing()]);

        bench.warnings.length = 0;
        const second = await runWith([listing([gpt6, gpt6mini])]);

        expect(second.metrics).toMatchObject({ PriceFlagged: 2, NewPriceFlags: 1 });
        const flagLines = bench.warnings.filter(message => message.startsWith('[PRICE_BAND]'));
        expect(flagLines).toHaveLength(2);
        expect(flagLines.filter(message => message.includes('(new)'))).toEqual([
          expect.stringContaining('gpt-6-mini band-exceeded (new):'),
        ]);

        // Against the second run, not the first, which never saw gpt-6-mini.
        const third = await runWith([listing([gpt6, gpt6mini])]);
        expect(third.metrics).toMatchObject({ PriceFlagged: 2, NewPriceFlags: 0 });
      });

      it('compares with runs of the same host only', async () => {
        await runWith([listing()]);
        expect((await runWith([listing()], { host: 'selfhost' })).metrics.NewPriceFlags).toBe(1);
        expect((await runWith([listing()], { host: 'selfhost' })).metrics.NewPriceFlags).toBe(0);
      });

      it('compares past a failed run', async () => {
        await runWith([listing()]);
        expect((await runWith([failing('openai')])).outcome).toBe('failed');

        expect((await runWith([listing()])).metrics).toMatchObject({ PriceFlagged: 1, NewPriceFlags: 0 });
      });

      it('compares past a run that skipped its sources as recently fetched', async () => {
        await runWith([listing()]);
        const skipped = await runWith([listing()], { minSourceIntervalMs: 2 * SIX_HOURS });
        expect(skipped).toMatchObject({ outcome: 'ok', metrics: { PriceFlagged: 0 } });

        expect((await runWith([listing()])).metrics).toMatchObject({ PriceFlagged: 1, NewPriceFlags: 0 });
      });

      it('claims nothing new while a source is down, and leaves a real one to the next complete run', async () => {
        const unpriced = listing([{ ...gpt6, pricing: undefined }]);
        await runWith([unpriced, mirror('models.dev', 2), mirror('litellm', 4)]);

        // The standing disagreement is now one mirror alone: another kind, but not a new price.
        const partial = await runWith([unpriced, mirror('models.dev', 2), failing('litellm')]);
        expect(partial.outcome).toBe('partial');
        expect(partial.prices.flags).toEqual([expect.objectContaining({ kind: 'single-source-untrusted' })]);
        expect(partial.metrics.NewPriceFlags).toBe(0);

        const recovered = await runWith([unpriced, mirror('models.dev', 3), mirror('litellm', 5)]);
        expect(recovered.metrics.NewPriceFlags).toBe(1);
      });

      it('claims nothing new when an ok run skipped one mirror as recently fetched', async () => {
        const unpriced = listing([{ ...gpt6, pricing: undefined }]);
        const mirrors = [mirror('models.dev', 2), mirror('litellm', 4)];
        await runWith([unpriced, ...mirrors]);
        await runWith([failing('openai'), failing('models.dev'), mirror('litellm', 4)]);

        const skipped = await runWith([unpriced, ...mirrors], { minSourceIntervalMs: 1.5 * SIX_HOURS });

        expect(skipped.outcome).toBe('ok');
        expect(skipped.skippedSources).toEqual([{ name: 'litellm', reason: 'recently-fetched' }]);
        expect(skipped.prices.flags).toEqual([expect.objectContaining({ kind: 'single-source-untrusted' })]);
        expect(skipped.metrics.NewPriceFlags).toBe(0);
      });

      describe('when a provider pricing page fails', () => {
        const noPage = (records: DiscoveredModel[] = [gpt6]) =>
          stubSource({
            name: 'openai',
            result: {
              ok: true,
              records: records.map(record => ({ ...record, pricing: undefined })),
              authoritativeFor: [ModelBackend.OpenAI],
            },
          });
        const pricedMirror = (name: string, inputs: Record<string, number>) =>
          stubSource({
            name,
            kind: 'aggregator',
            records: Object.entries(inputs).map(([modelId, inputPerMTok]) => ({
              modelId,
              patch: {},
              pricing: { inputPerMTok, outputPerMTok: 8 },
            })),
          });
        const newCounts = async (runs: DiscoverySource[][]) => {
          const counts: number[] = [];
          for (const sources of runs) {
            const result = await runWith(sources);
            expect(result.outcome).toBe('ok');
            counts.push(result.metrics.NewPriceFlags);
          }
          return counts;
        };
        // Without the page, (a) raises no flag at all and (b) raises the same model under another kind.
        const bothDisagree = [mirror('models.dev', 8), mirror('litellm', 8)];
        const oneDisagrees = [mirror('models.dev', 2), mirror('litellm', 4)];

        it.each([
          ['both mirrors disagree with the provider', bothDisagree],
          ['one mirror disagrees with the provider', oneDisagrees],
        ])('keeps standing flags known: %s', async (_label, mirrors) => {
          const up = [listing(), ...mirrors];
          const down = [noPage(), ...mirrors];
          expect(await newCounts([up, down, up, up])).toEqual([1, 0, 0, 0]);
        });

        it.each([
          ['both mirrors disagree with the provider', bothDisagree],
          ['one mirror disagrees with the provider', oneDisagrees],
        ])('stays quiet while the page stays down: %s', async (_label, mirrors) => {
          const down = [noPage(), ...mirrors];
          expect(await newCounts([[listing(), ...mirrors], down, down, down])).toEqual([1, 0, 0, 0]);
        });

        it('counts a newly flagged model once, during the outage', async () => {
          await seedMini();
          const both = [gpt6, gpt6mini];
          const before = [pricedMirror('models.dev', { 'gpt-6': 2 }), pricedMirror('litellm', { 'gpt-6': 4 })];
          const after = [
            pricedMirror('models.dev', { 'gpt-6': 2, 'gpt-6-mini': 2 }),
            pricedMirror('litellm', { 'gpt-6': 4, 'gpt-6-mini': 4 }),
          ];
          expect(
            await newCounts([
              [listing([gpt6]), ...before],
              [noPage(both), ...before],
              [noPage(both), ...after],
              [noPage(both), ...after],
              [listing(both), ...after],
              [listing(both), ...after],
            ])
            // The provider proposes 1 where the outage's mirrors proposed 2: a different price, so new.
          ).toEqual([1, 0, 1, 0, 1, 0]);
        });

        describe('on a model that no full run had flagged', () => {
          const at = (inputPerMTok: number) => ({ ...gpt6, pricing: { inputPerMTok, outputPerMTok: 8 } });
          const quiet = [listing([at(8)]), mirror('models.dev', 8), mirror('litellm', 8)];
          const down = (devPrice: number, litellmPrice: number) => [
            noPage(),
            mirror('models.dev', devPrice),
            mirror('litellm', litellmPrice),
          ];
          const up = (price: number) => [listing([at(price)]), mirror('models.dev', price), mirror('litellm', 8)];

          it('does not count the same price again after the outage', async () => {
            expect(await newCounts([quiet, down(2, 4), up(2), up(2)])).toEqual([0, 1, 0, 0]);
          });

          it('counts a price that moved after the outage first flagged it, during the outage', async () => {
            expect(await newCounts([quiet, down(2, 4), down(5, 4), up(5), up(5)])).toEqual([0, 1, 1, 0, 0]);
          });

          it('counts a real move to the price that an earlier outage proposed', async () => {
            const runs = [quiet, down(2, 4), quiet, down(2, 4), up(2), up(2)];
            expect(await newCounts(runs)).toEqual([0, 1, 0, 0, 1, 0]);
          });

          it('counts a price that moved between two outages', async () => {
            expect(await newCounts([quiet, down(2, 4), quiet, down(5, 4), up(5)])).toEqual([0, 1, 0, 1, 0]);
          });

          it('counts a provider move after an outage flagged only the price in force', async () => {
            expect(await newCounts([quiet, down(8, 4), up(2), up(2)])).toEqual([0, 1, 1, 0]);
          });
        });

        it('counts a price that changed during the outage once the page is back', async () => {
          const repriced = { ...gpt6, pricing: { inputPerMTok: 3, outputPerMTok: 8 } };
          const moved = [mirror('models.dev', 3), mirror('litellm', 5)];
          expect(
            await newCounts([
              [listing(), ...oneDisagrees],
              [noPage(), ...moved],
              [listing([repriced]), ...moved],
              [listing([repriced]), ...moved],
            ])
          ).toEqual([1, 0, 1, 0]);
        });

        describe('and stays unreadable', () => {
          const mirrorsAt = (price: number) => [mirror('models.dev', price), mirror('litellm', price)];
          const down = (price: number) => [noPage(), ...mirrorsAt(price)];
          const up = (inputPerMTok: number) => [
            listing([{ ...gpt6, pricing: { inputPerMTok, outputPerMTok: 8 } }]),
            ...mirrorsAt(inputPerMTok),
          ];

          it('counts each price change once', async () => {
            expect(await newCounts([down(2), down(2), down(5), down(5), down(2), down(2)])).toEqual([1, 0, 1, 0, 1, 0]);
          });

          it('counts a return to the price of the last full run', async () => {
            expect(await newCounts([up(2), down(3), down(5), down(2)])).toEqual([1, 0, 1, 1]);
          });

          describe('on a model of another provider, whose page is fine', () => {
            const modelId = 'claude-next';
            const at = (inputPerMTok: number) => [
              noPage(),
              stubSource({
                name: 'anthropic',
                result: {
                  ok: true,
                  records: [{ ...gpt6, modelId, pricing: { inputPerMTok, outputPerMTok: 8 } }],
                  authoritativeFor: [ModelBackend.Anthropic],
                  parserRows: { pricing: 40 },
                },
              }),
            ];
            const back = (price: number) => [listing([]), at(price)[1]];

            beforeEach(async () => {
              await bench.prices.append({
                modelId,
                unit: 'per_token',
                pricing: { '0': { input: 8e-6, output: 8e-6 } },
                effectiveFrom: new Date(START.getTime() - 60_000),
                note: 'adapter-seed',
              });
            });

            it('counts a price change', async () => {
              expect(await newCounts([at(2), at(2), at(5), at(5)])).toEqual([1, 0, 1, 0]);
              // Then the page is back: the same price is known, and a move back to an earlier one is new.
              expect(await newCounts([back(5), at(2), back(5), back(5)])).toEqual([0, 1, 1, 0]);
            });

            it('compares with the last full run, not with an outage before it', async () => {
              expect(await newCounts([at(2), back(3), at(2)])).toEqual([1, 1, 1]);
            });
          });

          it('does not count a change again when the page is back', async () => {
            expect(await newCounts([up(2), down(2), down(3), up(3), up(3)])).toEqual([1, 0, 1, 0, 0]);
          });

          it('takes a price from other sources for the same flag, not for a change', async () => {
            // Prices were read, but the source reports them incomplete: another model's page went unread.
            const modelPageUnread = [
              stubSource({
                name: 'openai',
                result: {
                  ok: true,
                  records: [{ ...gpt6, pricing: { inputPerMTok: 2, outputPerMTok: 8 } }],
                  authoritativeFor: [ModelBackend.OpenAI],
                },
              }),
              ...mirrorsAt(3),
            ];
            const runs = [down(3), modelPageUnread, down(3), modelPageUnread, down(4), modelPageUnread];
            expect(await newCounts(runs)).toEqual([1, 0, 0, 0, 1, 0]);
          });

          it('keeps a provider price known when only the mirrors moved during the outage', async () => {
            const up = (mirrorPrice: number) => [
              listing([{ ...gpt6, pricing: { inputPerMTok: 2, outputPerMTok: 8 } }]),
              ...mirrorsAt(mirrorPrice),
            ];
            expect(await newCounts([up(3), down(3), down(5), up(5)])).toEqual([1, 0, 1, 0]);
          });

          it('does not count a flag that clears and returns, unless its price changed', async () => {
            expect(await newCounts([down(2), down(8), down(2), down(8), down(5)])).toEqual([1, 0, 0, 0, 1]);
          });
        });

        it('counts a flag that only an outage raises at the first outage, not at each one', async () => {
          // The provider agrees with the price in force and one mirror, so a full run flags nothing.
          const settled = { ...gpt6, pricing: { inputPerMTok: 8, outputPerMTok: 8 } };
          const mirrors = [mirror('models.dev', 8), mirror('litellm', 4)];
          const up = [listing([settled]), ...mirrors];
          const down = [noPage([settled]), ...mirrors];
          expect(await newCounts([up, down, up, down, up])).toEqual([0, 1, 0, 0, 0]);
          // The provider then moves: a real flag, not the one the outages raised.
          expect(await newCounts([down, [listing(), ...mirrors]])).toEqual([0, 1]);
        });

        it.each(['anthropic', 'openai'] as const)('recognizes the failure from the real %s source', async name => {
          const { modelId, listUrl, list, pricingUrl, pricing } = PRICING_PAGES[name];
          const source = { anthropic: createAnthropicSource, openai: createOpenAiSource }[name]();
          let pageUp = true;
          const restore = stubFetch(url => {
            if (url.startsWith(listUrl)) return { body: list };
            if (url === pricingUrl && pageUp) return { raw: pricing };
            return { status: 503, raw: 'unavailable' };
          });
          await bench.prices.append({
            modelId,
            unit: 'per_token',
            pricing: { '0': { input: 1e-3, output: 1e-3 } },
            effectiveFrom: new Date(START.getTime() - 60_000),
            note: 'adapter-seed',
          });
          const inForce = [
            {
              modelId,
              // The openai listing names nothing, and an unnamed model never enters the catalog.
              patch: { name: modelId, contextWindow: 400_000 },
              pricing: { inputPerMTok: 1000, outputPerMTok: 1000 },
            },
          ];
          const sources = [
            source,
            stubSource({ name: 'models.dev', kind: 'aggregator', records: inForce }),
            stubSource({ name: 'litellm', kind: 'aggregator', records: inForce }),
          ];
          try {
            const counts: number[][] = [];
            for (const up of [true, false, true, true]) {
              pageUp = up;
              const { outcome, metrics } = await runWith(sources);
              expect(outcome).toBe('ok');
              counts.push([metrics.PriceFlagged, metrics.NewPriceFlags]);
            }
            expect(counts).toEqual([
              [1, 1],
              [0, 0],
              [1, 0],
              [1, 0],
            ]);
          } finally {
            restore();
          }
        });

        describe('when only an OpenAI model page is unread', () => {
          const RATES = {
            'gpt-5.6-sol': { inputPerMTok: 5, outputPerMTok: 30 },
            'gpt-5.6-terra': { inputPerMTok: 2, outputPerMTok: 12 },
            'gpt-5.6-luna': { inputPerMTok: 0.2, outputPerMTok: 1.2 },
          };
          type ModelId = keyof typeof RATES;
          const IN_FORCE = { inputPerMTok: 1000, outputPerMTok: 1000 };
          const modelPage = readFileSync(
            new URL('./sources/__fixtures__/openai/model-gpt-5.6-sol.md', import.meta.url),
            'utf8'
          );

          it.each<[string, ModelId[], 'http-503' | 'budget-spent', boolean]>([
            ['both mirrors disagree, page gives 503', ['gpt-5.6-sol'], 'http-503', false],
            ['one mirror disagrees, page gives 503', ['gpt-5.6-sol'], 'http-503', true],
            ['three models, docs budget spent', Object.keys(RATES) as ModelId[], 'budget-spent', false],
          ])('keeps standing flags known: %s', async (_label, modelIds, failure, mirrorAgrees) => {
            let pagesUp = true;
            let docsTimeSpent = 0;
            // The source budgets its page reads by Date.now(), the runner by the bench clock.
            const clock = vi
              .spyOn(Date, 'now')
              .mockImplementation(() => bench.options.now!().getTime() + docsTimeSpent);
            const restore = stubFetch(url => {
              if (url === OPENAI_MODELS_URL) return { body: { data: modelIds.map(id => ({ id, object: 'model' })) } };
              if (url === OPENAI_PRICING_URL) {
                if (!pagesUp && failure === 'budget-spent') docsTimeSpent = OPENAI_DOCS_BUDGET_MS;
                return { raw: PRICING_PAGES.openai.pricing };
              }
              const modelId = modelIds.find(id => url === openAiModelDocUrl(id));
              if (!modelId || !pagesUp) return { status: 503, raw: 'unavailable' };
              return { raw: modelPage.replaceAll('gpt-5.6-sol', modelId) };
            });
            for (const modelId of modelIds) {
              await bench.prices.append({
                modelId,
                unit: 'per_token',
                pricing: { '0': { input: 1e-3, output: 1e-3 } },
                effectiveFrom: new Date(START.getTime() - 60_000),
                note: 'adapter-seed',
              });
            }
            const mirrorOf = (name: string, agrees: boolean) =>
              stubSource({
                name,
                kind: 'aggregator',
                records: modelIds.map(modelId => ({
                  modelId,
                  patch: { name: modelId, contextWindow: 1_050_000 },
                  pricing: agrees ? RATES[modelId] : IN_FORCE,
                })),
              });
            const sources = [createOpenAiSource(), mirrorOf('models.dev', mirrorAgrees), mirrorOf('litellm', false)];
            try {
              const counts: number[] = [];
              for (const up of [true, false, true, true]) {
                pagesUp = up;
                const { outcome, metrics } = await runWith(sources);
                docsTimeSpent = 0;
                expect(outcome).toBe('ok');
                counts.push(metrics.NewPriceFlags);
              }
              expect(counts).toEqual([modelIds.length, 0, 0, 0]);
            } finally {
              clock.mockRestore();
              restore();
            }
          });
        });
      });
    });

    it('honors a widened band from the admin setting', async () => {
      // The same 4x cut, applied unattended only by a band that admits 4x.
      const wide = harness([openaiSource()], { modelDiscoveryPriceBandPct: 400 });
      await seedPrice(wide, { input: 8e-6, output: 8e-6 });

      const result = await runModelDiscovery(wide.adapters, wide.options);

      expect(result.metrics.PriceFlagged).toBe(0);
      expect(wide.prices.rows).toHaveLength(2);
    });

    it('degrades the run when an append throws instead of reporting the plan as done', async () => {
      // The log-and-continue contract: one row throwing must not abandon the
      // rest, but the run may not then claim 'ok' with a full metric set either.
      const append = bench.prices.append.bind(bench.prices);
      let first = true;
      bench.prices.append = async row => {
        if (!first) return append(row);
        first = false;
        throw new Error('write concern timed out');
      };

      const result = await runModelDiscovery(bench.adapters, bench.options);

      // The convergence pass re-plans the row and it lands, so the catalog does
      // recover - but the run still has to say a write was lost, or a run whose
      // every append threw would be indistinguishable from a clean one.
      expect(result.outcome).toBe('partial');
      expect(bench.errors.some(message => message.includes('lost 1 write'))).toBe(true);
      const changes = bench.runs.docs[0].changes;
      expect(changes?.appendedPriceRows).toBeLessThan(changes?.plannedPriceRows ?? 0);
    });

    it('treats the unique-index collision as a skip, not a failed run', async () => {
      // Same (modelId, unit, effectiveFrom) as the row this run would write,
      // which is what a second driver racing on the same run window produces.
      await bench.prices.append({
        modelId: 'gpt-6',
        unit: 'per_token',
        pricing: { '0': { input: 3e-6, output: 9e-6 } },
        effectiveFrom: START,
        note: 'discovery:openai@2026-07-26T09:00:00.000Z',
      });

      const result = await runModelDiscovery(bench.adapters, bench.options);

      // The collision is a skip: it neither throws nor fails the run. It costs
      // pass 1 its price row, and the convergence pass re-plans the row against
      // what is now in force and stamps it a millisecond later, which the
      // unique index accepts - the same row the next run would have written.
      expect(result.outcome).toBe('ok');
      expect(result.metrics.PriceRowsAppended).toBe(1);
      expect(bench.prices.rows).toHaveLength(2);
      expect(bench.prices.rows[1].effectiveFrom).toEqual(new Date(START.getTime() + 1));
      expect(bench.prices.rows[1].pricing['0']).toEqual({ input: 2e-6, output: 8e-6 });
    });

    it('promotes a model whose only trusted price is the row already in force', async () => {
      // No source quotes this model, so hasTrustedPrice can only come from the
      // ModelPrice collection - the wiring that keeps a priced model from
      // being re-blocked as unpriced on a run where nobody quoted it.
      const unquoted = harness([openaiSource([{ ...gpt6, pricing: undefined }])]);
      await seedPrice(unquoted, { input: 2e-6, output: 8e-6 });

      const result = await runModelDiscovery(unquoted.adapters, unquoted.options);

      expect(result.diff[0]).toMatchObject({ modelId: 'gpt-6', promoted: true, blockedBy: [] });
      expect(result.metrics.ModelsPromoted).toBe(1);
    });

    it('promotes a model priced only by an adapter literal when no price row or source quotes it', async () => {
      // Moonshot publishes no pricing, so kimi-k3 has no source price and, on an
      // environment where the seed was never applied, no row in force either. Its
      // only price is the literal in kimiBackend, so this fails if that is removed.
      const kimiK3: DiscoveredModel = {
        modelId: 'kimi-k3',
        patch: {
          id: 'kimi-k3',
          vendor: 'moonshot',
          backend: ModelBackend.Kimi,
          type: 'text',
          name: 'Kimi K3',
          contextWindow: 256_000,
        },
      };
      const kimi = harness([
        stubSource({ name: 'kimi', kind: 'provider', records: [kimiK3], authoritativeFor: [ModelBackend.Kimi] }),
      ]);
      expect(kimi.prices.rows).toHaveLength(0);

      const result = await runModelDiscovery(kimi.adapters, kimi.options);

      expect(result.diff[0]).toMatchObject({ modelId: 'kimi-k3', promoted: true, blockedBy: [] });
    });

    it('records the adapter literal as the first price row and appends nothing on the next run', async () => {
      const kimiK3: DiscoveredModel = {
        modelId: 'kimi-k3',
        patch: {
          id: 'kimi-k3',
          vendor: 'moonshot',
          backend: ModelBackend.Kimi,
          type: 'text',
          name: 'Kimi K3',
          contextWindow: 256_000,
        },
      };
      const kimi = harness([
        stubSource({ name: 'kimi', kind: 'provider', records: [kimiK3], authoritativeFor: [ModelBackend.Kimi] }),
      ]);

      await runModelDiscovery(kimi.adapters, kimi.options);

      // A first row from the build's own literal is recorded, but is not a reprice.
      expect(kimi.runs.docs[0].changes?.repriced).toEqual([]);
      expect(kimi.prices.rows).toHaveLength(1);
      expect(kimi.prices.rows[0]).toMatchObject({ modelId: 'kimi-k3', unit: 'per_token' });
      expect(kimi.prices.rows[0].note).toMatch(/^discovery:adapter-literal@/);
      const [tier] = Object.values(kimi.prices.rows[0].pricing);
      expect(tier.input).toBeCloseTo(3 / 1_000_000, 12);
      expect(tier.output).toBeCloseTo(15 / 1_000_000, 12);

      await runModelDiscovery(kimi.adapters, kimi.options);

      expect(kimi.prices.rows).toHaveLength(1);
    });

    it('plans the literal row without writing it in report mode, and still promotes on the literal alone', async () => {
      const kimiK3: DiscoveredModel = {
        modelId: 'kimi-k3',
        patch: {
          id: 'kimi-k3',
          vendor: 'moonshot',
          backend: ModelBackend.Kimi,
          type: 'text',
          name: 'Kimi K3',
          contextWindow: 256_000,
        },
      };
      const reporting = harness(
        [stubSource({ name: 'kimi', kind: 'provider', records: [kimiK3], authoritativeFor: [ModelBackend.Kimi] })],
        { modelDiscoveryMode: 'report' }
      );

      const result = await runModelDiscovery(reporting.adapters, reporting.options);

      // Report mode plans a single pass, so the literal row cannot be what satisfies promotion here:
      // only the knownPricedModelIds union can.
      expect(result.diff[0]).toMatchObject({ modelId: 'kimi-k3', promoted: true, blockedBy: [] });
      expect(reporting.prices.rows).toEqual([]);
      expect(reporting.runs.docs[0].changes?.plannedPriceRows).toBe(1);
      expect(reporting.runs.docs[0].changes?.appendedPriceRows).toBe(0);
    });

    it('does not spend a convergence pass on literal rows alone', async () => {
      const kimiK3: DiscoveredModel = {
        modelId: 'kimi-k3',
        patch: {
          id: 'kimi-k3',
          vendor: 'moonshot',
          backend: ModelBackend.Kimi,
          type: 'text',
          name: 'Kimi K3',
          contextWindow: 256_000,
        },
      };
      const kimi = harness([
        stubSource({ name: 'kimi', kind: 'provider', records: [kimiK3], authoritativeFor: [ModelBackend.Kimi] }),
      ]);
      await runModelDiscovery(kimi.adapters, kimi.options);
      kimi.prices.rows.splice(0);
      kimi.advance(2 * 60 * 60 * 1000);

      const second = await runModelDiscovery(kimi.adapters, kimi.options);

      expect(kimi.prices.rows).toHaveLength(1);
      expect(second.passes).toBe(1);
    });

    it('does not let a literal row that lost a unique-index race hide a price row that landed', async () => {
      const kimiK3: DiscoveredModel = {
        modelId: 'kimi-k3',
        patch: {
          id: 'kimi-k3',
          vendor: 'moonshot',
          backend: ModelBackend.Kimi,
          type: 'text',
          name: 'Kimi K3',
          contextWindow: 256_000,
        },
      };
      const mixed = harness([
        openaiSource([gpt6]),
        stubSource({ name: 'kimi', kind: 'provider', records: [kimiK3], authoritativeFor: [ModelBackend.Kimi] }),
      ]);
      await runModelDiscovery(mixed.adapters, mixed.options);
      mixed.prices.rows.splice(0);
      mixed.advance(2 * 60 * 60 * 1000);
      const append = mixed.prices.append.bind(mixed.prices);
      vi.spyOn(mixed.prices, 'append').mockImplementation(async row => {
        if (row.note?.startsWith('discovery:adapter-literal')) {
          throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
        }
        return append(row);
      });

      const second = await runModelDiscovery(mixed.adapters, mixed.options);

      // Planned: one source-priced row and one literal row; only the source-priced one landed. Netting
      // the planned literal against the appended total would read that as zero and stop converging.
      expect(mixed.prices.rows.map(row => row.modelId)).toEqual(['gpt-6']);
      expect(second.passes).toBeGreaterThanOrEqual(2);
    });

    it('promotes an image model on its build literal, which no source quotes', async () => {
      const image: DiscoveredModel = {
        modelId: 'gpt-image-2',
        patch: { ...gpt6.patch, id: 'gpt-image-2', name: 'GPT Image 2', type: 'image' },
      };
      const imaging = harness([openaiSource([image])], { modelDiscoveryAutoEnable: 'priced' });

      const result = await runModelDiscovery(imaging.adapters, imaging.options);

      expect(result.diff[0].blockedBy ?? []).not.toContain('no-trusted-price');
      expect(imaging.catalog.rows[0].patch).toMatchObject({ lifecycle: { status: 'active' }, autoDisabled: false });
    });

    it('words a text-typed id whose only literal is non-text as awaiting a price', async () => {
      const mistyped: DiscoveredModel = {
        modelId: 'gpt-image-1',
        patch: { ...gpt6.patch, id: 'gpt-image-1', name: 'GPT Image 1' },
      };
      const imaging = harness([openaiSource([mistyped])]);

      const result = await runModelDiscovery(imaging.adapters, imaging.options);

      expect(result.diff[0].blockedBy).toContain('no-trusted-price');
      expect(imaging.catalog.rows[0].patch).toMatchObject({ autoDisabledReason: 'discovered, awaiting price' });
    });

    it('still blocks a model with neither a literal, a row, nor a trusted source price', async () => {
      const unpriced: DiscoveredModel = {
        modelId: 'gpt-unpriced-9',
        patch: { ...gpt6.patch, id: 'gpt-unpriced-9', name: 'GPT unpriced' },
      };
      const blocked = harness([openaiSource([unpriced])]);

      const result = await runModelDiscovery(blocked.adapters, blocked.options);

      expect(result.diff[0]).toMatchObject({ modelId: 'gpt-unpriced-9', promoted: false });
      expect(result.diff[0].blockedBy).toContain('no-trusted-price');
      expect(blocked.prices.rows).toEqual([]);
    });

    it('never supersedes an operator price row', async () => {
      await seedPrice(bench, { input: 2.5e-6, output: 12e-6 }, 'manual reprice');

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(bench.prices.rows).toHaveLength(1);
      expect(bench.prices.rows[0].note).toBe('manual reprice');
      expect(result.prices.flags[0]).toMatchObject({ kind: 'operator-owned-divergence' });
    });
  });

  describe('convergence', () => {
    /** Only the provider lists it, so an aggregator can join it only once it is written. */
    const gpt7: DiscoveredModel = {
      modelId: 'gpt-7',
      patch: {
        id: 'gpt-7',
        vendor: 'openai',
        backend: ModelBackend.OpenAI,
        type: 'text',
        name: 'GPT-7',
        contextWindow: 500_000,
      },
    };

    /**
     * A provider plus two aggregators that read their join targets on every
     * fetch, through the same memoized view the drivers hand the real ones.
     */
    const convergent = (
      records: DiscoveredModel[],
      enrich: (modelId: string) => DiscoveredModel,
      settings: Partial<Record<SettingKey, unknown>> = {}
    ) => {
      const bench = harness([], settings);
      const view = fakeCatalogView(bench.catalog);
      let fetches = 0;
      const aggregator = (name: string) =>
        stubSource({
          name,
          kind: 'aggregator',
          onFetch: () => {
            fetches += 1;
          },
          records: async () => (await view.targets()).map(enrich),
        });
      bench.adapters.sources = [openaiSource(records), aggregator('models.dev'), aggregator('litellm')];
      bench.adapters.refreshCatalogView = view.refresh;
      return { bench, view, aggregatorFetches: () => fetches };
    };

    /**
     * Both aggregators quote the same price, which is what makes it trusted. The
     * capability they enrich is supportsVision rather than supportsTools: an
     * OpenAI model discovery introduced keeps its tools withheld on purpose.
     */
    const enriched = (modelId: string): DiscoveredModel => ({
      modelId,
      patch: { supportsVision: true },
      pricing: { inputPerMTok: 3, outputPerMTok: 9 },
    });

    it('adds, enriches and prices a new model inside one run', async () => {
      const { bench, view } = convergent([gpt7], enriched);

      const result = await runModelDiscovery(bench.adapters, bench.options);

      // Pass 1 can only write the identity the provider reported: the capability
      // flag, the price and the promotion all wait on the join it enables.
      expect(result.passes).toBeGreaterThanOrEqual(2);
      expect(view.reads()).toBe(result.passes);
      expect(bench.catalog.rows).toHaveLength(2);
      expect(bench.catalog.rows[1].patch).toMatchObject({ supportsVision: true, lifecycle: { status: 'active' } });
      expect(bench.prices.rows).toHaveLength(1);
      expect(bench.prices.rows[0].pricing['0']).toEqual({ input: 3e-6, output: 9e-6 });
      expect(result.metrics).toMatchObject({ ModelsDiscovered: 1, ModelsPromoted: 1, PriceRowsAppended: 1 });

      // A run over the settled catalog has nothing left to converge on. The
      // refresh stands in for the next run's fresh adapters object.
      view.refresh();
      bench.advance(60_000);
      const second = await runModelDiscovery(bench.adapters, bench.options);

      expect(second.passes).toBe(1);
      expect(second.diff).toEqual([]);
      expect(bench.catalog.rows).toHaveLength(2);
      expect(bench.prices.rows).toHaveLength(1);
    });

    it('persists a source gap reported on every pass once', async () => {
      const gap = { source: 'openai', modelId: 'gpt-7', reason: 'unusable lifecycle' };
      const { bench } = convergent([gpt7], enriched);
      bench.adapters.sources[0] = stubSource({
        name: 'openai',
        kind: 'provider',
        result: { ok: true, records: [gpt7], authoritativeFor: [ModelBackend.OpenAI], dropped: [gap] },
      });

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(result.passes).toBeGreaterThanOrEqual(2);
      expect(bench.runs.docs.at(-1)?.droppedRecords.filter(record => record.reason === gap.reason)).toHaveLength(1);
    });

    it('adds a model the openai source can only half describe, then completes it', async () => {
      // What the openai source emits when the docs page states a name but no
      // window: pass 1 leaves the window unclaimed for the join to fill in.
      const { bench } = convergent(
        [
          {
            modelId: 'gpt-6-astra',
            patch: {
              id: 'gpt-6-astra',
              vendor: 'openai',
              backend: ModelBackend.OpenAI,
              type: 'text',
              name: 'GPT-6 Astra',
            },
          },
        ],
        modelId => ({
          modelId,
          patch: { contextWindow: 1_050_000 },
          pricing: { inputPerMTok: 3, outputPerMTok: 9 },
        })
      );

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(result.passes).toBeGreaterThanOrEqual(2);
      const introduced = bench.catalog.rows[0];
      expect(introduced.patch).toMatchObject({ name: 'GPT-6 Astra', contextWindow: 0, supportsTools: false });
      expect(introduced.ownedGroups).not.toContain('limits');
      // The join claims the window pass 1 left alone, and the tools pin survives
      // the pass that promoted the model.
      const enriched = bench.catalog.rows[bench.catalog.rows.length - 1];
      expect(enriched.ownedGroups).toContain('limits');
      expect(enriched.patch).toMatchObject({
        contextWindow: 1_050_000,
        supportsTools: false,
        lifecycle: { status: 'active' },
      });
    });

    it('applies a sunset the re-join reported rather than promoting the model first', async () => {
      const { bench } = convergent([gpt7], modelId => ({
        modelId,
        patch: { lifecycle: { status: 'deprecated', deprecationDate: '2026-01-15' } },
        pricing: { inputPerMTok: 3, outputPerMTok: 9 },
        lifecycleEvidence: 'typed',
      }));

      const result = await runModelDiscovery(bench.adapters, bench.options);

      // The trusted price lands in the same pass as the sunset. Promoting on it
      // would overwrite the declared status and cost the transition a whole run.
      expect(result.lifecycle.transitions).toEqual([
        {
          modelId: 'gpt-7',
          from: 'discovered',
          to: 'deprecated',
          signal: 'typed',
          deprecationDate: '2026-01-15',
          retirementDate: undefined,
          replacedBy: undefined,
          autoApplied: false,
        },
      ]);
      // Never promoted, so never in a picker: reported, but not counted toward the alarm.
      expect(result.metrics.ModelsDeprecated).toBe(0);
      expect(result.diff.some(entry => entry.promoted)).toBe(false);
      expect(bench.catalog.rows[bench.catalog.rows.length - 1].patch).toMatchObject({
        lifecycle: { status: 'deprecated', deprecationDate: '2026-01-15' },
      });
    });

    it('stops at the pass cap when a source disagrees with itself on every fetch', async () => {
      const bench = harness([]);
      const view = fakeCatalogView(bench.catalog);
      // Two aggregators drifting in lockstep: they always agree with each other,
      // so the price is trusted, and never with the row the last pass wrote.
      const drifting = (name: string) => {
        let quote = 2;
        return stubSource({
          name,
          kind: 'aggregator',
          records: async () => {
            quote += 0.02;
            const targets = await view.targets();
            return targets.map(modelId => ({
              modelId,
              patch: {},
              pricing: { inputPerMTok: quote, outputPerMTok: 8 },
            }));
          },
        });
      };
      bench.adapters.sources = [
        openaiSource([{ ...gpt6, pricing: undefined }]),
        drifting('models.dev'),
        drifting('litellm'),
      ];
      bench.adapters.refreshCatalogView = view.refresh;

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(result.passes).toBe(MAX_DISCOVERY_PASSES);
      expect(result.outcome).toBe('ok');
      expect(bench.warnings.some(message => message.includes('convergence capped'))).toBe(true);
      // Every pass after the first repriced the model the next one disagreed with.
      expect(bench.prices.rows).toHaveLength(MAX_DISCOVERY_PASSES - 1);
    });

    it('bands every pass against the price in force when the run started', async () => {
      // Two aggregators drifting 40% per fetch, in lockstep so their price is
      // trusted. 40% clears the 50% band once; the second pass is another 40% on
      // top, which is 96% against where the run began.
      const quoting = (name: string) => {
        let quote = 1;
        return stubSource({
          name,
          kind: 'aggregator',
          records: () => {
            quote *= 1.4;
            return [{ modelId: 'gpt-6', patch: {}, pricing: { inputPerMTok: quote, outputPerMTok: quote } }];
          },
        });
      };
      const drifting = harness([
        openaiSource([{ ...gpt6, pricing: undefined }]),
        quoting('models.dev'),
        quoting('litellm'),
      ]);
      await drifting.prices.append({
        modelId: 'gpt-6',
        unit: 'per_token',
        pricing: { '0': { input: 1e-6, output: 1e-6 } },
        effectiveFrom: new Date(START.getTime() - 60_000),
        note: 'adapter-seed',
      });

      const result = await runModelDiscovery(drifting.adapters, drifting.options);

      // Re-measuring each pass against the row the pass before it wrote would
      // apply the whole 1.96x unattended, one band at a time.
      expect(result.passes).toBe(2);
      expect(drifting.prices.rows).toHaveLength(2);
      expect(drifting.prices.rows[1].pricing['0'].input).toBe(1.4 / 1_000_000);
      expect(result.prices.flags).toHaveLength(1);
      expect(result.prices.flags[0]).toMatchObject({ modelId: 'gpt-6', kind: 'band-exceeded' });
    });

    it('keeps a source that succeeded in pass 1 when its refetch fails', async () => {
      let fetches = 0;
      const flakyAggregator: DiscoverySource = {
        name: 'models.dev',
        kind: 'aggregator',
        isConfigured: () => true,
        fetch: async () => {
          fetches += 1;
          return fetches === 1
            ? { ok: true, records: [{ modelId: 'gpt-7', patch: { supportsTools: true } }] }
            : { ok: false, error: 'HTTP 502' };
        },
      };
      const flaky = harness([openaiSource([gpt7]), flakyAggregator]);

      const result = await runModelDiscovery(flaky.adapters, flaky.options);

      // Pass 1's records were committed; reporting the source as failed for the
      // run would alarm on data the run actually used.
      expect(fetches).toBeGreaterThan(1);
      expect(result.sources.find(report => report.name === 'models.dev')).toMatchObject({ ok: true });
      expect(result.metrics.SourceFailures).toEqual({ openai: 0, 'models.dev': 0 });
      expect(result.outcome).toBe('ok');
      expect(flaky.warnings.some(message => message.includes('refetch failed'))).toBe(true);
    });

    it('makes one pass and fetches each source once in report mode', async () => {
      const { bench, aggregatorFetches } = convergent([gpt7], enriched, { modelDiscoveryMode: 'report' });

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(result.passes).toBe(1);
      // Two aggregators, one fetch each: an extra pass would re-download both
      // feeds for a diff report mode is never going to apply.
      expect(aggregatorFetches()).toBe(2);
      expect(bench.catalog.rows).toEqual([]);
      expect(bench.prices.rows).toEqual([]);
      expect(result.diff).toHaveLength(1);
    });

    it('never re-fetches an aggregator the interval guard skipped', async () => {
      const bench = harness([]);
      let fetches = 0;
      // A successful models.dev fetch a minute ago, on any host: the guard reads
      // the run history rather than this process.
      await bench.runs.create({
        startedAt: new Date(START.getTime() - 60_000),
        trigger: 'cron',
        host: 'hosted',
        status: 'ok',
        sources: [{ name: 'models.dev', ok: true, durationMs: 12 }],
      } as Parameters<FakeRunRepository['create']>[0]);
      bench.adapters.sources = [
        openaiSource([gpt7]),
        stubSource({
          name: 'models.dev',
          kind: 'aggregator',
          onFetch: () => {
            fetches += 1;
          },
        }),
      ];

      const result = await runModelDiscovery(bench.adapters, { ...bench.options, minSourceIntervalMs: 30 * 60_000 });

      expect(result.skippedSources).toEqual([{ name: 'models.dev', reason: 'recently-fetched' }]);
      // Pass 1 appended, so a second pass ran - and re-fetched nothing.
      expect(result.passes).toBe(2);
      expect(fetches).toBe(0);
    });

    it('runs no further pass once the global deadline has fired', async () => {
      const hung = harness([openaiSource([gpt7]), stubSource({ name: 'models.dev', kind: 'aggregator', hang: true })]);

      const result = await runModelDiscovery(hung.adapters, { ...hung.options, budgetMs: 1_000 });

      // The catalog row pass 1 wrote is exactly what would have made pass 2 due.
      expect(hung.catalog.rows).toHaveLength(1);
      expect(result.passes).toBe(1);
      expect(result.outcome).toBe('partial');
    });
  });

  describe('the persisted run report', () => {
    const gpt6mini: DiscoveredModel = {
      ...gpt6,
      modelId: 'gpt-6-mini',
      patch: { ...gpt6.patch, id: 'gpt-6-mini', name: 'GPT-6 mini' },
    };

    /** An operator row for the model, which is what makes the run report a conflict. */
    const pinByOperator = (harnessed: Harness, modelId: string) =>
      harnessed.catalog.append({
        modelId,
        source: 'operator',
        patch: { rank: 5 },
        ownedGroups: ['presentation'],
        note: 'pinned by an operator',
        effectiveFrom: new Date(START.getTime() - 60_000),
      });

    it('carries the sentence behind each price flag, and the operator overlaps apart from them', async () => {
      const reported = harness([openaiSource([gpt6, gpt6mini])]);
      await pinByOperator(reported, 'gpt-6-mini');
      // $8/MTok in force against the $2 the source reports: past the 50% band.
      await reported.prices.append({
        modelId: 'gpt-6',
        unit: 'per_token',
        pricing: { '0': { input: 8e-6, output: 8e-6 } },
        effectiveFrom: new Date(START.getTime() - 60_000),
        note: 'adapter-seed',
      });

      const result = await runModelDiscovery(reported.adapters, reported.options);
      const persisted = reported.runs.docs[0];

      expect(persisted.priceFlags).toHaveLength(1);
      expect(persisted.priceFlags?.[0]).toMatchObject({
        modelId: 'gpt-6',
        kind: 'band-exceeded',
        proposed: { inputPerMTok: 2, outputPerMTok: 8 },
        current: { inputPerMTok: 8, outputPerMTok: 8 },
        sources: ['openai'],
      });
      // The explanation is what the flags are persisted for: it used to reach
      // logger.warn and nowhere else, leaving "1 flagged" unanswerable.
      expect(persisted.priceFlags?.[0].detail).toBe(result.prices.flags[0].detail);
      expect(persisted.priceFlags?.[0].detail).toContain('band 50%');
      // One queue for the operator, but the merged array cannot say which half of
      // it a model came from.
      expect(persisted.changes?.flagged).toEqual(['gpt-6-mini', 'gpt-6']);
      expect(persisted.changes?.operatorConflicts).toEqual(['gpt-6-mini']);
      expect(persisted.catalogDiff?.find(entry => entry.modelId === 'gpt-6-mini')).toMatchObject({
        kind: 'added',
        operatorOwned: true,
      });
      // A planned row keeps its Date across the boundary; the schema stores a date.
      expect(persisted.priceRows).toHaveLength(1);
      expect(persisted.priceRows?.[0]).toMatchObject({
        modelId: 'gpt-6-mini',
        unit: 'per_token',
        inputPerMTok: 2,
        outputPerMTok: 8,
        sources: ['openai'],
      });
      expect(persisted.priceRows?.[0].effectiveFrom).toEqual(START);
    });

    it('records the mirror a provider price was written over', async () => {
      const stale = harness([
        openaiSource(),
        stubSource({
          name: 'models.dev',
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: {}, pricing: { inputPerMTok: 2, outputPerMTok: 8 } }],
        }),
        stubSource({
          name: 'litellm',
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: {}, pricing: { inputPerMTok: 8, outputPerMTok: 32 } }],
        }),
      ]);

      const result = await runModelDiscovery(stale.adapters, stale.options);
      const persisted = stale.runs.docs[0];

      expect(persisted.priceRows).toHaveLength(1);
      expect(persisted.priceFlags).toEqual([]);
      // "litellm is 4x off for gpt-6" is the operational fact here, and it would
      // be invisible if the write simply succeeded quietly.
      expect(persisted.priceOverrides).toHaveLength(1);
      expect(persisted.priceOverrides?.[0]).toMatchObject({
        modelId: 'gpt-6',
        source: 'openai',
        dissenting: ['litellm'],
        applied: { inputPerMTok: 2, outputPerMTok: 8 },
      });
      expect(persisted.priceOverrides?.[0].detail).toBe(result.prices.overrides[0].detail);
    });

    it('records the skips a rerun produces in place of a row', async () => {
      await runModelDiscovery(bench.adapters, bench.options);
      bench.advance(60_000);

      await runModelDiscovery(bench.adapters, bench.options);

      // A run that planned no price row reads exactly like a run that saw no
      // price at all until the skip says which model and why.
      expect(bench.runs.docs[1].priceRows).toEqual([]);
      expect(bench.runs.docs[1].priceSkips).toEqual([{ modelId: 'gpt-6', reason: 'unchanged' }]);
    });

    it('bounds every detail array, so one wide run cannot grow the document without limit', async () => {
      const overflow = MAX_PERSISTED_RUN_DETAIL + 50;
      const many: DiscoveredModel[] = Array.from({ length: overflow }, (_unused, index) => ({
        ...gpt6,
        modelId: `gpt-6-${index}`,
        patch: { ...gpt6.patch, id: `gpt-6-${index}`, name: `GPT-6 ${index}` },
      }));
      const wide = harness([openaiSource(many)]);

      const result = await runModelDiscovery(wide.adapters, wide.options);
      const persisted = wide.runs.docs[0];

      // The result is the caller's, unbounded; the document the admin reads whole
      // is not.
      expect(result.diff).toHaveLength(overflow);
      expect(result.prices.rows).toHaveLength(overflow);
      expect(persisted.catalogDiff).toHaveLength(MAX_PERSISTED_RUN_DETAIL);
      expect(persisted.priceRows).toHaveLength(MAX_PERSISTED_RUN_DETAIL);
      // The convergence pass re-read the prices it wrote and skipped every one.
      expect(persisted.priceSkips).toHaveLength(MAX_PERSISTED_RUN_DETAIL);
      // What each slice was cut from. The `changes` ids are uncapped, so without
      // these the report shows 250 flagged in the header and 200 in the section.
      expect(persisted.detailTotals).toEqual({
        catalogDiff: overflow,
        priceRows: overflow,
        priceSkips: overflow,
      });
      // Only the truncated arrays: an untouched one would report a total equal to
      // what is stored, which says nothing.
      expect(persisted.detailTotals?.priceFlags).toBeUndefined();
    });

    it('leaves the totals off entirely when every detail array fit', async () => {
      await runModelDiscovery(bench.adapters, bench.options);

      expect(bench.runs.docs[0].detailTotals).toBeUndefined();
    });
  });

  it('reports aggregator join coverage and the ids nothing matched', async () => {
    const joined = harness([
      openaiSource([gpt6, { ...gpt6, modelId: 'gpt-6-mini', patch: { ...gpt6.patch, id: 'gpt-6-mini' } }]),
      stubSource({
        name: 'models.dev',
        kind: 'aggregator',
        records: [{ modelId: 'gpt-6', patch: { supportsTools: true } }],
      }),
    ]);

    await runModelDiscovery(joined.adapters, joined.options);
    joined.advance(60_000);
    const second = await runModelDiscovery(joined.adapters, joined.options);

    expect(second.metrics.AggregatorJoinCoverage).toEqual({ 'models.dev': 0.5 });
    expect(joined.runs.docs[1].unmatchedIds).toEqual(['gpt-6-mini']);
  });
  describe('dispatch probe', () => {
    /** What resolveDispatchForRecord returns for every OpenAI id: a family, no profile. */
    const familyOnly: ModelDiscoveryAdapters['resolveDispatch'] = () => ({ adapterFamily: 'openai-chat' });

    const responsesAnswer = {
      adapterFamily: 'openai-responses' as const,
      dispatchProfile: { maxTokensParam: 'max_completion_tokens' as const, toolTransport: 'responses' as const },
      maxTokensParamVerified: true,
    };

    /** The same transport, reached through a 400 that left maxTokensParam untested. */
    const unverifiedParamAnswer = { ...responsesAnswer, maxTokensParamVerified: false };

    type ProbeAnswer = Awaited<ReturnType<NonNullable<ModelDiscoveryAdapters['probeDispatch']>>>;

    interface ProbeConfig {
      records?: DiscoveredModel[];
      /** Settings the SECOND run reads, so the first can still introduce the models. */
      settingsAfter?: Partial<Record<SettingKey, unknown>>;
      between?: (bench: Harness) => Promise<void> | void;
    }

    /**
     * Two runs: the first introduces the models (one with no catalog row yet is
     * not a probe candidate), the second probes them.
     */
    const probeRuns = async (
      answer: (modelId: string) => ProbeAnswer,
      config: ProbeConfig = {}
    ): Promise<{ bench: Harness; probed: string[] }> => {
      const probed: string[] = [];
      const bench = harness([openaiSource(config.records ?? [gpt6])]);
      bench.adapters.resolveDispatch = familyOnly;
      bench.adapters.probeDispatch = async modelId => {
        probed.push(modelId);
        return answer(modelId);
      };

      await runModelDiscovery(bench.adapters, bench.options);
      await config.between?.(bench);
      if (config.settingsAfter) {
        bench.adapters.db.adminSettings = new FakeAdminSettingsRepository({
          modelDiscoveryMode: 'write',
          ...config.settingsAfter,
        });
      }
      bench.advance(60_000);
      await runModelDiscovery(bench.adapters, bench.options);
      return { bench, probed };
    };

    const newestPatch = (bench: Harness, modelId: string): Record<string, unknown> => {
      const rows = bench.catalog.rows.filter(row => row.modelId === modelId);
      return rows[rows.length - 1].patch as Record<string, unknown>;
    };

    const seedAttempts = (bench: Harness, modelId: string, probeAttempts: number) =>
      bench.state.states.set(modelId, {
        modelId,
        missCount: 0,
        probeAttempts,
        createdAt: START,
        updatedAt: START,
      });

    it('lands a verified dispatch group with tools on, and asks only once', async () => {
      const { bench, probed } = await probeRuns(() => ({ answer: responsesAnswer, retryable: false }));

      expect(probed).toEqual(['gpt-6']);
      expect(newestPatch(bench, 'gpt-6')).toMatchObject({
        adapterFamily: 'openai-responses',
        dispatchProfile: { maxTokensParam: 'max_completion_tokens', toolTransport: 'responses' },
        supportsTools: true,
        lifecycle: { status: 'active' },
      });

      // A model with a profile is no longer a candidate, which is what the
      // supportsTools claim above has to survive.
      bench.advance(60_000);
      await runModelDiscovery(bench.adapters, bench.options);
      expect(probed).toEqual(['gpt-6']);
      expect(newestPatch(bench, 'gpt-6')).toMatchObject({ supportsTools: true });
    });

    it('leaves the model as it was when nothing verifies, and counts the attempt', async () => {
      const { bench, probed } = await probeRuns(() => ({ retryable: false }));

      expect(probed).toEqual(['gpt-6']);
      expect(newestPatch(bench, 'gpt-6')).toMatchObject({ adapterFamily: 'openai-chat', supportsTools: false });
      expect(newestPatch(bench, 'gpt-6')).not.toHaveProperty('dispatchProfile');
      expect(bench.state.states.get('gpt-6')).toMatchObject({ probeAttempts: 1 });
    });

    it.each([
      ['the flag is off', { modelDiscoveryProbeNewModels: false }],
      ['egress is off', { modelDiscoveryAllowEgress: false }],
      ['the run is reporting', { modelDiscoveryMode: 'report' }],
    ])('makes no probe call when %s', async (_case, settingsAfter) => {
      const { bench, probed } = await probeRuns(() => ({ answer: responsesAnswer, retryable: false }), {
        settingsAfter,
      });

      expect(probed).toEqual([]);
      // Positively gated, not merely broken: the model is still a candidate the
      // probe would have answered, so it kept the row the first run gave it and
      // spent none of its attempt budget.
      expect(newestPatch(bench, 'gpt-6')).toMatchObject({ adapterFamily: 'openai-chat', supportsTools: false });
      expect(newestPatch(bench, 'gpt-6')).not.toHaveProperty('dispatchProfile');
      expect(bench.state.states.get('gpt-6')?.probeAttempts ?? 0).toBe(0);
    });

    it('never probes a model an operator owns, whatever the row claims', async () => {
      const { bench, probed } = await probeRuns(() => ({ answer: responsesAnswer, retryable: false }), {
        // Owns `presentation` only, so the non-operator resolution the plan
        // diffs against still reads as a model discovery may decide.
        between: bench =>
          bench.catalog.append({
            modelId: 'gpt-6',
            source: 'operator',
            ownedGroups: ['presentation'],
            patch: { rank: 3 },
            effectiveFrom: new Date(START.getTime() + 1_000),
            note: 'pinned by an admin',
          }),
      });

      expect(probed).toEqual([]);
      // The operator row is what held it back, not a candidate list that came out
      // empty for some other reason: the discovery row is untouched and unbilled.
      const discoveryRows = bench.catalog.rows.filter(row => row.modelId === 'gpt-6' && row.source !== 'operator');
      expect(discoveryRows).toHaveLength(1);
      expect(discoveryRows[0].patch).not.toHaveProperty('dispatchProfile');
      expect(bench.state.states.get('gpt-6')?.probeAttempts ?? 0).toBe(0);
    });

    it('asks the never-attempted model first and gives up on one at the cap', async () => {
      const ordered = await probeRuns(() => ({ retryable: false }), {
        records: [gpt6, gpt6mini],
        between: bench => seedAttempts(bench, 'gpt-6', PROBE_MAX_ATTEMPTS - 1),
      });
      expect(ordered.probed).toEqual(['gpt-6-mini', 'gpt-6']);

      const capped = await probeRuns(() => ({ retryable: false }), {
        records: [gpt6, gpt6mini],
        between: bench => seedAttempts(bench, 'gpt-6', PROBE_MAX_ATTEMPTS),
      });
      expect(capped.probed).toEqual(['gpt-6-mini']);
    });

    it('stops the leg at the run deadline, not only at its own budget', async () => {
      const bench = harness([openaiSource([gpt6, gpt6mini])]);
      bench.adapters.resolveDispatch = familyOnly;
      await runModelDiscovery(bench.adapters, bench.options);

      const probed: string[] = [];
      bench.adapters.probeDispatch = async modelId => {
        probed.push(modelId);
        // Up to three live calls per model, which is what the leg's own budget
        // does not see: it is checked between models, never during one.
        bench.advance(20_000);
        return { retryable: false };
      };
      bench.advance(60_000);

      // 70s of budget leaves a 10s global deadline, well inside the leg's 90s.
      await runModelDiscovery(bench.adapters, { ...bench.options, budgetMs: 70_000 });

      expect(probed).toEqual(['gpt-6']);
    });

    it('spends neither the queue nor the attempt budget on a retryable upstream', async () => {
      const { bench, probed } = await probeRuns(() => ({ retryable: true }), { records: [gpt6, gpt6mini] });

      expect(probed).toEqual(['gpt-6']);
      // probeAttempts is a LIFETIME budget the state model only increments, so a
      // 429 or a truncated reasoning reply that cost one would exclude the model
      // after five runs for something the model never said.
      expect(bench.state.states.get('gpt-6')?.probeAttempts ?? 0).toBe(0);
      expect(bench.state.states.get('gpt-6-mini')?.probeAttempts).toBeUndefined();
      expect(bench.warnings.some(message => message.includes('retryable upstream'))).toBe(true);
    });

    it('keeps the answers it already paid for when a later model throws', async () => {
      const bench = harness([openaiSource([gpt6, gpt6mini])]);
      bench.adapters.resolveDispatch = familyOnly;
      await runModelDiscovery(bench.adapters, bench.options);
      bench.adapters.probeDispatch = async modelId => {
        // The queue is ordered by attempt count then id, so gpt-6 answers first.
        if (modelId === 'gpt-6-mini') throw new Error('probe exploded');
        return { answer: responsesAnswer, retryable: false };
      };
      bench.advance(60_000);

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(result.outcome).toBe('ok');
      expect(bench.warnings.some(message => message.includes('dispatch probe of gpt-6-mini failed'))).toBe(true);
      // The whole point of containing the throw: a live call was billed for this
      // answer, and the leg's outer boundary would have discarded it.
      expect(newestPatch(bench, 'gpt-6')).toMatchObject({
        adapterFamily: 'openai-responses',
        dispatchProfile: { toolTransport: 'responses' },
      });
    });

    it('writes no profile for a transport whose token parameter no call verified', async () => {
      const { bench, probed } = await probeRuns(() => ({ answer: unverifiedParamAnswer, retryable: false }));

      expect(probed).toEqual(['gpt-6']);
      // The family stands - the responses endpoint answered - but maxTokensParam
      // is still a guess, and the terminal no-tools turn would send it on the
      // chat path. So no profile, tools still withheld, and no promotion.
      expect(newestPatch(bench, 'gpt-6')).toMatchObject({
        adapterFamily: 'openai-responses',
        supportsTools: false,
        lifecycle: { status: 'discovered' },
      });
      expect(newestPatch(bench, 'gpt-6')).not.toHaveProperty('dispatchProfile');
      // Charged, unlike a retryable upstream: the model answered, and without the
      // charge it would be re-probed with live calls every run forever.
      expect(bench.state.states.get('gpt-6')).toMatchObject({ probeAttempts: 1 });
    });
  });

  describe('model-list refresh', () => {
    const withRefresh = (bench: Harness) => {
      const onModelListChanged = vi.fn(async () => {});
      bench.adapters.onModelListChanged = onModelListChanged;
      return onModelListChanged;
    };

    it('refreshes once when a run promotes a model onto the list', async () => {
      const onModelListChanged = withRefresh(bench);

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(result.metrics.ModelsPromoted).toBe(1);
      expect(onModelListChanged).toHaveBeenCalledTimes(1);
      expect(bench.infos.some(line => line.includes('model lists refreshed for 1 model(s): gpt-6'))).toBe(true);
    });

    it('refreshes before the run document reports the run finished', async () => {
      const onModelListChanged = withRefresh(bench);
      let finishedWhenRefreshed: unknown = 'not called';
      onModelListChanged.mockImplementation(async () => {
        finishedWhenRefreshed = bench.runs.docs[0]?.finishedAt;
      });

      await runModelDiscovery(bench.adapters, bench.options);

      expect(finishedWhenRefreshed).toBeUndefined();
    });

    it('does not refresh when a run writes nothing', async () => {
      await runModelDiscovery(bench.adapters, bench.options);
      const onModelListChanged = withRefresh(bench);
      bench.advance(60_000);

      await runModelDiscovery(bench.adapters, bench.options);

      expect(onModelListChanged).not.toHaveBeenCalled();
    });

    it('does not refresh when the only row written is for a model that stays unpromoted', async () => {
      const dissenting = (name: string) =>
        stubSource({
          name,
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: {}, pricing: { inputPerMTok: 20, outputPerMTok: 80 } }],
        });
      const refused = harness([openaiSource(), dissenting('models.dev'), dissenting('litellm')]);
      const onModelListChanged = withRefresh(refused);

      await runModelDiscovery(refused.adapters, refused.options);

      expect(refused.catalog.rows.map(row => row.modelId)).toContain('gpt-6');
      expect(onModelListChanged).not.toHaveBeenCalled();
      expect(refused.infos.some(line => line.includes('model lists left as they were'))).toBe(true);
    });

    it('does not refresh in report mode', async () => {
      const reporting = harness([openaiSource()], { modelDiscoveryMode: 'report' });
      const onModelListChanged = withRefresh(reporting);

      await runModelDiscovery(reporting.adapters, reporting.options);

      expect(onModelListChanged).not.toHaveBeenCalled();
    });

    it('refreshes once when the run throws after a promotion landed', async () => {
      const onModelListChanged = withRefresh(bench);
      bench.state.recordSighting = vi.fn().mockRejectedValue(new Error('state store down'));
      bench.state.recordMiss = vi.fn().mockRejectedValue(new Error('state store down'));

      await expect(runModelDiscovery(bench.adapters, bench.options)).rejects.toThrow('state store down');

      expect(bench.catalog.rows.map(row => row.modelId)).toContain('gpt-6');
      expect(onModelListChanged).toHaveBeenCalledTimes(1);
    });

    it('refreshes for every written model when the catalog re-read fails', async () => {
      const onModelListChanged = withRefresh(bench);
      let absenceApplied = false;
      const recordSighting = bench.state.recordSighting.bind(bench.state);
      const recordMiss = bench.state.recordMiss.bind(bench.state);
      bench.state.recordSighting = async (modelId, at) => {
        absenceApplied = true;
        return recordSighting(modelId, at);
      };
      bench.state.recordMiss = async (modelId, at) => {
        absenceApplied = true;
        return recordMiss(modelId, at);
      };
      const rowsInForce = bench.catalog.rowsInForceWithRejects.bind(bench.catalog);
      bench.catalog.rowsInForceWithRejects = async at => {
        if (absenceApplied) throw new Error('catalog read timed out');
        return rowsInForce(at);
      };

      await runModelDiscovery(bench.adapters, bench.options);

      expect(onModelListChanged).toHaveBeenCalledTimes(1);
      expect(
        bench.warnings.some(
          line =>
            line.includes('catalog re-read failed') && line.includes('every written model: catalog read timed out')
        )
      ).toBe(true);
    });

    it('keeps the run when the refresh throws', async () => {
      const onModelListChanged = withRefresh(bench);
      onModelListChanged.mockRejectedValue(new Error('cache unreachable'));

      const result = await runModelDiscovery(bench.adapters, bench.options);

      expect(result.outcome).toBe('ok');
      expect(bench.runs.docs[0]).toMatchObject({ status: 'ok' });
      expect(bench.errors.some(line => line.includes('model-list refresh failed: cache unreachable'))).toBe(true);
    });
  });
});

describe('presentationOwnedOutsideDiscovery', () => {
  const presenting = (modelId: string, source: string, ownedGroups: string[] = ['presentation']) =>
    ({
      modelId,
      source,
      ownedGroups,
      patch: {},
      schemaVersion: 1,
      effectiveFrom: new Date(0),
    }) as unknown as Parameters<typeof presentationOwnedOutsideDiscovery>[0][number];

  it('names models a seed or operator row presents, never ones only discovery presents', () => {
    const owned = presentationOwnedOutsideDiscovery(
      [
        presenting('seeded', 'seed'),
        presenting('curated', 'operator'),
        presenting('discovered', 'discovery'),
        presenting('seeded-limits-only', 'seed', ['limits']),
      ],
      new Set()
    );

    expect([...owned].sort()).toEqual(['curated', 'seeded']);
  });

  it('includes every adapter literal id, with or without a row in force', () => {
    const owned = presentationOwnedOutsideDiscovery([presenting('in-code', 'discovery')], new Set(['in-code']));

    expect(owned.has('in-code')).toBe(true);
  });
});
