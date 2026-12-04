import {
  LIFECYCLE_SUNSET_STATUSES,
  isFieldGroup,
  limitConcurrency,
  type IModelCatalogRepository,
  type IModelCatalogRow,
} from '@bike4mind/common';
import { resolveCatalogRecords } from '@bike4mind/llm-adapters';
import omit from 'lodash/omit.js';
import { heardThisRun } from './absence';
import { ABSENCE_SOURCE, DISCOVERY_CONTRIBUTOR, reportsSunset } from './catalogWrite';
import { ABSENCE_NOTE_PREFIX, ABSENCE_RECOVERY_NOTE_PREFIX, type LifecycleSignals } from './lifecyclePlan';
import type { DiscoveryLogger } from './types';

/** History reads one run keeps in flight. */
export const ABSENCE_HISTORY_CONCURRENCY = 4;

/**
 * A model the absence protocol deprecated that a provider listed again this run. `row` is the
 * discovery row in force with its lifecycle claim put back to the one before the graduation: the run
 * plans against it, and planLifecycle appends it when the plan writes no row of its own for the model.
 */
export interface AbsenceRecovery {
  modelId: string;
  row: IModelCatalogRow;
  /** effectiveFrom of the graduation row being undone. */
  graduatedAt: Date;
}

/** What the run heard per model before it planned: provider listings and reported sunsets. */
export interface RunHearing {
  sighted: ReadonlySet<string>;
  sunsets: ReadonlySet<string>;
}

/**
 * The recovery for one model's discovery row in force, or null when the deprecation it claims is not
 * the absence protocol's alone. `history` is the model's rows (historyForModel); `seedLifecycle` is
 * what its seed rows in force resolve to.
 *
 * Absence-only is read off the lifecycle credit, not the values: catalogWrite's mergeLifecycle clamps a
 * sunset a source reports after a graduation to the graduation's status and dates, and merges in the
 * future dates of a claim that reports none, so only the credit tells them apart (planOne keeps it with
 * absence for the latter). Every discovery row since the newest graduation that claims lifecycle must
 * credit it to ABSENCE_SOURCE, except a row an earlier recovery wrote: its non-sunset claim is the
 * lifecycle it restored and is skipped, and a sunset claim there means a source reported one that run.
 * A row written before graduations credited absence names the feed it re-claimed under, so it cannot be
 * told from a vendor sunset and its deprecation stays. Seed and operator rows are never touched.
 *
 * The recovered claim is the one the discovery row before the graduation made. Where that row made
 * none, `lifecycle` is ceded back to the seed, or the seed's lifecycle is restated when ceding would
 * leave the row owning no group (an append must own one).
 */
export function planAbsenceRecovery(
  inForce: IModelCatalogRow,
  history: readonly IModelCatalogRow[],
  seedLifecycle: unknown
): AbsenceRecovery | null {
  const held = claimedLifecycle(inForce);
  if (held?.status !== 'deprecated') return null;

  const discovery = history
    .filter(row => row.source === 'discovery' && row.effectiveFrom.getTime() <= inForce.effectiveFrom.getTime())
    .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime());
  const at = discovery.findIndex(row => row.note?.includes(ABSENCE_NOTE_PREFIX));
  if (at < 0) return null;
  const graduation = discovery[at];
  if (discovery.slice(0, at).some(sourceBacked)) return null;
  // A graduation folded into a row whose own sunset a source reported carries that source's credit. A pure
  // graduation carries whatever credit the prior lifecycle had, so only a fold is judged by it.
  const folded = !graduation.note?.startsWith(ABSENCE_NOTE_PREFIX);
  const graduationCredit = lifecycleCredit(graduation);
  if (folded && graduationCredit !== undefined && graduationCredit !== ABSENCE_SOURCE) return null;

  const ceded: IModelCatalogRow = {
    ...inForce,
    patch: omit(inForce.patch, 'lifecycle'),
    ownedGroups: inForce.ownedGroups.filter(group => group !== 'lifecycle'),
    contributors: inForce.contributors?.filter(credit => credit.group !== 'lifecycle'),
  };
  const recovery = (row: IModelCatalogRow): AbsenceRecovery => ({
    modelId: inForce.modelId,
    row,
    graduatedAt: graduation.effectiveFrom,
  });

  const before = discovery[at + 1];
  const previous = before && claimedLifecycle(before);
  if (!previous && ceded.ownedGroups.some(isFieldGroup)) return recovery(ceded);
  const lifecycle = previous ?? (isRecord(seedLifecycle) ? seedLifecycle : undefined);
  if (!lifecycle) return null;
  const credit = (previous && before?.contributors?.find(entry => entry.group === 'lifecycle')) || {
    group: 'lifecycle',
    source: DISCOVERY_CONTRIBUTOR,
  };
  return recovery({
    ...ceded,
    patch: { ...ceded.patch, lifecycle },
    ownedGroups: inForce.ownedGroups,
    contributors: [...(ceded.contributors ?? []), credit],
  });
}

