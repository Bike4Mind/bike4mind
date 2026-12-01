import { hasZeroTierBesideHigher, pricingTierForTokens, type IModelPriceTier } from '@bike4mind/common';

/** Top key when a model's context window is unknown or not above the last tier; no prompt reaches it. */
export const TOP_TIER_KEY = 1_000_000_000;

/** One tier as the dialog edits it: the base tier has no `above`; each later tier starts above that many tokens. */
export type RangeTier<T> = { above?: number; rates: T };

/**
 * The stored pricing map for tiers entered as ranges. Stored keys are inclusive upper bounds and the largest key also
 * covers every higher prompt, so the base tier is keyed where the next tier starts and the last tier at the model's
 * context window (or TOP_TIER_KEY). A single tier is keyed `singleKey`: any key covers every prompt.
 */
export const toUpperBoundPricing = <T>(
  tiers: readonly RangeTier<T>[],
  contextWindow?: number,
  singleKey = 0,
  topKey?: number
): Record<string, T> => {
  if (tiers.length === 1) return { [String(singleKey)]: tiers[0].rates };
  const above = tiers.slice(1).map(tier => tier.above ?? 0);
  const last = above[above.length - 1];
  const top =
    topKey !== undefined && topKey > last
      ? topKey
      : contextWindow !== undefined && contextWindow > last
        ? contextWindow
        : TOP_TIER_KEY;
  const keys = [...above, top];
  return Object.fromEntries(tiers.map((tier, i) => [String(keys[i]), tier.rates]));
};

/**
 * Stored pricing as range tiers. A ladder keying 0 beside higher keys was entered with keys read as lower bounds;
 * it loads that way (base = the 0 tier, each higher key opens a tier) and is flagged `legacy`.
 */
export const fromStoredPricing = <T>(pricing: Record<string, T>): { tiers: RangeTier<T>[]; legacy: boolean } => {
  const keys = Object.keys(pricing)
    .map(Number)
    .sort((a, b) => a - b);
  const legacy = hasZeroTierBesideHigher(Object.keys(pricing));
  const tiers = keys.map((key, i): RangeTier<T> => {
    const above = legacy ? key : keys[i - 1];
    return { ...(i > 0 ? { above } : {}), rates: pricing[String(key)] };
  });
  return { tiers, legacy };
};

const grouped = (n: number) => n.toLocaleString('en-US');

/** Compact count for table cells (272000 -> 272K, 1050000 -> 1.05M); the exact number when compacting would round. */
export const compactTokens = (n: number): string => {
  if (n >= 1_000_000 && n % 10_000 === 0) return `${n / 1_000_000}M`;
  if (n >= 1_000 && n < 1_000_000 && n % 100 === 0) return `${n / 1_000}K`;
  return grouped(n);
};

type Range = { key: number; from: number; to: number | null };

/** The ranges a stored ladder bills, in order, each resolved to its key by pricingTierForTokens. */
const rangesOf = (pricing: Record<string, IModelPriceTier>): Range[] => {
  const keys = Object.keys(pricing)
    .map(Number)
    .sort((a, b) => a - b);
  return keys.map((upper, i) => {
    const from = i === 0 ? 0 : keys[i - 1];
    const key = pricingTierForTokens({ pricing }, from + 1) ?? upper;
    return { key, from, to: i === keys.length - 1 ? null : upper };
  });
};

/** Short range labels for a stored ladder ("up to 272K", "above 272K"), one per key in ascending key order. */
export const rangeLabels = (pricing: Record<string, unknown>): string[] => {
  const ranges = rangesOf(pricing as Record<string, IModelPriceTier>);
  if (ranges.length === 1) return ['all prompts'];
  return ranges.map(({ from, to }, i) => {
    if (to === null) return `above ${compactTokens(from)}`;
    return i === 0 ? `up to ${compactTokens(to)}` : `${compactTokens(from)} to ${compactTokens(to)}`;
  });
};

/** The label for one key of a stored ladder, or the plain key when it is not in it. */
export const rangeLabelForKey = (pricing: Record<string, unknown>, key: string): string => {
  const sorted = Object.keys(pricing).sort((a, b) => Number(a) - Number(b));
  const index = sorted.indexOf(key);
  return index < 0 ? key : rangeLabels(pricing)[index];
};

/** The resolved ranges as one sentence, e.g. "Up to 272,000 tokens: $2.00 in / $10.00 out per 1M; above 272,000: ...". */
export const rangePreview = (
  pricing: Record<string, IModelPriceTier>,
  format: (tier: IModelPriceTier) => string
): string => {
  const ranges = rangesOf(pricing);
  return ranges
    .map(({ key, from, to }, i) => {
      const where =
        ranges.length === 1
          ? 'Every prompt'
          : to === null
            ? `above ${grouped(from)}`
            : i === 0
              ? `Up to ${grouped(to)} tokens`
              : `${grouped(from)} to ${grouped(to)}`;
      return `${where}: ${format(pricing[String(key)])}`;
    })
    .join('; ');
};
