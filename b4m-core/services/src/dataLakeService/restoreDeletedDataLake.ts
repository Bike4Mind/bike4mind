import type {
  IAdminSettingsRepository,
  IDataLakeAccessGrantRepository,
  IDataLakeRepository,
  IFabFileRepository,
  IOrganizationRepository,
  IUserRepository,
} from '@bike4mind/common';
import { BadRequestError, NotFoundError } from '@bike4mind/utils';
import { canManageLake, type ManageActor } from './manageRule';
import { loadActiveLakeGrants } from './authorizeLakeManage';
import { isPlatformLake } from './assertLakeAccess';
import { lakeConfigWriteStamp } from './lakeConfigWriteStamp';
import { diffLakeConfig } from './diffLakeConfig';
import { recordLakeConfigChange, type LakeConfigAuditAdapters } from './recordLakeConfigChange';
import { recordLakeMembershipChange, type LakeMembershipAuditAdapters } from './recordLakeMembershipChange';
import { recomputeLakeStats } from './recomputeLakeStats';
import { lakeMembershipScope } from './lakeMembershipScope';
import { assertLakeCountWithinCap } from './assertLakeCountWithinCap';
import type { UnarchiveResult } from './unarchiveDataLake';
import {
  bestEffortSetConnectionEnabled,
  bestEffortAdjustOwnerStorage,
  groupStorageDeltaByOwner,
  type ConnectionEnablePort,
} from './ports';

interface RestoreDeletedDataLakeAdapters extends LakeConfigAuditAdapters, LakeMembershipAuditAdapters {
  // The event repo is REQUIRED here, unlike the optional shape LakeConfigAuditAdapters carries
  // for recomputeLakeStats: every caller of this service is an API route (there is exactly one
  // per service), so nothing is spared by making it optional and a route that forgot to wire it
  // would go dark silently - the one failure mode an audit must not have. Required here turns
  // that into a compile error.
  db: LakeConfigAuditAdapters['db'] &
    LakeMembershipAuditAdapters['db'] & {
      lakeConfigChangeEvents: NonNullable<LakeConfigAuditAdapters['db']['lakeConfigChangeEvents']>;
      dataLakes: Pick<
        IDataLakeRepository,
        | 'findById'
        | 'settleLifecycleStatus'
        | 'setStats'
        | 'activateIfDraft'
        | 'claimRestoring'
        | 'countCountedCreatedBy'
      >;
      adminSettings: Pick<IAdminSettingsRepository, 'findBySettingNames' | 'findAll'>;
      dataLakeAccessGrants: Pick<IDataLakeAccessGrantRepository, 'listByLake'>;
      fabFiles: Pick<
        IFabFileRepository,
        'findDeletedByDataLakeTag' | 'findByContentHashesInDataLake' | 'undeleteByDataLakeTag' | 'computeDataLakeStats'
      >;
      // REQUIRED, same reasoning as lakeConfigChangeEvents above: a route that forgot to wire it
      // would silently leave a restored file's bytes uncounted against its owner's storage quota,
      // correctable only via the admin recalculate-storage endpoint.
      users: Pick<IUserRepository, 'incrementCurrentStorage'>;
      organizations: Pick<IOrganizationRepository, 'incrementCurrentStorage'>;
    };
  /** Re-enable the lake's Drive connection, reversing archive/delete's disable. See ports.ts. */
  enableDriveConnection?: ConnectionEnablePort;
  /** Re-enable the lake's GitHub connection, reversing archive/delete's disable. See ports.ts. */
  enableGitHubConnection?: ConnectionEnablePort;
}

