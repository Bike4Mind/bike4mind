import type { IModelDiscoveryRun } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import { newPriceFlags, priceFlagHistory, type PriceFlagHistory } from './newPriceFlags';
import type { PriceFlag } from './types';

const flag = (overrides: Partial<PriceFlag> = {}): PriceFlag => ({
  modelId: 'gpt-6',
  kind: 'source-disagreement',
  proposed: { inputPerMTok: 2, outputPerMTok: 8 },
  sources: ['models.dev', 'litellm'],
  detail: 'sources disagree',
  ...overrides,
});

const run = (overrides: Partial<IModelDiscoveryRun> = {}): IModelDiscoveryRun => ({
  startedAt: new Date('2026-07-26T10:00:00Z'),
  trigger: 'cron',
  host: 'hosted',
  status: 'ok',
  priceFlags: [flag()],
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

describe('priceFlagHistory', () => {
  it.each<[string, Partial<IModelDiscoveryRun>]>([
    ['another host', { host: 'selfhost' }],
    ['a partial run', { status: 'partial' }],
    ['a failed run', { status: 'failed' }],
    ['a run that stored no flag list', { priceFlags: undefined }],
    ['a run that skipped a fresh source', { skippedSources: [{ name: 'litellm', reason: 'recently-fetched' }] }],
  ])('passes over %s', (_label, unusable) => {
    const usable = run();
    const none = { pagelessSince: [], pagelessBefore: [] };
    expect(priceFlagHistory([run(unusable), usable], 'hosted')).toEqual({ ...none, baseline: usable });
    expect(priceFlagHistory([run(unusable)], 'hosted')).toEqual({ ...none, baseline: undefined });
  });

  it('takes the newest usable run, including one that flagged nothing or left a source unconfigured', () => {
    const newest = run({ priceFlags: [], skippedSources: [{ name: 'bedrock', reason: 'not-configured' }] });
    expect(priceFlagHistory([newest, run()], 'hosted').baseline).toBe(newest);
  });

  it.each(['anthropic', 'openai'])('sets apart a run that lost the %s pricing page', name => {
    const report = { name, ok: true, durationMs: 1 };
    const since = run({ sources: [{ ...report, parserRows: { deprecations: 9 } }] });
    const baseline = run({ sources: [{ ...report, parserRows: { pricing: 40 } }] });
    const before = run({ sources: [report] });
    expect(priceFlagHistory([since, baseline, before], 'hosted')).toEqual({
      baseline,
      pagelessSince: [since],
      pagelessBefore: [before],
    });
    expect(priceFlagHistory([since], 'hosted')).toEqual({ pagelessSince: [since], pagelessBefore: [] });
  });

  it('expects no pricing page from a provider that has none', () => {
    const plain = run({ sources: [{ name: 'gemini', ok: true, durationMs: 1 }] });
    expect(priceFlagHistory([plain], 'hosted').baseline).toBe(plain);
  });
});

/** What a run with every source counts against `baseline`. */
const newAgainst = (flags: PriceFlag[], baseline: IModelDiscoveryRun | undefined) =>
  newPriceFlags(flags, { status: 'ok' }, { baseline, pagelessSince: [], pagelessBefore: [] });

describe('newPriceFlags', () => {
  it('counts every flag when there is no baseline', () => {
    expect(newAgainst([flag()], undefined)).toEqual([flag()]);
  });

  it.each<[string, Partial<PriceFlag>]>([
    ['model', { modelId: 'gpt-7' }],
    ['kind', { kind: 'band-exceeded' }],
    ['proposed input price', { proposed: { inputPerMTok: 3, outputPerMTok: 8 } }],
    ['proposed output price', { proposed: { inputPerMTok: 2, outputPerMTok: 9 } }],
  ])('counts a different %s as new', (_label, change) => {
    expect(newAgainst([flag(), flag(change)], run())).toEqual([flag(change)]);
  });

  it('does not count a flag that only restates the same proposal', () => {
    const restated = flag({
      detail: 'reworded',
      sources: ['litellm'],
      current: { inputPerMTok: 1, outputPerMTok: 1 },
    });
    expect(newAgainst([restated], run())).toEqual([]);
  });

  describe('against a baseline whose stored list was cut', () => {
    const cut = run({ detailTotals: { priceFlags: 201 }, changes: { flagged: ['gpt-6', 'past-the-cap'] } });

    it('knows a model past the cap by the uncapped id list', () => {
      const unseen = flag({ modelId: 'never-flagged' });
      expect(newAgainst([flag({ modelId: 'past-the-cap' }), unseen], cut)).toEqual([unseen]);
    });

    it('still sees a stored flag change its price', () => {
      const moved = flag({ proposed: { inputPerMTok: 3, outputPerMTok: 8 } });
      expect(newAgainst([moved], cut)).toEqual([moved]);
    });
  });

  it('ignores the id list of an uncut baseline, which also names operator overlaps', () => {
    const overlap = flag({ modelId: 'operator-model' });
    expect(newAgainst([overlap], run({ changes: { flagged: ['gpt-6', 'operator-model'] } }))).toEqual([overlap]);
  });

  describe('around a lost pricing page', () => {
    const sources = [{ name: 'openai', ok: true, durationMs: 1 }];
    const overlap = flag({ modelId: 'operator-model' });
    const overlapped = { changes: { flagged: ['gpt-6', 'operator-model'] } };

    it('ignores operator overlaps in the baseline when this run lost the page', () => {
      const history = { baseline: run(overlapped), pagelessSince: [], pagelessBefore: [] };
      expect(newPriceFlags([flag(), overlap], { status: 'ok', sources }, history)).toEqual([overlap]);
    });

    it('ignores operator overlaps in the runs that lost the page', () => {
      const history = { pagelessSince: [run({ sources, ...overlapped })], pagelessBefore: [] };
      expect(newPriceFlags([flag(), overlap], { status: 'ok' }, history)).toEqual([overlap]);
      expect(newPriceFlags([flag(), overlap], { status: 'ok', sources }, history)).toEqual([overlap]);
    });

    it('compares a price with the same model only', () => {
      const other = flag({ modelId: 'gpt-7', proposed: { inputPerMTok: 3, outputPerMTok: 8 } });
      const history = { pagelessSince: [run({ sources, priceFlags: [flag(), other] })], pagelessBefore: [] };
      const moved = flag({ proposed: other.proposed });
      expect(newPriceFlags([moved, other], { status: 'ok' }, history)).toEqual([moved]);
      expect(newPriceFlags([moved, other], { status: 'ok', sources }, history)).toEqual([moved]);
    });

    describe('in another run that lost the page', () => {
      const fromMirrors = (input: number) => flag({ proposed: { inputPerMTok: input, outputPerMTok: 8 } });
      const fromAll = (input: number) => ({ ...fromMirrors(input), sources: ['openai', 'models.dev', 'litellm'] });
      const pageless = (priceFlag: PriceFlag) => run({ sources, priceFlags: [priceFlag] });
      const full = (priceFlag: PriceFlag) => run({ priceFlags: [priceFlag] });

      it.each<[string, PriceFlag, PriceFlagHistory]>([
        [
          'the last full run proposed',
          fromMirrors(3),
          { pagelessSince: [], baseline: full(fromAll(3)), pagelessBefore: [pageless(fromMirrors(2))] },
        ],
        [
          'was last counted, from other sources',
          fromAll(5),
          { pagelessSince: [fromMirrors(5), fromAll(2), fromMirrors(3)].map(pageless), pagelessBefore: [] },
        ],
        [
          'the same sources gave in the newest earlier outage',
          fromMirrors(5),
          {
            baseline: run({ priceFlags: [] }),
            pagelessSince: [],
            pagelessBefore: [5, 2].map(fromMirrors).map(pageless),
          },
        ],
      ])('does not count the price that %s', (_label, current, history) => {
        expect(newPriceFlags([current], { status: 'ok', sources }, history)).toEqual([]);
      });
    });

    it('knows a model past the cap of the baseline when this run lost the page', () => {
      const cut = run({ detailTotals: { priceFlags: 201 }, changes: { flagged: ['gpt-6', 'past-the-cap'] } });
      const history = { baseline: cut, pagelessSince: [], pagelessBefore: [] };
      expect(newPriceFlags([flag({ modelId: 'past-the-cap' })], { status: 'ok', sources }, history)).toEqual([]);
    });

    it('knows a model by id alone when the list of the run that counted it was cut', () => {
      const cut = run({ sources, detailTotals: { priceFlags: 201 }, changes: { flagged: ['gpt-6', 'past-the-cap'] } });
      const history = { pagelessSince: [cut], pagelessBefore: [] };
      const moved = flag({ proposed: { inputPerMTok: 3, outputPerMTok: 8 } });
      expect(newPriceFlags([moved, flag({ modelId: 'past-the-cap' })], { status: 'ok' }, history)).toEqual([moved]);
    });
  });
});
