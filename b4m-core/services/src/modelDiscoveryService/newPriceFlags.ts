import type { DiscoveryRunHost, IModelDiscoveryRun } from '@bike4mind/common';
import type { PriceFlag } from './types';

type RunCoverage = Pick<IModelDiscoveryRun, 'status' | 'skippedSources' | 'sources'>;

/**
 * Providers that read prices from pages of their own. They stay `ok` when only such a page goes
 * unread, and then report no `pricing` parser count.
 */
const PRICING_PAGE_SOURCES: ReadonlySet<string> = new Set(['anthropic', 'openai']);

/**
 * How far a run's flags can be compared with another run's. A missing price source both drops
 * flags and changes the kind and price of the ones that stay (two mirrors disagreeing becomes one
 * mirror alone).
 *
 * - `none`: the run is not 'ok' (a source failed, the deadline hit, a write was lost), or a source
 *   was skipped as recently fetched, which leaves the run 'ok'.
 * - `models`: only a provider's own pricing pages were not all read. Which models are flagged
 *   still means something; the kind does not, and the price only against the same sources.
 * - `full`: every source that is configured answered, with all its prices.
 */
function flagCoverage(run: RunCoverage): 'full' | 'models' | 'none' {
  if (run.status !== 'ok' || run.skippedSources?.some(skip => skip.reason === 'recently-fetched')) return 'none';
  const lostPricingPage = run.sources?.some(
    report => report.ok && PRICING_PAGE_SOURCES.has(report.name) && report.parserRows?.pricing === undefined
  );
  return lostPricingPage ? 'models' : 'full';
}

export interface PriceFlagHistory {
  /** The newest run with full coverage. */
  baseline?: IModelDiscoveryRun;
  /** Runs since the baseline that lost a pricing page. */
  pagelessSince: readonly IModelDiscoveryRun[];
  /** The same, from before the baseline. */
  pagelessBefore: readonly IModelDiscoveryRun[];
}

export function priceFlagHistory(
  runsNewestFirst: readonly IModelDiscoveryRun[],
  host: DiscoveryRunHost
): PriceFlagHistory {
  const runs = runsNewestFirst.filter(run => run.host === host && run.priceFlags !== undefined);
  const baselineAt = runs.findIndex(run => flagCoverage(run) === 'full');
  const split = baselineAt === -1 ? runs.length : baselineAt;
  const pageless = (slice: readonly IModelDiscoveryRun[]) => slice.filter(run => flagCoverage(run) === 'models');
  return {
    baseline: runs[baselineAt],
    pagelessSince: pageless(runs.slice(0, split)),
    pagelessBefore: pageless(runs.slice(split)),
  };
}

// Stored flags are capped but `changes.flagged` is not. It also names operator conflicts, so it is
// read only past the cap.
const isTruncated = (run: IModelDiscoveryRun): boolean => run.detailTotals?.priceFlags !== undefined;

const flaggedModels = (runs: readonly IModelDiscoveryRun[]): Set<string> =>
  new Set(
    runs.flatMap(run => [
      ...(run.priceFlags ?? []).map(flag => flag.modelId),
      ...(isTruncated(run) ? (run.changes?.flagged ?? []) : []),
    ])
  );

// A run raises at most one flag per model and kind (see aggregate in runModelDiscovery.ts).
const flagKey = (flag: { modelId: string; kind: string }): string => `${flag.modelId} ${flag.kind}`;

// A flag names every source that priced its model, in registration order, so equal keys mean
// comparable prices.
const pricedByKey = (flag: ComparableFlag): string => [flag.modelId, ...flag.sources].join(' ');

type ComparableFlag = Pick<PriceFlag, 'modelId' | 'proposed' | 'sources'>;
type FlagsByKey = Map<string, ComparableFlag[]>;

const groupFlags = (flags: readonly ComparableFlag[], keyOf: (flag: ComparableFlag) => string): FlagsByKey => {
  const groups: FlagsByKey = new Map();
  for (const flag of flags) groups.set(keyOf(flag), [...(groups.get(keyOf(flag)) ?? []), flag]);
  return groups;
};

const byModel = (flag: ComparableFlag): string => flag.modelId;

