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
 * - `none`: a source failed, or was skipped as recently fetched (which leaves the run 'ok').
 * - `models`: only a provider's own pricing pages were not all read. Which models are flagged
 *   still means something; the kind and price do not.
 * - `full`: every source answered.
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

const samePrice = (a: PriceFlag['proposed'], b: PriceFlag['proposed']): boolean =>
  a.inputPerMTok === b.inputPerMTok && a.outputPerMTok === b.outputPerMTok;

/**
 * The flags that are new since the last full run. With no usable earlier run, all of them. A flag
 * that clears and later returns is counted again.
 *
 * - A full run compares model, kind and proposed price with the baseline. A changed `current`,
 *   `sources` or `detail` is not new: it restates the same proposal.
 * - A model the baseline did not flag, but a run without a pricing page has since, is compared by
 *   proposed price with the run that counted it. The kind is ignored, since an outage can change it.
 * - A run without a pricing page compares by model only. A price that changed on a flagged model
 *   is left to the next full run.
 * - An incomplete run counts nothing; the next full one compares against the same baseline.
 */
export function newPriceFlags(flags: readonly PriceFlag[], run: RunCoverage, history: PriceFlagHistory): PriceFlag[] {
  const { baseline, pagelessSince, pagelessBefore } = history;
  const coverage = flagCoverage(run);
  if (coverage === 'none') return [];

  const inBaseline = flaggedModels(baseline ? [baseline] : []);
  const inPagelessBefore = flaggedModels(pagelessBefore);

  if (coverage === 'models') {
    const inPagelessSince = flaggedModels(pagelessSince);
    // pagelessBefore too, or a page that keeps failing would count the same models at every outage.
    return flags.filter(
      ({ modelId }) => !inBaseline.has(modelId) && !inPagelessSince.has(modelId) && !inPagelessBefore.has(modelId)
    );
  }

  const known = new Map((baseline?.priceFlags ?? []).map(flag => [flagKey(flag), flag.proposed] as const));
  const truncated = baseline !== undefined && isTruncated(baseline);
  return flags.filter(flag => {
    const before = known.get(flagKey(flag));
    if (before) return !samePrice(before, flag.proposed);
    if (inBaseline.has(flag.modelId)) return !truncated;
    // Pageless runs leave out a model seen in an earlier outage, so none of them has counted it.
    if (inPagelessBefore.has(flag.modelId)) return true;
    // Newest first, so the last match is the run that counted the model.
    const countedBy = pagelessSince.findLast(earlier => flaggedModels([earlier]).has(flag.modelId));
    if (!countedBy) return true;
    const counted = (countedBy.priceFlags ?? []).filter(({ modelId }) => modelId === flag.modelId);
    // None stored means the model is past the cap, known by id alone.
    return counted.length > 0 && !counted.some(({ proposed }) => samePrice(proposed, flag.proposed));
  });
}