/**
 * Recovers a soft-deleted (phase-1) data lake back to active, with a dedup pass: if a
 * file was re-uploaded while the lake was deleted, the live copy wins and the deleted
 * duplicate is left discarded (not un-deleted). Owner or admin only. Mirrors
 * unarchiveDataLake but on the deletedAt axis. Only valid from the 'deleted' state.
 *
 * Scoped to the batch phase 1 actually deleted, via the stamp it recorded in `filesDeletedAt`: a
 * member the creator deleted on their own - before the teardown or while the lake sat deleted -
 * carries a different stamp and stays deleted. A lake torn down before that field existed has no
 * mark and restores unbounded, which is the old behavior and errs toward a file reappearing.
 *
 * Also clears `archivedAt` on the restored batch, bounded by `filesArchivedAt`: the common UI route
 * is active -> archive -> delete, so without this an archive->delete->restore lake comes back
 * active but with its files still archived and invisible. A lake carrying no `filesArchivedAt` -
 * a direct active -> delete (the lifecycle 'delete' action has no archived-status precondition),
 * or one archived before that field existed - gets a no-op here and keeps `archivedAt` untouched,
 * the pre-existing, known behavior.
 */
export const restoreDeletedDataLake = async (
  actor: ManageActor,
  dataLakeId: string,
  { db, enableDriveConnection, enableGitHubConnection, logger }: RestoreDeletedDataLakeAdapters
): Promise<UnarchiveResult> => {
  const existing = await db.dataLakes.findById(dataLakeId);
  if (!existing) {
    throw new NotFoundError('Data lake not found');
  }
  // Loaded once and reused for the audit event's manage rung: the gate and the recorded rung must
  // agree on one grant set, not two reads that could disagree.
  const grants = await loadActiveLakeGrants(existing, { db });
  if (!canManageLake(existing, actor, grants) || (isPlatformLake(existing) && !actor.isAdmin)) {
    throw new BadRequestError('You do not have permission to restore this data lake');
  }
  // 'purging' gets its own refusal, ahead of the general status check, because the generic message
  // would read as a transient state problem when it is in fact permanent: the purge has been
  // accepted and its sweep is irreversible (#1744). Before this, restore accepted any 'deleted'
  // lake including one already purge-accepted, and SUCCEEDED - either abandoning the purge (the
  // sweep's guard threw and the consumer swallowed it) or being silently undone by it.
  if (existing.status === 'purging') {
    throw new BadRequestError('This data lake is being permanently deleted and can no longer be restored');
  }
  // Allow re-entry from the transitional 'restoring' state so a crashed prior attempt
  // can be retried (the dedup + undelete + recompute below are idempotent).
  if (existing.status !== 'deleted' && existing.status !== 'restoring') {
    throw new BadRequestError(`Cannot restore a data lake in '${existing.status}' status`);
  }
  // A 'deleted' lake is outside the per-user lake count, so bringing one back is a create as far
  // as the cap is concerned. Counted against the creator, like createDataLake. A 'restoring' lake
  // already counts, so a retried restore is not re-checked.
  if (existing.status === 'deleted') {
    await assertLakeCountWithinCap(db, existing.createdByUserId);
  }

  // Conditional on the statuses the guard above admitted, NOT a blind $set: the check ran against a
  // document read moments ago, so a purge accepted in that gap must make this LOSE rather than be
  // overwritten. Losing here means the same refusal the guard would have given - see claimPurging.
  const entered = await db.dataLakes.claimRestoring(dataLakeId);
  if (!entered) {
    throw new BadRequestError('This data lake is being permanently deleted and can no longer be restored');
  }

  // Dedup: a LIVE (non-deleted, non-archived) file with the same hash means it was
  // re-uploaded while the lake was deleted - keep the live copy, leave the deleted
  // duplicate discarded (excluded from the un-delete).
  const scope = lakeMembershipScope(existing);
  // The batch phase 1 recorded. undefined for a lake torn down before the mark existed, which keeps
  // the old unbounded reversal rather than restoring nothing.
  const stampedAt = existing.filesDeletedAt ?? undefined;
  const deleted = await db.fabFiles.findDeletedByDataLakeTag(scope, stampedAt);
  const deletedHashes = deleted.map(f => f.contentHash).filter((h): h is string => !!h);

  let skippedDuplicates = 0;
  let duplicateIds: string[] = [];
  if (deletedHashes.length > 0) {
    // Meta-tag only, matching the unarchive dedup: a non-unique fileTagPrefix must not let a
    // different lake's live file decide which of this lake's rows stays discarded.
    const live = await db.fabFiles.findByContentHashesInDataLake(deletedHashes, existing.datalakeTag);
    const liveHashes = new Set(live.map(f => f.contentHash));
    duplicateIds = deleted.filter(f => f.contentHash && liveHashes.has(f.contentHash)).map(f => f.id);
    skippedDuplicates = duplicateIds.length;
  }

  // The batch this lake's own archive recorded, if any. undefined for a lake with no mark
  // (archived before the field existed, or never archived), which leaves archivedAt untouched.
  const archiveStampToClear = existing.filesArchivedAt ?? undefined;
  const restored = await db.fabFiles.undeleteByDataLakeTag(scope, duplicateIds, stampedAt, archiveStampToClear);
  const restoredCount = restored.length;

  // A restore puts these files back inside every lake read, which is a membership JOIN that no
  // add door recorded - the delete side logged a `removed` for each of them, so without this a
  // reader replaying the log has them still gone. Ids, not the pre-read batch: each row moved
  // under its own conditional write, so two restores re-entering 'restoring' concurrently split
  // the batch rather than both claiming all of it. Best-effort, like every other membership
  // recorder - the undelete has already landed by the time this runs.
  for (const { id: fabFileId } of restored) {
    await recordLakeMembershipChange(
      { actor, lake: existing, fabFileId, action: 'added', origin: 'person' },
      { db, logger }
    );
  }
  // Grouped by owner, not the lake's creator - see groupStorageDeltaByOwner. Off the same restored
  // set as the membership log above, so a re-run after a crash only credits files THIS attempt
  // actually put back in the counted set.
  await bestEffortAdjustOwnerStorage(db, groupStorageDeltaByOwner(restored, 1), logger);

  // Explicit null, not undefined, which mongoose would drop and leave the spent mark in place.
  // Terminal transition only - see the note on archiveDataLake's settle step.
  const updated = await db.dataLakes.settleLifecycleStatus(dataLakeId, 'restoring', {
    status: 'active',
    filesDeletedAt: null,
    filesArchivedAt: null,
    ...lakeConfigWriteStamp(actor),
  });
  // See unarchiveDataLake's settle: a lake that MOVED is a lost settle and is reported, a lake that
  // VANISHED keeps the lenient behavior this path has always had. The move that matters here is a
  // purge accepted mid-restore - settling 'active' over it un-purges a lake whose hard delete is
  // already irreversible (#1744), which is exactly what claimPurging exists to prevent.
  if (!updated) {
    const current = await db.dataLakes.findById(dataLakeId);
    if (current) {
      throw new BadRequestError(
        `This data lake moved to '${current.status}' while it was being restored; the restore did not complete`
      );
    }
  } else {
    await recordLakeConfigChange(
      {
        actor,
        lake: existing,
        grants,
        action: 'restore',
        // Diffed against THIS write's own fields, never against `updated`: `BaseModel.update` is a
        // `findOneAndUpdate` returning the merged document, so a concurrent writer's `$set` landing in
        // the gap would be recorded under this caller's principal and rung. Same reasoning, and the
        // same fix, as `updateDataLake` - see its note. The field set here is fixed and small, so the
        // projection is exact rather than reconstructed.
        changes: diffLakeConfig(existing, {
          ...existing,
          status: 'active',
          filesDeletedAt: null,
          filesArchivedAt: null,
        }),
      },
      { db, logger }
    );
    // Reverses archive/delete's disable - best-effort, see ports.ts.
    await bestEffortSetConnectionEnabled(enableDriveConnection, dataLakeId, 'Drive', logger);
    await bestEffortSetConnectionEnabled(enableGitHubConnection, dataLakeId, 'GitHub', logger);
  }
  // Logger forwarded for parity with every other recompute call, not because an audit row is
  // expected here: this runs AFTER the status move, which puts the lake beyond activateIfDraft's
  // draft/null window, so the recompute cannot emit an auto-activate event. Passing it anyway costs
  // nothing and saves the next reader re-deriving that.
  await recomputeLakeStats(existing, { db, logger });

  return { restoredCount, skippedDuplicates };
};