const samePrice = (a: PriceFlag['proposed'], b: PriceFlag['proposed']): boolean =>
  a.inputPerMTok === b.inputPerMTok && a.outputPerMTok === b.outputPerMTok;

const proposesSame = (earlier: readonly ComparableFlag[] | undefined, flag: ComparableFlag): boolean =>
  earlier?.some(({ proposed }) => samePrice(proposed, flag.proposed)) ?? false;

/**
 * What earlier runs flagged, and what the pageless ones among them counted. The run document does
 * not store which flags were new, so the pageless runs are replayed, oldest first.
 */
function replayPageless({ baseline, pagelessSince, pagelessBefore }: PriceFlagHistory) {
  const seen = new Set<string>();
  /** By model and sources, from the newest run that has the pair. */
  const latest: FlagsByKey = new Map();
  /** By model: the price last counted since the baseline. */
  const counted: FlagsByKey = new Map();
  /** Counted since the baseline from past the cap, so with no price to compare. */
  const countedById = new Set<string>();
  const inBaseline = groupFlags(baseline?.priceFlags ?? [], byModel);

  const isNew = (flag: ComparableFlag): boolean => {
    if (!seen.has(flag.modelId)) return true;
    if (proposesSame(counted.get(flag.modelId) ?? inBaseline.get(flag.modelId), flag)) return false;
    const before = latest.get(pricedByKey(flag));
    return before !== undefined && !proposesSame(before, flag);
  };
  const remember = (run: IModelDiscoveryRun) => {
    for (const [key, flags] of groupFlags(run.priceFlags ?? [], pricedByKey)) latest.set(key, flags);
    for (const modelId of flaggedModels([run])) seen.add(modelId);
  };

  for (const run of [...pagelessBefore].reverse()) remember(run);
  if (baseline) remember(baseline);
  for (const run of [...pagelessSince].reverse()) {
    const stored = run.priceFlags ?? [];
    for (const [modelId, flags] of groupFlags(stored.filter(isNew), byModel)) counted.set(modelId, flags);
    for (const modelId of flaggedModels([run])) {
      if (!seen.has(modelId) && !counted.has(modelId)) countedById.add(modelId);
    }
    remember(run);
  }
  return { isNew, counted, countedById };
}

/**
 * The flags that are new since the last full run. With no usable earlier run, all of them.
 *
 * - A full run compares model, kind and proposed price with the baseline, so a flag that clears and
 *   later returns is counted again. A changed `current`, `sources` or `detail` is not new: it
 *   restates the same proposal. Nor is a price that a pageless run since the baseline has counted;
 *   the kind is ignored there, since an outage can change it.
 * - A run without a pricing page counts a model not flagged before, and a price that differs from
 *   the last one the same sources gave. A flagged model priced by other sources than before is not
 *   counted, because losing or regaining a page moves the price by itself; the next full run
 *   settles it. Nor is a flag that clears and returns at the same price, since an outage can hide
 *   a flag.
 * - An incomplete run counts nothing; the next full one compares against the same baseline.
 */
export function newPriceFlags(flags: readonly PriceFlag[], run: RunCoverage, history: PriceFlagHistory): PriceFlag[] {
  const coverage = flagCoverage(run);
  if (coverage === 'none') return [];

  const { isNew, counted, countedById } = replayPageless(history);
  if (coverage === 'models') return flags.filter(isNew);

  const { baseline } = history;
  const inBaseline = flaggedModels(baseline ? [baseline] : []);
  const known = new Map((baseline?.priceFlags ?? []).map(flag => [flagKey(flag), flag.proposed] as const));
  const truncated = baseline !== undefined && isTruncated(baseline);
  return flags.filter(flag => {
    const since = counted.get(flag.modelId);
    if (proposesSame(since, flag)) return false;
    // The same sources moved on from the counted price, so this is a change even back to the baseline's.
    if (since?.some(earlier => pricedByKey(earlier) === pricedByKey(flag))) return true;
    const before = known.get(flagKey(flag));
    if (before) return !samePrice(before, flag.proposed);
    if (inBaseline.has(flag.modelId)) return !truncated;
    return !countedById.has(flag.modelId);
  });
}
