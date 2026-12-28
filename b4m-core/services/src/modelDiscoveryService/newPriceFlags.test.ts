import type { IModelDiscoveryRun } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import { newPriceFlags, priceFlagBaseline } from './newPriceFlags';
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

describe('priceFlagBaseline', () => {
  it.each<[string, Partial<IModelDiscoveryRun>]>([
    ['another host', { host: 'selfhost' }],
    ['a partial run', { status: 'partial' }],
    ['a failed run', { status: 'failed' }],
    ['a run that stored no flag list', { priceFlags: undefined }],
    ['a run that skipped a fresh source', { skippedSources: [{ name: 'litellm', reason: 'recently-fetched' }] }],
  ])('passes over %s', (_label, unusable) => {
    const usable = run();
    expect(priceFlagBaseline([run(unusable), usable], 'hosted')).toBe(usable);
    expect(priceFlagBaseline([run(unusable)], 'hosted')).toBeUndefined();
  });

  it('takes the newest usable run, including one that flagged nothing or left a source unconfigured', () => {
    const newest = run({ priceFlags: [], skippedSources: [{ name: 'bedrock', reason: 'not-configured' }] });
    expect(priceFlagBaseline([newest, run()], 'hosted')).toBe(newest);
  });
});

describe('newPriceFlags', () => {
  it('counts every flag when there is no baseline', () => {
    expect(newPriceFlags([flag()], undefined)).toEqual([flag()]);
  });

  it.each<[string, Partial<PriceFlag>]>([
    ['model', { modelId: 'gpt-7' }],
    ['kind', { kind: 'band-exceeded' }],
    ['proposed input price', { proposed: { inputPerMTok: 3, outputPerMTok: 8 } }],
    ['proposed output price', { proposed: { inputPerMTok: 2, outputPerMTok: 9 } }],
  ])('counts a different %s as new', (_label, change) => {
    expect(newPriceFlags([flag(), flag(change)], run())).toEqual([flag(change)]);
  });

  it('does not count a flag that only restates the same proposal', () => {
    const restated = flag({
      detail: 'reworded',
      sources: ['litellm'],
      current: { inputPerMTok: 1, outputPerMTok: 1 },
    });
    expect(newPriceFlags([restated], run())).toEqual([]);
  });

  describe('against a baseline whose stored list was cut', () => {
    const cut = run({ detailTotals: { priceFlags: 201 }, changes: { flagged: ['gpt-6', 'past-the-cap'] } });

    it('knows a model past the cap by the uncapped id list', () => {
      const unseen = flag({ modelId: 'never-flagged' });
      expect(newPriceFlags([flag({ modelId: 'past-the-cap' }), unseen], cut)).toEqual([unseen]);
    });

    it('still sees a stored flag change its price', () => {
      const moved = flag({ proposed: { inputPerMTok: 3, outputPerMTok: 8 } });
      expect(newPriceFlags([moved], cut)).toEqual([moved]);
    });
  });

  it('ignores the id list of an uncut baseline, which also names operator overlaps', () => {
    const overlap = flag({ modelId: 'operator-model' });
    expect(newPriceFlags([overlap], run({ changes: { flagged: ['gpt-6', 'operator-model'] } }))).toEqual([overlap]);
  });
});
