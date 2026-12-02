import { isFieldGroup, type IModelCatalogRepository, type IModelCatalogRow } from '@bike4mind/common';
import { resolveCatalogRecords } from '@bike4mind/llm-adapters';
import omit from 'lodash/omit.js';
import { sightedThisRun } from './absence';
import { DISCOVERY_CONTRIBUTOR } from './catalogWrite';
import { ABSENCE_NOTE_PREFIX } from './lifecyclePlan';
import type { DiscoveryLogger } from './types';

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

/**
 * The recovery for one model's discovery row in force, or null when the deprecation it claims is not
 * the absence protocol's alone. `history` is the model's rows (historyForModel); `seedLifecycle` is
 * what its seed rows in force resolve to.
 *
 * Absence-only means the newest graduation row set the status and dates the row in force claims, and
 * no discovery lifecycle claim since then differed. Later discovery rows restate a lifecycle they
 * inherit under their own note (claimedGroups), so the note on the row in force proves nothing. A
 * source that deprecated the model for its own reason moved the status or a date (both only move
 * toward sunset), and one that still reports a sunset this run applies it again over the recovered
 * row. Seed and operator rows are left alone, so their deprecations stand.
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
  const graduated = claimedLifecycle(graduation);
  if (!sameSunset(graduated, held)) return null;
  const since = discovery.slice(0, at).map(claimedLifecycle);
  if (since.some(claim => claim !== undefined && !sameSunset(claim, graduated))) return null;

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
 * Every model a provider listed this run whose deprecation in force is the absence protocol's alone.
 * Only a sighted model whose discovery row in force claims `deprecated` costs a history read; a read
 * that fails leaves that model for the next run.
 */
export async function findAbsenceRecoveries(
  inForce: readonly IModelCatalogRow[],
  sightedModelIds: ReadonlySet<string>,
  catalog: Pick<IModelCatalogRepository, 'historyForModel'>,
  logger: DiscoveryLogger
): Promise<AbsenceRecovery[]> {
  const candidates = inForce.filter(
    row =>
      row.source === 'discovery' &&
      claimedLifecycle(row)?.status === 'deprecated' &&
      sightedThisRun(row.modelId, row.patch.backend, sightedModelIds)
  );
  if (candidates.length === 0) return [];

  const candidateIds = new Set(candidates.map(row => row.modelId));
  const seed = resolveCatalogRecords(
    inForce.filter(row => candidateIds.has(row.modelId) && row.source !== 'discovery' && row.source !== 'operator')
  );
  const planned = await Promise.all(
    candidates.map(async row => {
      try {
        const history = await catalog.historyForModel(row.modelId);
        return planAbsenceRecovery(row, history, seed.get(row.modelId)?.record.lifecycle);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.warn(`[model-discovery] ${row.modelId} history read failed; absence recovery waits a run: ${reason}`);
        return null;
      }
    })
  );
  return planned.filter((recovery): recovery is AbsenceRecovery => recovery !== null);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether two lifecycle blocks agree on the status and dates, the parts that hide a model. */
function sameSunset(a: unknown, b: unknown): boolean {
  if (!isRecord(a) || !isRecord(b)) return false;
  return (
    a.status === b.status &&
    (a.deprecationDate ?? null) === (b.deprecationDate ?? null) &&
    (a.retirementDate ?? null) === (b.retirementDate ?? null)
  );
}

function claimedLifecycle(row: IModelCatalogRow | undefined): Record<string, unknown> | undefined {
  if (!row?.ownedGroups.includes('lifecycle')) return undefined;
  return isRecord(row.patch.lifecycle) ? row.patch.lifecycle : undefined;
}
