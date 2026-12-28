import type { DiscoveryRunHost, IModelDiscoveryRun } from '@bike4mind/common';
import type { PriceFlag } from './types';

/**
 * Whether a run's flags cover every source, so they can be compared with another run's.
 *
 * Status alone is not enough: a run that stood aside for recently fetched sources is 'ok' but
 * priced models from only what was left. A missing source both drops flags and changes the kind
 * of the ones that stay (two mirrors disagreeing becomes one mirror alone).
 */
export function isPriceFlagComparable(run: Pick<IModelDiscoveryRun, 'status' | 'skippedSources'>): boolean {
  return run.status === 'ok' && !run.skippedSources?.some(skip => skip.reason === 'recently-fetched');
}

export function priceFlagBaseline(
  runsNewestFirst: readonly IModelDiscoveryRun[],
  host: DiscoveryRunHost
): IModelDiscoveryRun | undefined {
  return runsNewestFirst.find(run => run.host === host && run.priceFlags !== undefined && isPriceFlagComparable(run));
}

// A run raises at most one flag per model and kind (see aggregate in runModelDiscovery.ts).
const flagKey = (flag: { modelId: string; kind: string }): string => `${flag.modelId} ${flag.kind}`;

/**
 * The flags the baseline run did not raise at the same proposed price. With no baseline, all of them.
 *
 * A changed `current`, `sources` or `detail` is not new: it restates the same proposal.
 */
export function newPriceFlags(flags: readonly PriceFlag[], baseline: IModelDiscoveryRun | undefined): PriceFlag[] {
  const known = new Map((baseline?.priceFlags ?? []).map(flag => [flagKey(flag), flag.proposed] as const));
  // Stored flags are capped but `changes.flagged` is not, so past the cap the model id is all there is to match on.
  const truncated = baseline?.detailTotals?.priceFlags !== undefined;
  const flaggedModels = new Set(truncated ? baseline?.changes?.flagged : []);

  return flags.filter(flag => {
    const before = known.get(flagKey(flag));
    if (!before) return !flaggedModels.has(flag.modelId);
    return before.inputPerMTok !== flag.proposed.inputPerMTok || before.outputPerMTok !== flag.proposed.outputPerMTok;
  });
}
