import type {
  IDataLakeAccessGrantRepository,
  DataLakeMembershipScope,
  IFabFileDocument,
  IDataLakeCorpusActionRepository,
  IDataLakeFindingRepository,
  IDataLakeProposalRepository,
  IDataLakeResearchConfigRepository,
  IDataLakeResearchRunRepository,
  ILakeMembershipDecisionRepository,
  ILakeConfigSnapshotRepository,
  ILakeConfigUndoClaimRepository,
  ILakeDigestSubscriptionRepository,
  ILakeSkippedFileRepository,
  IDataLakeRepository,
  IDataLakeBatchRepository,
  IFabFileRepository,
  IFabFileChunkRepository,
} from '@bike4mind/common';
import { isLegalHoldError, isModerationEvidenceHold } from '@bike4mind/common';
import { BadRequestError } from '@bike4mind/utils';
import { type ManageActor } from './manageRule';
import { loadActiveLakeGrants, resolveCanManageLake } from './authorizeLakeManage';
import { lakeMembershipScope, registryMembershipScope } from './lakeMembershipScope';
import { resolveLakeTeardownScope } from './lakeTeardownScope';
import { lakeMembershipSignals, satisfiesMembershipScope } from './lakeMembership';
import { loadPrefixArmCandidateLakes } from './prefixArmMembership';
import { lakeMemoryOwnerId } from './lakeMemoryOwnerId';
import { registryCandidateLakes } from './registryCandidateLakes';
import { warnOnPrefixCollision } from './tagPrefixCollision';
import { strictIndexRemove, type RetrievalIndexPort } from './ports';
import { reassignStorageOwner, type StorageOwnerTransferDb } from '../fabFileService/reassignStorageOwner';

