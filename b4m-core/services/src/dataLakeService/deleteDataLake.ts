import type {
  IDataLakeAccessGrantRepository,
  IDataLakeDocument,
  IDataLakeRepository,
  IDataLakeBatchRepository,
  IFabFileRepository,
  IFabFileChunkRepository,
  IOrganizationRepository,
  IUserRepository,
} from '@bike4mind/common';
import { BadRequestError, NotFoundError } from '@bike4mind/utils';
import { canManageLake, type ManageActor } from './manageRule';
import { isPlatformLake } from './assertLakeAccess';
import { loadActiveLakeGrants } from './authorizeLakeManage';
import { lakeConfigWriteStamp } from './lakeConfigWriteStamp';
import { diffLakeConfig } from './diffLakeConfig';
import { recordLakeConfigChange, type LakeConfigAuditAdapters } from './recordLakeConfigChange';
import { recordLakeMembershipChange, type LakeMembershipAuditAdapters } from './recordLakeMembershipChange';
import { lakeMembershipScope } from './lakeMembershipScope';
import { resolveLakeTeardownScope } from './lakeTeardownScope';
import { warnOnPrefixCollision } from './tagPrefixCollision';
import {
  bestEffortIndexRemove,
  bestEffortSetConnectionEnabled,
  bestEffortAdjustOwnerStorage,
  groupStorageDeltaByOwner,
  type RetrievalIndexPort,
  type ConnectionEnablePort,
} from './ports';

interface DeleteDataLakeAdapters extends LakeConfigAuditAdapters, LakeMembershipAuditAdapters {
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
        'findById' | 'settleLifecycleStatus' | 'find' | 'claimFilesDeletedAt' | 'claimDeleting'
      >;
      dataLakeAccessGrants: Pick<IDataLakeAccessGrantRepository, 'listByLake'>;
      batches: Pick<IDataLakeBatchRepository, 'findActiveByDataLakeId' | 'markTerminalIfActive'>;
      fabFiles: Pick<
        IFabFileRepository,
        'softDeleteByDataLakeTag' | 'findTeardownIdsByDataLakeTag' | 'unarchiveByDataLakeTag'
      >;
      // REQUIRED, not optional: `retrievalIndex` is itself optional (a host without self-host
      // OpenSearch wires neither), but a host that DOES wire `retrievalIndex` must wire this half
      // too, or an archive/unarchive cycle leaves a stale confirm no later step ever clears (see
      // bestEffortIndexRemove's docblock). Making it optional here let all three doors go unwired
      // silently and compile clean; this turns a missing door into a compile error instead.
      fabFileChunks: Pick<IFabFileChunkRepository, 'clearRetrievalIndexConfirmedByFabFileIds'>;
      // REQUIRED for the same reason as the rest of this list: a route that forgot to wire it would
      // silently keep every soft-deleted file's bytes counted against its owner's storage quota
      // forever, correctable only via the admin recalculate-storage endpoint.
      users: Pick<IUserRepository, 'incrementCurrentStorage'>;
      organizations: Pick<IOrganizationRepository, 'incrementCurrentStorage'>;
    };
  retrievalIndex?: RetrievalIndexPort;
  /** Disable the lake's Drive connection so the hourly poll stops enqueueing it. See ports.ts. */
  disableDriveConnection?: ConnectionEnablePort;
  /** Disable the lake's GitHub connection so a re-sync or redelivery stops ingesting. See ports.ts. */
  disableGitHubConnection?: ConnectionEnablePort;
  logger?: { warn: (msg: string, ...args: unknown[]) => void };
}

/**
 * Phase 1 of permanent delete: cancels in-flight batches, soft-deletes the lake's
 * files under one recorded stamp (`filesDeletedAt`, so restore can reverse this batch
 * and nothing else), best-effort removes them from the retrieval index, and marks the
 * lake 'deleted' (still recoverable - shown in a deleted view). The destructive purge
 * is a separate, explicit phase 2 (cleanupDeletedDataLake). Owner or admin only.
 */