/**
 * Every model a provider listed this run, with no sunset the run would apply (sunsetsReported), whose
 * deprecation in force is the absence protocol's alone. Only a discovery row in force that claims `deprecated` and
 * credits it to absence (or is the graduation itself) costs a history read; a read that fails leaves
 * that model for the next run.
 */
export async function findAbsenceRecoveries(
  inForce: readonly IModelCatalogRow[],
  heard: RunHearing,
  catalog: Pick<IModelCatalogRepository, 'historyForModel'>,
  logger: DiscoveryLogger
): Promise<AbsenceRecovery[]> {
  const candidates = inForce.filter(
    row =>
      row.source === 'discovery' &&
      claimedLifecycle(row)?.status === 'deprecated' &&
      (lifecycleCredit(row) === ABSENCE_SOURCE || row.note?.includes(ABSENCE_NOTE_PREFIX) === true) &&
      heardThisRun(row.modelId, row.patch.backend, heard.sighted) &&
      !heardThisRun(row.modelId, row.patch.backend, heard.sunsets)
  );
  if (candidates.length === 0) return [];

  const candidateIds = new Set(candidates.map(row => row.modelId));
  const seed = resolveCatalogRecords(
    inForce.filter(row => candidateIds.has(row.modelId) && row.source !== 'discovery' && row.source !== 'operator')
  );
  const limit = limitConcurrency(ABSENCE_HISTORY_CONCURRENCY);
  const planned = await Promise.all(
    candidates.map(row =>
      limit(async () => {
        try {
          const history = await catalog.historyForModel(row.modelId);
          return planAbsenceRecovery(row, history, seed.get(row.modelId)?.record.lifecycle);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          logger.warn(`[model-discovery] ${row.modelId} history read failed; absence recovery waits a run: ${reason}`);
          return null;
        }
      })
    )
  );
  return planned.filter((recovery): recovery is AbsenceRecovery => recovery !== null);
}

/**
 * Models with a sunset this run's writer would apply: the typed claims and corroborated docs that
 * planLifecycleSignals leaves in its contributions. A withheld aggregator sunset or an uncorroborated
 * docs row deprecates no model that was never missed, so it keeps no relisted one hidden either.
 * `today` is the run's UTC calendar day.
 */
export function sunsetsReported(signals: Pick<LifecycleSignals, 'contributions'>, today: string): Set<string> {
  const reported = new Set<string>();
  for (const contribution of signals.contributions) {
    for (const record of contribution.records) {
      if (reportsSunset(record.patch?.lifecycle, today)) reported.add(record.modelId);
    }
  }
  return reported;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isSunset = (lifecycle: Record<string, unknown>): boolean =>
  typeof lifecycle.status === 'string' && LIFECYCLE_SUNSET_STATUSES.has(lifecycle.status);

/** Whether a discovery row written since the graduation claims a lifecycle some source reported. */
function sourceBacked(row: IModelCatalogRow): boolean {
  const claim = claimedLifecycle(row);
  if (!claim) return false;
  if (row.note?.includes(ABSENCE_RECOVERY_NOTE_PREFIX)) return isSunset(claim);
  return lifecycleCredit(row) !== ABSENCE_SOURCE;
}

function claimedLifecycle(row: IModelCatalogRow | undefined): Record<string, unknown> | undefined {
  if (!row?.ownedGroups.includes('lifecycle')) return undefined;
  return isRecord(row.patch.lifecycle) ? row.patch.lifecycle : undefined;
}

const lifecycleCredit = (row: IModelCatalogRow): string | undefined =>
  row.contributors?.find(entry => entry.group === 'lifecycle')?.source;