interface CleanupDeletedDataLakeAdapters {
  purgeClaimId?: string;
  // Optional for existing callers of the published service. Queue consumers must supply both adapters.
  beginPurge?: () => Promise<boolean>;
  deleteFileAndChunks?: (id: string) => Promise<void>;
  // StorageOwnerTransferDb: a spared survivor leaving an org lake moves its bytes to its next owner.
  db: StorageOwnerTransferDb & {
    dataLakes: Pick<IDataLakeRepository, 'findById' | 'delete' | 'find'>;
    dataLakeAccessGrants: Pick<IDataLakeAccessGrantRepository, 'listByLake' | 'removeAllForLake'>;
    /**
     * Optional: the acquisition queue (#1671). Absent -> no sweep, so a host that never wired the
     * queue is unaffected. Its rows are lake-scoped and unreviewable once the lake is gone.
     */
    dataLakeProposals?: Pick<IDataLakeProposalRepository, 'deleteForLake'>;
    /**
     * Optional for the same reason as `dataLakeProposals`: the membership-repair decisions (#2245)
     * are lake-scoped, and a host that never wired the repair has no rows to sweep.
     */
    lakeMembershipDecisions?: Pick<ILakeMembershipDecisionRepository, 'deleteForLake'>;
    /** Optional like the rows above: the not-ingested list is lake-scoped, see ILakeSkippedFile. */
    lakeSkippedFiles?: Pick<ILakeSkippedFileRepository, 'deleteForLake'>;
    /** Optional like the rows above: undo snapshots hold full config values, a feed address among them. */
    lakeConfigSnapshots?: Pick<ILakeConfigSnapshotRepository, 'deleteForLake'>;
    /** Optional like the rows above: the undo claims are lake-scoped ids with no user data. */
    lakeConfigUndoClaims?: Pick<ILakeConfigUndoClaimRepository, 'deleteForLake'>;
    /** Optional like the rows above: digest subscriptions are keyed on the lake id and mean nothing once it is gone. */
    lakeDigestSubscriptions?: Pick<ILakeDigestSubscriptionRepository, 'deleteAllForLake'>;
    /**
     * Optional for the same reason again: research configs and their run history (#1682) are
     * lake-scoped, and a host that never wired the producer has no rows to sweep.
     */
    dataLakeResearchConfigs?: Pick<IDataLakeResearchConfigRepository, 'deleteForLake'>;
    dataLakeResearchRuns?: Pick<IDataLakeResearchRunRepository, 'deleteForLake'>;
    /**
     * Optional for the same reason again: the detected-findings rows (#3039) exist only where
     * detection has run. BOTH sweeps are needed and they are not the same sweep: `deleteForLake`
     * drops this lake's own rows, while `deleteForPurgedDocuments` drops every OTHER lake's rows
     * that quote a document step 2 destroys globally (a file can carry two lakes' meta-tags).
     * The batched form, not the single-id one: this door sweeps a whole lake, inside a fan-out
     * already chunked for the Lambda budget.
     */
    dataLakeFindings?: Pick<IDataLakeFindingRepository, 'deleteForLake' | 'deleteForPurgedDocuments'>;
    /**
     * The curator corpus-action trail (#3046). ONE sweep, not two: unlike the findings above, a
     * row here quotes no prose, so a purged document creates no retention obligation and the
     * record of what a human did survives its subject. See the repository interface.
     */
    dataLakeCorpusActions?: Pick<IDataLakeCorpusActionRepository, 'deleteForLake'>;
    batches: Pick<IDataLakeBatchRepository, 'find' | 'delete'>;
    fabFiles: Pick<
      IFabFileRepository,
      | 'findIdsByDataLakeTag'
      | 'findTeardownIdsByDataLakeTag'
      | 'hardDeleteOneById'
      | 'findAllByIds'
      | 'pullTagsByFabFileId'
    > &
      Required<Pick<IFabFileRepository, 'findStorageKeysByIds'>>;
    fabFileChunks: Pick<IFabFileChunkRepository, 'deleteManyByFabFileId' | 'clearRetrievalIndexConfirmedByFabFileIds'>;
  };
  retrievalIndex?: RetrievalIndexPort;
  /**
   * Crypto-shred the lake's memory profile (#1440): destroy the `{ kind: 'lake' }` principal's DEK and
   * mark its ledger shredded. Injected because the ledger/keyring live in the app layer. Optional so a
   * host that never wired lake memory is unaffected; when present it runs BEFORE the file sweep, and a
   * failure aborts (retries) rather than orphaning an unreadable-but-undeletable ledger + DEK behind the
   * deleted lake.
   */
  shredMemory?: (args: { datalakeTag: string; ownerUserId: string }) => Promise<void>;
  /**
   * Release the Drive connection feeding this lake (revoke the org credential at Google, hard-delete
   * the row) so the folder claim does not outlive the lake. Injected because the revoke needs crypto
   * helpers the app layer owns; see releaseDriveConnectionForLake. Optional so a host without the
   * integration is unaffected. A failure aborts (and a DLQ retry re-runs it) rather than leaving a
   * folder no org can ever re-claim - the row's driveFolderId is globally unique and, once the lake
   * is gone, no product surface can reach the connection to release it.
   */
  releaseDriveConnection?: (args: { dataLakeId: string }) => Promise<void>;
  /**
   * Release the GitHub repository connection feeding this lake (uninstall the App when it was the
   * installation's last binding, hard-delete the row). Same reason as releaseDriveConnection: the
   * row's repositoryId is globally unique and unreachable once the lake is gone. See
   * releaseGitHubLakeConnectionForLake.
   */
  releaseGitHubConnection?: (args: { dataLakeId: string }) => Promise<void>;
  logger?: { warn: (msg: string, ...args: unknown[]) => void };
  /** Bounds peak concurrency of the per-file/per-batch deletes (background consumer sets this). */
  chunkSize?: number;
  /**
   * The object store holding each purged file's bytes. Optional for the same reason as the other
   * cascades above (dataLakeProposals, dataLakeFindings, ...): a host that never wires it is
   * unaffected structurally, but see the unwired warning below - unlike those cascades, an unwired
   * store here leaves every purged file's bytes orphaned and still billed, not merely untidy.
   */
  storage?: { delete: (path: string) => Promise<unknown> };
}

/** Default fan-out chunk size - bounds peak Mongo concurrency for a large lake's sweep. */
const DEFAULT_CLEANUP_CHUNK_SIZE = 100;

/**
 * Run `fn` over `items` in sequential slices of `size`, so peak concurrency stays bounded.
 *
 * `beforeSlice` runs once per slice, before any of its items, and a rejection aborts with that
 * whole slice untouched. It exists for work that is naturally batched (one `$in` instead of N
 * point writes) but must still HAPPEN BEFORE the per-item work it guards.
 */
async function inChunks<T>(
  items: T[],
  size: number,
  fn: (item: T) => Promise<unknown>,
  beforeSlice?: (slice: T[]) => Promise<unknown>
): Promise<void> {
  for (let i = 0; i < items.length; i += size) {
    const slice = items.slice(i, i + size);
    if (beforeSlice) await beforeSlice(slice);
    await Promise.all(slice.map(fn));
  }
}