export const deleteDataLake = async (
  actor: ManageActor,
  dataLakeId: string,
  { db, retrievalIndex, disableDriveConnection, disableGitHubConnection, logger }: DeleteDataLakeAdapters
): Promise<IDataLakeDocument> => {
  const existing = await db.dataLakes.findById(dataLakeId);
  if (!existing) {
    throw new NotFoundError('Data lake not found');
  }
  // Loaded once and reused for the audit event's manage rung: the gate and the recorded rung must
  // agree on one grant set, not two reads that could disagree.
  const grants = await loadActiveLakeGrants(existing, { db });
  // A curator passes canManageLake, but a platform lake is pulled by an admin only.
  if (!canManageLake(existing, actor, grants) || (isPlatformLake(existing) && !actor.isAdmin)) {
    throw new BadRequestError('You do not have permission to delete this data lake');
  }
  // Only short-circuit on the terminal state. A lake stuck in transitional 'deleting'
  // from a crashed prior attempt must be able to re-run; the phase-1 side effects
  // (cancel batches, soft-delete files, best-effort index removal) are idempotent.
  // Idempotent for the SEQUENTIAL retry this admits, which is the only case it argues.
  // Two teardowns overlapping in time is a different question, and what answers it is
  // where claimDeleting sits relative to the stamp block - see the note there.
  if (existing.status === 'deleted') {
    return existing;
  }

  // 'purging' is refused rather than short-circuited, and refused rather than fallen through.
  // Falling through would re-run phase 1 on a lake whose hard delete is already accepted, and its
  // closing `status: 'deleted'` write would silently un-purge it - the sweep's guard would then
  // throw and the consumer would swallow the purge (#1744). Returning the lake unchanged would
  // avoid that but report SUCCESS for a soft-delete that did not happen, which the client renders
  // as `Data lake deleted (recoverable)` over an irreversible purge. Same answer as archive, for
  // the same reason: deleting a lake whose purge is accepted is a caller error, not a no-op.
  if (existing.status === 'purging') {
    throw new BadRequestError('This data lake is being permanently deleted and can no longer be deleted');
  }

  // A restore or unarchive already in flight wins, and this teardown is refused rather than run on
  // top of it. Before this, phase 1 tore down a 'restoring' lake anyway and the in-flight restore's
  // terminal 'active' write landed last, leaving a lake that reads live but holds only soft-deleted
  // files and appears in no deleted list, so nothing could recover it.
  if (existing.status === 'restoring' || existing.status === 'unarchiving') {
    throw new BadRequestError('This data lake is being restored and cannot be deleted right now');
  }

  // Quiesce in-flight batches before teardown.
  const activeBatches = await db.batches.findActiveByDataLakeId(dataLakeId);
  await Promise.all(activeBatches.map(b => db.batches.markTerminalIfActive(b.id, 'cancelled')));

  // The stamp this teardown keys its batch to, recorded on the lake so restore can un-delete these
  // rows and only these rows. Claimed set-if-unset and swept with whatever comes BACK, so a re-run
  // after a crash and a concurrent second teardown both fold into the first attempt's batch rather
  // than recording a mark no row carries.
  //
  // Skipped for one case: a lake already sitting in 'deleting' with no mark, which means a teardown
  // that started before this field existed. Its rows carry a stamp nothing recorded, so leaving the
  // mark unset keeps restore unbounded (the old behavior) instead of bounding it to a stamp those
  // rows do not have, which would strand them deleted.
  let stamp: Date | undefined;
  const preMarkSweepInFlight = existing.status === 'deleting' && !existing.filesDeletedAt;
  if (!preMarkSweepInFlight) {
    stamp = (await db.dataLakes.claimFilesDeletedAt(dataLakeId, new Date())) ?? undefined;
    // No stamp came back: the claim lost AND the fallback read found none either, so a restore
    // cleared it between the two round trips. The sweep still runs, just unmarked, and this one
    // lake's restore goes back to reversing unbounded. It fails open, but not silently - without
    // this line the only symptom is a restore that over-restores months later.
    if (!stamp) {
      logger?.warn('[dataLakes] teardown recorded no stamp; this lake will restore unbounded', { dataLakeId });
    }
  }

  // Conditional on the states the guards above admitted, never a blind $set: those guards ran
  // against a document read several round trips ago, so an archive, restore or second teardown
  // landing in that gap must make this LOSE rather than be overwritten by it.
  //
  // Its POSITION is load-bearing, and deliberately not hoisted above the stamp block even though
  // claiming earlier would buy a cleaner loss (no cancelled batches, no spent `filesDeletedAt`).
  // `preMarkSweepInFlight` derives "an earlier unstamped sweep is already running" from
  // `status === 'deleting'`, which is only sound while the status write cannot precede the stamp.
  // Hoist this and a concurrent second teardown reads `{ status: 'deleting', filesDeletedAt: unset }`,
  // takes the pre-mark branch, and sweeps every row under `softDeleteByDataLakeTag`'s own fallback
  // `new Date()` - an orphan mark no lake names. `undeleteByDataLakeTag` matches `deletedAt` by exact
  // equality against the lake's stamp, so restore then recovers none of them and its unconditional
  // settle spends the only stamp: unrecoverable without DB surgery. Claiming here instead keeps
  // 'deleting' implying the stamp is in force, so the second entrant folds onto the first's stamp
  // through `claimFilesDeletedAt`'s set-if-unset read-back.
  const entered = await db.dataLakes.claimDeleting(dataLakeId);
  if (!entered) {
    throw new BadRequestError('This data lake changed status mid-request and can no longer be deleted');
  }

  await warnOnPrefixCollision(db, existing, logger);
  const scope = lakeMembershipScope(existing);
  // Only the effective owner's files that no other lake holds are taken down. Every other member
  // stays live in its owner's library with its tags intact, so a restore finds the lake whole and
  // the purge (cleanupDeletedDataLake) lets it leave instead of destroying it.
  const teardown = await resolveLakeTeardownScope(existing, grants, { db });
  const swept = await db.fabFiles.softDeleteByDataLakeTag(scope, teardown, stamp);
  // After archive -> delete a kept member still carries this lake's archive stamp. Restore only
  // un-archives the rows it undeletes and the purge only pulls tags, so nothing later would clear
  // it. Stamp-bound only, so a file archived on its own or by another lake is left alone.
  if (existing.filesArchivedAt) {
    await db.fabFiles.unarchiveByDataLakeTag(scope, existing.filesArchivedAt);
  }
  // Every swept file leaves every lake read, which is a membership departure no per-file delete
  // door saw. Without it the restore side's `added` rows stand alone and a reader replaying the
  // log has those files never having left. Recorded off the ids the sweep itself stamped, so a
  // file some other door deleted in the same moment is not claimed twice, and recorded HERE rather
  // than after the settle below: the soft delete has already landed, and the steps in between can
  // throw.
  for (const { id: fabFileId } of swept) {
    const leave = { actor, lake: existing, fabFileId, action: 'removed' as const, origin: 'person' as const };
    await recordLakeMembershipChange(leave, { db, logger });
  }
  // Grouped by owner, not the lake's creator: a swept file may belong to any contributor (see
  // groupStorageDeltaByOwner). Off the same swept set as the membership log above, so a re-run
  // after a crash only debits files THIS attempt actually took out of the counted set.
  await bestEffortAdjustOwnerStorage(db, groupStorageDeltaByOwner(swept, -1), logger);
  // Not softDeleteByDataLakeTag's return: it reports only the files this call flipped, so a re-run
  // after a crashed attempt would hand the index an empty set. findTeardownIdsByDataLakeTag stays
  // stable across re-runs, and leaves out the members kept live above: index removal is per file,
  // not per lake, so removing them would drop them from every other lake's retrieval too.
  await bestEffortIndexRemove(
    retrievalIndex,
    scope,
    () => db.fabFiles.findTeardownIdsByDataLakeTag(scope, teardown),
    logger,
    db.fabFileChunks
  );

  // Terminal transition only, and conditional on the 'deleting' claimed above - see the note on
  // archiveDataLake's settle step for why a plain write here lets the loser of an archive-vs-delete
  // interleaving stamp its status over the winner's file state.
  const updated = await db.dataLakes.settleLifecycleStatus(dataLakeId, 'deleting', {
    status: 'deleted',
    ...lakeConfigWriteStamp(actor),
  });
  if (!updated) {
    const current = await db.dataLakes.findById(dataLakeId);
    if (!current) {
      throw new NotFoundError('Data lake not found after delete');
    }
    throw new BadRequestError(
      `This data lake moved to '${current.status}' while it was being deleted; its files were soft-deleted but the delete did not complete`
    );
  }
  // Stops the hourly poll from enqueueing this lake again - best-effort, see ports.ts.
  await bestEffortSetConnectionEnabled(disableDriveConnection, dataLakeId, 'Drive', logger);
  await bestEffortSetConnectionEnabled(disableGitHubConnection, dataLakeId, 'GitHub', logger);
  await recordLakeConfigChange(
    {
      actor,
      lake: existing,
      grants,
      action: 'delete',
      // Diffed against THIS write's own fields, never against `updated`: `BaseModel.update` is a
      // `findOneAndUpdate` returning the merged document, so a concurrent writer's `$set` landing in
      // the gap would be recorded under this caller's principal and rung. Same reasoning, and the
      // same fix, as `updateDataLake` - see its note. The field set here is fixed and small, so the
      // projection is exact rather than reconstructed.
      changes: diffLakeConfig(existing, { ...existing, status: 'deleted' }),
    },
    { db, logger }
  );
  return updated;
};
