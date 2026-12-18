import type { IDataLakeResearchRunDocument, ResearchDropBucket, ResearchRunLevers } from '@bike4mind/common';
import { isResearchRunInFlight, RESEARCH_DROP_REASONS } from '@bike4mind/common';

/*
 * A research run's verdict in the reviewer's terms: the status chip and the one-line drop hint.
 * Shared by the research panel's run history and the lake page's What is new feed.
 */

/** The percent in running text: no trailing ".0". */
export const relevanceToPercentLabel = (value: number): string => `${Number((value * 100).toFixed(1))}%`;

const RUN_STATUS_COLOR = {
  queued: 'neutral',
  running: 'primary',
  completed: 'success',
  failed: 'danger',
  /** Not a stored status - see `runStateLabel`. Warning, not danger: nothing was lost, it stopped. */
  abandoned: 'warning',
} as const;

/**
 * How a run's state reads on its card. `abandoned` is not a stored status: it is a non-terminal row
 * past the stale bound, which nothing will ever settle, so reporting it as `running` would promise
 * work that is not happening. The server already ignores these rows when it counts active runs.
 */
export const runStateLabel = (run: IDataLakeResearchRunDocument): keyof typeof RUN_STATUS_COLOR =>
  run.status !== 'completed' && run.status !== 'failed' && !isResearchRunInFlight(run) ? 'abandoned' : run.status;

const LIMIT_STOP_REASONS: ReadonlySet<string> = new Set(['proposal_limit', 'cost_ceiling', 'time_budget']);

const hitLimit = (run: IDataLakeResearchRunDocument): boolean =>
  runStateLabel(run) === 'completed' && !!run.stopReason && LIMIT_STOP_REASONS.has(run.stopReason);

/** The status chip in words. A completed run that hit a limit says so; `abandoned` is a run that stopped without settling. */
export const runStatusWord = (run: IDataLakeResearchRunDocument): string => {
  const state = runStateLabel(run);
  if (state === 'abandoned') return 'Did not finish';
  if (state === 'completed') return hitLimit(run) ? 'Reached limit' : 'Finished';
  return { queued: 'Queued', running: 'Running', failed: 'Failed' }[state];
};

/** Hitting a limit is a setting working as intended, so it is not shown as the green of a full pass. */
export const runStatusColor = (
  run: IDataLakeResearchRunDocument
): (typeof RUN_STATUS_COLOR)[keyof typeof RUN_STATUS_COLOR] =>
  hitLimit(run) ? 'neutral' : RUN_STATUS_COLOR[runStateLabel(run)];

/** The panel's name for each lever a drop bucket can point at, and how to show the value the run used. */
const DROP_LEVER_NOUN: Partial<
  Record<
    keyof ResearchRunLevers,
    { label: string; value?: (levers: IDataLakeResearchRunDocument['levers']) => string; inSiteLists?: boolean }
  >
> = {
  minRelevance: { label: 'Minimum relevance', value: levers => relevanceToPercentLabel(levers.minRelevance) },
  blockedDomains: { label: 'Never use', inSiteLists: true },
  unlistedSources: {
    label: 'Sites not on any list',
    value: levers => (levers.unlistedSources === 'drop' ? 'Skip' : 'Ask me first'),
    inSiteLists: true,
  },
  itemRules: { label: 'Item rules' },
};

const DROP_HINT_VERB = { raise: 'Raise', lower: 'Lower', edit_list: 'Check' } as const;

/**
 * A drop hint is worth showing when the run proposed nothing, or when one bucket explains at least
 * half of everything the run counted. One dropped item on a healthy run is noise.
 */
export const dropHintWorthShowing = (totals: IDataLakeResearchRunDocument['totals'], topCount: number): boolean => {
  const kept = totals.proposed ?? 0;
  if (kept === 0) return true;
  let denominator = kept;
  for (const key of Object.keys(RESEARCH_DROP_REASONS) as ResearchDropBucket[]) denominator += totals[key] ?? 0;
  return topCount >= 3 && topCount * 2 >= denominator;
};

/**
 * One line for the run's largest drop bucket, naming the setting that explains it and the value the
 * run actually used. Null when nothing was dropped or the largest bucket has no setting to point at.
 */
export const runDropHintParts = (
  run: IDataLakeResearchRunDocument
): { text: string; lever: keyof ResearchRunLevers } | null => {
  // The breaker sweep counts source drops that no setting explains, and the stop line already says so.
  if (run.stopReason === 'judge_unavailable') return null;
  const { totals } = run;
  let top: ResearchDropBucket | null = null;
  let topCount = 0;
  for (const key of Object.keys(RESEARCH_DROP_REASONS) as ResearchDropBucket[]) {
    const count = totals[key] ?? 0;
    if (count > topCount) {
      top = key;
      topCount = count;
    }
  }
  if (!top || !dropHintWorthShowing(totals, topCount)) return null;
  // A run stored before the split counts both source drops in filteredBySource, so it cannot name one list.
  if (top === 'filteredBySource' && totals.unlistedDropped === undefined) return null;
  // filteredBySource also counts URLs with no usable host, which the Never list cannot explain when empty.
  if (top === 'filteredBySource' && !run.levers.blockedDomains?.length) return null;
  const { lever, direction, reason } = RESEARCH_DROP_REASONS[top];
  const noun = lever ? DROP_LEVER_NOUN[lever] : undefined;
  if (!lever || !direction || !noun) return null;
  const value = noun.value ? ` (${noun.value(run.levers)})` : '';
  const tail = direction === 'lower' ? ' to keep more' : '';
  const where = noun.inSiteLists ? 'under Which sites to use' : 'in Advanced settings';
  return { text: `${reason} ${DROP_HINT_VERB[direction]} ${noun.label}${value} ${where}${tail}.`, lever };
};