/**
 * Phase 2 of permanent delete: the retry-safe hard-delete sweep over chunks, files,
 * batches, and the lake record. Runs in the background cleanup queue consumer (enqueued by an
 * explicit user/admin action), which is why it's idempotent - a partially-failed run leaves the
 * lake in 'purging' and a DLQ retry re-runs it without error or double-deletion (delete-by-id and
 * deleteMany are no-ops on already-purged data). Fan-outs are chunked (chunkSize) so a large lake
 * stays inside the Lambda timeout. Owner or admin only.
 *
 * Retrieval-index removal runs first and strictly, so a throw there costs no progress. See
 * `strictIndexRemove` in ports.ts for that posture and what it does not cover. The per-file storage
 * delete can abort the sweep too, but not at zero cost: other files in the same slice may already be
 * gone. What it guarantees is narrower - a file whose object was not removed keeps its row.
 *
 * Deliberately touches no owner's storage QUOTA: every file this sweep hard-deletes was already
 * soft-deleted by `deleteDataLake`, which debits each owner's `currentStorageSize` at that point.
 * `deleteDataLake`'s terminal settle is the only write that puts a lake INTO 'deleted' (a purge
 * accepted from there can bounce it back via `releasePurgingToDeleted` if the enqueue fails, but
 * that never re-touches file state or storage, so the debit this sweep relies on already happened
 * whichever door it re-enters through). Debiting again here would double-count. This is a
 * different question from whether the underlying storage OBJECTS get deleted, which is what the
 * optional `storage` adapter below is for - the quota accounting and the bytes it accounts for are
 * settled by two different steps, at two different times.
 */
