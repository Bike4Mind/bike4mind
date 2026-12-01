import {
  buildAggregatorKeyIndex,
  measureJoinCoverage,
  resolveAggregatorKey,
  type AggregatorName,
  type ModelIdAliasMap,
} from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import aggregatorKeysFile from './__fixtures__/aggregatorKeys.json';
import aliasFile from './modelIdAliases.json';
import seedFile from './modelCatalog.seed.json';

const aliases = aliasFile.aliases as ModelIdAliasMap;
const seedModelIds = (seedFile.entries as ReadonlyArray<{ modelId: string }>).map(entry => entry.modelId);

const INDEXES: Record<AggregatorName, ReturnType<typeof buildAggregatorKeyIndex>> = {
  modelsDev: buildAggregatorKeyIndex(aggregatorKeysFile.modelsDev, 'modelsDev'),
  litellm: buildAggregatorKeyIndex(aggregatorKeysFile.litellm, 'litellm'),
};

/**
 * Measured against the checked-in seed on 2026-10-07, with the fixture fully
 * re-captured that day: models.dev 73/120 (60.8%), litellm 92/120 (76.7%). The
 * thresholds sit about five points under those, which tolerates an aggregator
 * retiring a handful of entries while still failing a normalizer regression -
 * dropping any single normalization step costs 10 points or more (the
 * region-prefix strip alone carries 17 Bedrock ids).
 *
 * Both rates are below the seed's own coverage of live models, by nature and not
 * by defect: roughly a fifth of the seed is retired or legacy (Gemini 1.5, Grok
 * 2/3, Claude 3.x, o1-preview, first-gen Bedrock) and the aggregators drop what
 * providers retire. litellm main dropped 116 such keys that the older v1.93.0
 * capture still held, which is what moved its rate from 86.9% (87.7% after a
 * three-key top-up from main) to 76.7%; that capture was keeping the rate up with
 * keys the live source no longer serves. The grok-3-fast alias went the same way:
 * main keeps only reseller keys for it, which the alias file forbids targeting.
 *
 * Of the Moonshot ids, kimi-k3 and kimi-k2.7-code now join litellm main, so only
 * kimi-k2.7-code-highspeed is unjoined there (it joins models.dev). A model only
 * one aggregator prices is flagged, not trusted, by the two-agreeing-aggregators
 * rule, so a build that ships its price in code (the adapter literals) is what
 * lets it promote.
 *
 * The litellm floor was lowered from 0.72 to 0.70 on 2026-11-06, when the FLUX 3
 * image models took the seed to 138 ids and litellm to 99/138 (71.7%). litellm's
 * black_forest_labs keys stop at FLUX.1, so the nine FLUX.2 and FLUX 3 ids cannot
 * join it and no alias can name a key it does not publish. They lose no price:
 * BFL image models bill from the adapter literals (FluxImageCostCalculator), not
 * from an aggregator.
 *
 * On 2026-11-29 the fixture was topped up, not re-captured, with the live keys for Claude Fable 5.2 and
 * Gemini 4 Argon, Carbon, Hydrogen and Neon, which the seed (149 ids) gained or held before either
 * aggregator in the 2026-10-07 capture published them.
 *
 * Raise these when the seed is next regenerated, never lower them without saying
 * why here.
 */
const MIN_JOIN_RATE: Record<AggregatorName, number> = {
  modelsDev: 0.55,
  litellm: 0.7,
};

describe('modelIdAliases seed', () => {
  it.each(['modelsDev', 'litellm'] as const)('every %s alias names a key the aggregator publishes', aggregator => {
    const dead = Object.entries(aliases)
      .map(([modelId, entry]) => ({ modelId, key: entry[aggregator] }))
      .filter(entry => entry.key !== undefined && !INDEXES[aggregator].byExact.has(entry.key));

    // A dead alias resolves to null forever and never falls back to the
    // normalizer, so it silently unprices its model. That is a build failure.
    expect(dead).toEqual([]);
  });

  it('only aliases ids the catalog actually holds', () => {
    const known = new Set(seedModelIds);
    expect(Object.keys(aliases).filter(modelId => !known.has(modelId))).toEqual([]);
  });

  it('earns its keep: every alias resolves something the normalizer cannot', () => {
    for (const [modelId, entry] of Object.entries(aliases)) {
      for (const aggregator of ['modelsDev', 'litellm'] as const) {
        if (entry[aggregator] === undefined) continue;
        const withAlias = resolveAggregatorKey(modelId, INDEXES[aggregator], aliases);
        expect(withAlias).toEqual({ key: entry[aggregator], how: 'alias' });
        expect(resolveAggregatorKey(modelId, INDEXES[aggregator])?.key).not.toBe(entry[aggregator]);
      }
    }
  });
});

describe('aggregator join coverage over the checked-in seed', () => {
  it.each(['modelsDev', 'litellm'] as const)('%s join rate holds', aggregator => {
    const { matched, total, unmatched } = measureJoinCoverage(seedModelIds, INDEXES[aggregator], aliases);
    const rate = matched / total;

    // The unmatched list is in the message on purpose: a coverage failure is a
    // work item ("these ids lost their price"), not a number to bump.
    expect(
      rate,
      `${aggregator} matched ${matched}/${total}; unmatched: ${unmatched.join(', ')}`
    ).toBeGreaterThanOrEqual(MIN_JOIN_RATE[aggregator]);
  });

  it('litellm outjoins models.dev, which is what makes it the breadth source', () => {
    const modelsDev = measureJoinCoverage(seedModelIds, INDEXES.modelsDev, aliases);
    const litellm = measureJoinCoverage(seedModelIds, INDEXES.litellm, aliases);
    expect(litellm.matched).toBeGreaterThan(modelsDev.matched);
  });

  // The property that matters is injectivity: two DIFFERENT seed ids landing on
  // one aggregator key means one model is quoted the other's price. Calling the
  // same pure function twice with identical arguments cannot show that.
  it.each(['modelsDev', 'litellm'] as const)('resolves no two seed ids to the same %s key', aggregator => {
    const owner = new Map<string, string>();
    for (const modelId of seedModelIds) {
      const hit = resolveAggregatorKey(modelId, INDEXES[aggregator], aliases);
      if (!hit) continue;
      const held = owner.get(hit.key);
      expect(held, `${modelId} and ${held} both resolve to ${aggregator} key ${hit.key}`).toBeUndefined();
      owner.set(hit.key, modelId);
    }
  });
});