export const cleanupDeletedDataLake = async (
  actor: ManageActor,
  dataLakeId: string,
  {
    db,
    beginPurge,
    purgeClaimId,
    deleteFileAndChunks,
    retrievalIndex,
    shredMemory,
    releaseDriveConnection,
    releaseGitHubConnection,
    logger,
    chunkSize = DEFAULT_CLEANUP_CHUNK_SIZE,
    storage,
  }: CleanupDeletedDataLakeAdapters
): Promise<void> => {
  const existing = await db.dataLakes.findById(dataLakeId);
  if (!existing) {
    // Already gone - idempotent success.
    return;
  }
  const validResumeClaim = purgeClaimId === undefined || (typeof purgeClaimId === 'string' && purgeClaimId.length > 0);
  const resumesStartedGeneration =
    beginPurge && validResumeClaim && existing.purgeStartedAt && existing.purgeClaimId === purgeClaimId;
  // A started generation may have removed its own grants; its atomic claim still gates every retry.
  if (!resumesStartedGeneration && !(await resolveCanManageLake(existing, actor, { db }))) {
    throw new BadRequestError('You do not have permission to clean up this data lake');
  }
  // 'purging' is the normal arrival state since #1744 - the route claims it at accept time, before
  // this message is enqueued. 'deleted' stays valid for two reasons, and BOTH are load-bearing:
  // messages enqueued before that change are still in flight, and a DLQ replay of a sweep that was
  // released back to 'deleted' must run rather than fail on arrival. Narrowing this to one value
  // would make the admin replay path (api/admin/dlq/replay.ts, which serves this queue - see
  // dlqRegistry) decorative, and DLQ replay is the whole recovery story for a stuck purge.
  if (existing.status !== 'purging' && existing.status !== 'deleted') {
    throw new BadRequestError('Data lake must be soft-deleted before cleanup');
  }

  if (beginPurge && !(await beginPurge())) {
    throw new BadRequestError('Cleanup generation no longer owns this data lake');
  }

  await warnOnPrefixCollision(db, existing, logger);
  const scope = lakeMembershipScope(existing);
  // The same owner-and-no-other-lake rule phase 1 swept under (softDeleteByDataLakeTag), and only
  // rows already soft-deleted: a file phase 1 kept live stays live even if the rule now differs
  // (its other lake let it go, or the owner changed). Every live member is let go in step 2b.
  // Not bounded by restore's stamp: an owner's member they deleted on their own does not outlive
  // the lake.
  const teardown = await resolveLakeTeardownScope(existing, await loadActiveLakeGrants(existing, { db }), { db });
  const fileIds = await db.fabFiles.findTeardownIdsByDataLakeTag(scope, teardown);

  // 1. Retrieval index first, and strict: a throw here must cost no progress (see ports.ts).
  await strictIndexRemove(retrievalIndex, { scope, fabFileIds: fileIds }, db.fabFileChunks, logger);

  // 1b. Crypto-shred the lake's memory profile (#1440) BEFORE deleting the lake record - otherwise the
  // `{ kind: 'lake' }` ledger and its DEK would survive the delete, unreadable but also undeletable
  // (the memory API 400s on `lake`), leaving facts extracted from a deleted lake alive forever. A throw
  // here aborts the sweep so a DLQ retry re-runs it (shred is idempotent: destroyDek then markShredded).
  if (shredMemory && existing.datalakeTag && existing.createdByUserId) {
    await shredMemory({ datalakeTag: existing.datalakeTag, ownerUserId: lakeMemoryOwnerId(existing) });
  }

  // 1c. Release the lake's Drive connection BEFORE the file sweep, so the re-sync poll cannot claim
  // it mid-purge and start re-creating the very files being deleted. It also has to happen here at
  // all: the row's Drive folder id is globally unique, and the only surface that can release a
  // connection resolves it through its lake - so a row that survives step 5 makes that folder
  // permanently unconnectable, credential included. Unlike the disconnect route, which refuses
  // while an ingest holds a `syncing` claim, a purge cannot 409 and wait: a run already in flight
  // reads the connection once and keeps walking its in-memory copy until it ends.
  if (releaseDriveConnection) {
    await releaseDriveConnection({ dataLakeId });
  }
  // The GitHub repository claim, for the same reason (see 1c).
  if (releaseGitHubConnection) {
    await releaseGitHubConnection({ dataLakeId });
  }

  // 2. Hard-delete exactly the ids resolved above, NOT by re-running the membership predicate.
  // Re-resolving would also destroy anything that became a member since - a file the creator
  // tagged mid-sweep - leaving its chunks behind and its index entry unrequested. It survives
  // this run instead, which is the recoverable direction.
  //
  // Production retains each row until its final chunk batch commits, keeping unfinished files resolvable.
  // The fallback preserves the published service contract; it does not provide that recovery guarantee.
  // The findings sweep is GLOBAL (`deleteForPurgedDocuments`), not lake-scoped. These rows are
  // about to be destroyed everywhere, but a file can carry two lakes' meta-tags - there is no
  // exclusivity check on `addFileToLake`, and the membership filter's arms have no "no other
  // lake's tag" conjunct - so a sibling lake's finding would otherwise be left quoting a 240-char
  // excerpt of a document that no longer exists, unresolvable and never re-detectable. Step 4f's
  // `deleteForLake` cannot reach it: that row belongs to the lake that is NOT being deleted.
  //
  // BEFORE the slice's rows go, which is the whole ordering contract. The reverse order strands
  // findings permanently on an interruption - once a row is gone its id is no longer resolvable by
  // `findIdsByDataLakeTag`, so a DLQ retry can never name it again. This way an interruption only
  // costs findings that are still re-detectable from documents that still exist.
  //
  // Batched per slice rather than per id - unlike the row/chunk pairing below, which must stay
  // per id (#2583). One `$in` on the same multikey index replaces `chunkSize` point deletes inside
  // a fan-out that is chunked for the Lambda budget in the first place. It is equally replay-safe
  // (the sweep is idempotent and independent of row existence) and marginally MORE atomic: a
  // rejected batch leaves its whole slice's rows present, so the replay re-resolves every one of
  // them, where the per-id form could die with half the slice already destroyed.
  //
  // The port is optional (a host that never ran detection has no rows), and `?.` means an unwired
  // host destroys documents with no sweep, no error and no symptom - indistinguishable from a lake
  // that genuinely had no findings. Say so ONCE per teardown rather than per file: a large lake
  // would otherwise emit one line per document for a single wiring fact.
  if (!db.dataLakeFindings && fileIds.length > 0) {
    logger?.warn('[dataLake] lake teardown is destroying documents with no findings repo wired', {
      dataLakeId,
      fileCount: fileIds.length,
    });
  }
  // Same unwired-port shape as the findings warning above, but this gap is a cost leak, not
  // tidiness: every object below survives, orphaned and still billed, with nothing left afterwards
  // that names it (the row about to be hard-deleted was the only pointer to it).
  if (!storage && fileIds.length > 0) {
    logger?.warn(
      '[dataLake] lake teardown is destroying documents with no storage adapter wired - their stored objects will be orphaned',
      {
        dataLakeId,
        fileCount: fileIds.length,
      }
    );
  }
  const isStorageKey = (path: unknown): path is string => typeof path === 'string' && path.length > 0;
  // Keyed per slice, loaded in `beforeSlice`. Not `findById`: every id here is a soft-deleted row,
  // which the soft-delete plugin hides from it, so it would return null and delete nothing.
  let storageKeysById = new Map<
    string,
    { filePath?: string; versions?: { filePath?: string }[]; moderationStatus?: string; blockReason?: string }
  >();
  await inChunks(
    fileIds,
    chunkSize,
    async id => {
      // An evidence-held file keeps its bytes: the row delete below is refused for it anyway, so
      // deleting first would leave a held row over objects that are gone (same rule as
      // fabFileService/deleteStoredObjects.ts).
      const file = storageKeysById.get(id);
      if (file && isModerationEvidenceHold(file)) {
        logger?.warn('[dataLake] keeping the stored objects of a blocked file (legal hold)', { fabFileId: id });
        // Keep the whole snapshot together even if moderation clears before the row delete.
        return;
      } else if (storage) {
        // EVERY stored key, not just the current one - an AI-edited file's earlier revisions each sit
        // under their own object key (see purgeDataLakeDocument.ts, the single-document sibling this
        // mirrors). Deliberately UNCAUGHT: a throw here aborts the sweep before this row goes, so the
        // id stays resolvable by findIdsByDataLakeTag on a DLQ retry instead of the row being
        // hard-deleted over an object that was never removed.
        const currentKey = isStorageKey(file?.filePath) ? file.filePath : null;
        const versionKeys = Array.from(
          new Set((file?.versions ?? []).map(version => version?.filePath).filter(isStorageKey))
        ).filter(path => path !== currentKey);
        for (const path of versionKeys) {
          await storage.delete(path);
        }
        if (currentKey) {
          await storage.delete(currentKey);
        }
      }
      // Legal-hold errors are permanent; re-throwing would DLQ-loop forever. Skip and log.
      // The catch wraps both branches: the production worker injects deleteFileAndChunks
      // (see dataLakeCleanup.ts), and that path also throws on a blocked file.
      // All other errors are treated as transient and re-thrown for DLQ retry (see comment above).
      try {
        if (deleteFileAndChunks) {
          await deleteFileAndChunks(id);
        } else {
          await db.fabFiles.hardDeleteOneById(id);
          await db.fabFileChunks.deleteManyByFabFileId(id);
        }
      } catch (err) {
        if (isLegalHoldError(err)) {
          logger?.warn('[dataLake] skipping blocked file in sweep (legal hold)', { fabFileId: id });
          return;
        }
        throw err;
      }
    },
    async slice => {
      const rows = await db.fabFiles.findStorageKeysByIds(slice);
      storageKeysById = new Map(rows.map(row => [row.id, row]));
      await db.dataLakeFindings?.deleteForPurgedDocuments(slice);
    }
  );

  // 2b. Whatever the predicate STILL names was spared: a member owned by someone else or held by
  // another lake, or a joiner that arrived mid-sweep. Sparing it is only half a decision: step 5
  // deletes the lake, so its prefix tag would outlive the lake it points at. A later lake claiming
  // the same prefix then adopts it silently, because the create-time collision guard
  // (`findCollidingPrefixLakes`) only compares against lakes that still exist. Clearing this lake's
  // independent signals off the survivor makes the sparing durable. A legacy prefix signal
  // another lake still needs is retained so cleanup does not evict the file from that lake.
  //
  // Runs BEFORE the lake record goes, so a throw here aborts with the lake still in 'purging' (the
  // status the accept claimed - NOT 'deleted', so it is not restorable here) and a DLQ retry
  // re-runs the whole sweep and reaches the survivor here again.
  const survivors = await db.fabFiles.findIdsByDataLakeTag(scope);
  let survivorFilesById = new Map<string, IFabFileDocument>();
  let survivorMembershipScopes: DataLakeMembershipScope[] = [];
  await inChunks(
    survivors,
    chunkSize,
    async id => {
      const file = survivorFilesById.get(id);
      const { inLake, tagsToPull } = lakeMembershipSignals(existing, file);
      if (!file || !inLake) return;
      // Legacy overlapping prefixes can be another lake's only signal. Keep those exact names,
      // but always remove the deleted lake's own meta-tag and its independent prefix signals.
      const independentTags = tagsToPull.filter(
        name =>
          name === existing.datalakeTag ||
          !survivorMembershipScopes.some(other =>
            satisfiesMembershipScope(other, { userId: file.userId, tags: file.tags?.filter(tag => tag.name === name) })
          )
      );
      // The helper re-reads live state and skips tombstones. Call it on both sides of the pull
      // even for a tombstone snapshot: a concurrent restore may make this a charged live file.
      await reassignStorageOwner(file.id, db);
      await db.fabFiles.pullTagsByFabFileId(file.id, independentTags);
      await reassignStorageOwner(file.id, db);
    },
    async ids => {
      const files = await db.fabFiles.findAllByIds(ids, { includeDeleted: true });
      survivorFilesById = new Map(files.map(file => [file.id, file]));
      // Survivors may belong to someone other than the teardown owners. Resolve their own
      // candidate lakes, including restorable deleted lakes, once per bounded slice.
      const candidates = await loadPrefixArmCandidateLakes(
        files.map(file => file.userId),
        { db }
      );
      survivorMembershipScopes = [
        ...candidates.filter(lake => lake.id !== existing.id && lake.fileTagPrefix).map(lakeMembershipScope),
        ...registryCandidateLakes()
          .filter(lake => lake.fileTagPrefix)
          .map(registryMembershipScope),
      ];
    }
  );

  // 4. Delete the lake's batches (chunked, same rationale as the chunk sweep above).
  const batches = await db.batches.find({ dataLakeId });
  await inChunks(batches, chunkSize, b => db.batches.delete(b.id));

  // 4b. Cascade-remove the lake's access grants so the purge leaves none orphaned (the grant model
  // has no TTL/FK, so this is the only sweep). Idempotent: removeAllForLake is a no-op once the rows
  // are gone, so a DLQ retry is safe. Runs before the lake record delete for the same
  // recoverable-on-failure ordering as the rest of the sweep.
  await db.dataLakeAccessGrants.removeAllForLake(dataLakeId);

  // 4c. Cascade-drop the lake's acquisition proposals for the same reason: a proposal outliving its
  // lake is unreviewable by anyone, and its tombstones guard a source identity that no longer has a
  // destination. Idempotent, so a DLQ retry is safe.
  await db.dataLakeProposals?.deleteForLake(dataLakeId);

  // 4d. And the membership-repair decisions (#2245), for the same reason once more: a ruling about a
  // duplicated name in a lake that no longer exists is unreadable by every surface and guards
  // nothing. Idempotent.
  await db.lakeMembershipDecisions?.deleteForLake(dataLakeId);

  // 4e. And the research configs plus their run history (#1682). A config targets a lake that no
  // longer exists, so it could only ever fail; a run row's only reader is a proposal's `runId`, and
  // those went with 4c. Idempotent.
  await db.dataLakeResearchConfigs?.deleteForLake(dataLakeId);
  await db.dataLakeResearchRuns?.deleteForLake(dataLakeId);

  // 4f. And the detected findings (#3039). A finding names documents that 4a already hard-deleted,
  // so nobody could act on it, and its excerpts would outlive the corpus they were quoted from -
  // the one consequence here that is a data-retention question rather than a tidiness one.
  // Idempotent.
  await db.dataLakeFindings?.deleteForLake(dataLakeId);

  // 4g. And this lake's curator corpus-action trail (#3046). Scoped to the lake, with no
  // per-document sweep: the rows carry ids, a file name and a curator's note rather than document
  // prose, so unlike 4f this is tidiness, not retention. Idempotent.
  await db.dataLakeCorpusActions?.deleteForLake(dataLakeId);

  // 4h. And the not-ingested list: names and paths of source files the lake never held. Idempotent.
  await db.lakeSkippedFiles?.deleteForLake(dataLakeId);

  // 4i. And the config undo snapshots: full values, a private feed address among them, that must
  // not outlive the lake. Idempotent.
  await db.lakeConfigSnapshots?.deleteForLake(dataLakeId);

  // 4j. And the undo claims, which have no use once the lake's History is gone. Idempotent.
  await db.lakeConfigUndoClaims?.deleteForLake(dataLakeId);

  // 4k. And the digest subscriptions, so no email names a lake that no longer exists. Idempotent.
  await db.lakeDigestSubscriptions?.deleteAllForLake(dataLakeId);

  // 5. Delete the lake record last, so a mid-sweep failure leaves it recoverable/re-runnable.
  await db.dataLakes.delete(dataLakeId);
};
