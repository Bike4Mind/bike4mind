import {
  DATALAKE_TAG_PREFIX,
  DATALAKE_TAG_STRENGTH,
  prefixArmTagNames,
  BadRequestError,
  NotFoundError,
} from '@bike4mind/common';
import type {
  DataLakeMembershipScope,
  IDataLakeAccessGrantRepository,
  IDataLakeDocument,
  IFabFileDocument,
  IFabFileRepository,
  LakeMembershipChangeOrigin,
} from '@bike4mind/common';
import { assertLakeWritable } from './assertLakeAccess';
import { type ManageActor } from './manageRule';
import { resolveCanManageLake } from './authorizeLakeManage';
import { lakeMembershipScope } from './lakeMembershipScope';
import { lakeMemoryOwnerId } from './lakeMemoryOwnerId';
import { recordLakeMembershipChange, type LakeMembershipAuditAdapters } from './recordLakeMembershipChange';
import { storedTagNames } from '../tagService/bulkTagNames';
import {
  assertStorageOwnerTransferFits,
  reassignStorageOwner,
  type StorageOwnerTransferDb,
} from '../fabFileService/reassignStorageOwner';

/**
 * Who drove this membership write - see `LakeMembershipChangeOrigin`'s own doc comment for why
 * it cannot be inferred from the actor. Defaults to `'person'`: every membership-write entry
 * point today is an interactive door except the Drive connector sync, which passes `'connector'`
 * explicitly (see `driveLakeIngest.ts`).
 */
/** The refusal for a file the lake does not hold; callers that treat "already gone" as done match it. */
export const FILE_NOT_IN_LAKE_MESSAGE = 'File not found in this data lake';

export interface MembershipEventLinks {
  /** Recorded on the membership event: this write reverses that event. */
  undoesEventId?: string;
  /** Recorded on the membership event: this write is a side effect of that event. */
  causedByEventId?: string;
  /** A pre-minted id for the membership event, for a caller that must name it before it is written. */
  eventId?: string;
}

export interface MembershipOriginOptions extends MembershipEventLinks {
  origin?: LakeMembershipChangeOrigin;
}

export interface AddMembershipOptions extends MembershipOriginOptions {
  /**
   * The caller already quota-gated this join against the file's FINAL owner (toggleTags' batch
   * gate). Skips the per-file gate, which sees one lake at a time and so can grade an intermediate
   * owner the file only passes through.
   */
  ownerTransferPreCleared?: boolean;
}

/** The acting principal for a membership write - resolved from auth, never from the body. */
export type MembershipActor = ManageActor;

/**
 * The lake fields a membership write needs. Taking the resolved document rather than an id lets
 * a caller that already holds the lake (or resolved it by meta-tag rather than by id) reuse it
 * instead of refetching. `organizationId` feeds the org-manageable manage rung.
 */
export type MembershipLake = Pick<
  IDataLakeDocument,
  // `name` and `requiredPassageTokenTarget` are carried for the admission contract (#1680), which
  // the join path consults before a file becomes a member - not used by the writes themselves.
  | 'id'
  | 'name'
  | 'datalakeTag'
  | 'fileTagPrefix'
  | 'createdByUserId'
  | 'ownerKind'
  | 'organizationId'
  | 'requiredPassageTokenTarget'
>;

// Membership decides who a file's bytes are billed to (reassignStorageOwner), so both doors take the
// storage-owner repositories as required adapters: a caller cannot wire the tag write without them.
export type LakeSourceShredDb = {
  memoryLedger: {
    markSourceShredded(kind: 'lake', principalId: string, ownerUserId: string, source: string): Promise<number>;
  };
};

interface RemoveMembershipAdapters extends LakeMembershipAuditAdapters {
  db: LakeMembershipAuditAdapters['db'] &
    LakeSourceShredDb &
    StorageOwnerTransferDb & {
      fabFiles: Pick<IFabFileRepository, 'findById' | 'pullTagsByFabFileId'>;
      // Optional: absent -> manage falls back to createdByUserId + org rung (see loadActiveLakeGrants).
      dataLakeAccessGrants?: Pick<IDataLakeAccessGrantRepository, 'listByLake'>;
    };
}

interface AddMembershipAdapters extends LakeMembershipAuditAdapters {
  db: LakeMembershipAuditAdapters['db'] &
    StorageOwnerTransferDb & {
      fabFiles: Pick<IFabFileRepository, 'findById' | 'pushTagReturningPriorState'>;
      dataLakeAccessGrants?: Pick<IDataLakeAccessGrantRepository, 'listByLake'>;
    };
}

/** The file fields a membership signal is read from - always the persisted document. */
export type SignalSourceFile = Pick<IFabFileDocument, 'userId' | 'tags'>;

export interface LakeMembershipSignals {
  /** True when the file matches this lake through either arm of `buildDataLakeMembershipFilter`. */
  inLake: boolean;
  /**
   * The exact stored names to `$pull` to clear every signal this lake holds on the file: its
   * meta-tag (listed whether present or not - an absent name is a no-op pull) plus the prefix-arm
   * tags, minus anything in the reserved `datalake:` namespace, which would evict the file from
   * OTHER lakes.
   */
  tagsToPull: string[];
  /**
   * The prefix-arm tags this lake holds on the file, with their stored strengths - `tagsToPull`
   * minus the lake's own meta-tag. This is what a restore (#2248) pushes back so a removed member
   * regains its real folder grouping instead of a placeholder; see `removeFileFromDataLake`.
   *
   * Legitimately EMPTY for a meta-tag-only member (a lake admin added a stranger's file - see
   * `ownsFile` below) and for any file the lake's creator does not own. Neither case means "no
   * removal": both are ordinary populations this restore must still cover.
   */
  contentTags: { name: string; strength: number }[];
}

/**
 * Which of this lake's membership signals a file carries, and what to strip to clear them.
 *
 * The prefix arm is anchored to the LAKE'S CREATOR owning the file, matching
 * `buildDataLakeMembershipFilter`'s own ownership conjunct: both ids must be present AND equal, so
 * a file with no owner does not fall through as a match, and a file admitted only by the meta-tag
 * (an admin added a stranger's file) does not have unrelated same-prefix tags stripped by a write
 * the read arm never admitted it to. `prefixArmTagNames` itself drops an empty/reserved-namespace
 * prefix, matching what the read arm's query would.
 *
 * This is also why #1040 (a prefix-only file reached through a share or a group looked listed but
 * unremovable) cannot happen: the same anchor excludes such a file from the single-lake browse
 * (buildDataLakeMembershipFilter) too, so it is never listed in the first place. See the #1040
 * tests in lakeMembership.test.ts and FabFileModel.dataLakeLifecycle.test.ts.
 *
 * Shared by the single-file removal door and the purge sweep's orphan cleanup, so the question
 * "what does this lake hold on this file" has exactly one answer.
 */
export const lakeMembershipSignals = (
  lake: MembershipLake,
  file: SignalSourceFile | null | undefined
): LakeMembershipSignals => {
  const tags = file?.tags ?? [];
  const tagNames = tags.map(t => t.name).filter((name): name is string => typeof name === 'string');
  const ownsFile = !!file?.userId && file.userId === lake.createdByUserId;
  const prefixedTags = ownsFile ? prefixArmTagNames(tagNames, lake.fileTagPrefix) : [];
  const contentTagNames = prefixedTags.filter(name => !name.startsWith(DATALAKE_TAG_PREFIX));
  return {
    inLake: !!file && (tagNames.includes(lake.datalakeTag) || prefixedTags.length > 0),
    tagsToPull: [lake.datalakeTag, ...contentTagNames],
    contentTags: contentTagNames.map(name => ({
      name,
      strength: tags.find(t => t.name === name)?.strength ?? 0,
    })),
  };
};

/**
 * True when a file matches a lake's membership scope through either arm of
 * `buildDataLakeMembershipFilter` (`@bike4mind/database`) - the boolean, in-memory mirror of that
 * Mongo predicate, keyed on the SAME `DataLakeMembershipScope` type it takes so a caller cannot
 * accidentally build the scope by hand and drift from it.
 *
 * Built on `prefixArmTagNames`, not on `lakeMembershipSignals`: the latter is itself built on the
 * former and additionally computes which tags to pull, so calling it here for a boolean would name
 * a hop away from the real primitive. Both should stay adjacent, not one delegating to the other.
 *
 * Used by `retrieve_knowledge_content`'s direct-fetch path so a prefix-only member search can now
 * surface (#2243) is also openable, rather than returned by search and then denied.
 */
export const satisfiesMembershipScope = (
  scope: DataLakeMembershipScope,
  file: SignalSourceFile | null | undefined
): boolean => {
  if (!file) return false;
  const tagNames = (file.tags ?? []).map(t => t.name).filter((name): name is string => typeof name === 'string');
  if (tagNames.includes(scope.datalakeTag)) return true;
  // A REGISTRY lake's prefix arm carries no ownership conjunct - its prefix is compile-time config,
  // not user input - so it matches on the tag alone. Mirrors buildDataLakeMembershipFilter's
  // `scope.kind === 'registry'` branch; `prefixArmTagNames` applies the same reserved/empty-prefix
  // drop that branch sits behind.
  if (scope.kind === 'registry') return prefixArmTagNames(tagNames, scope.fileTagPrefix).length > 0;
  // Fails closed to the meta arm alone when there is no creator to anchor the prefix arm to. That
  // decision now lives in `effectiveTagPrefixArm`, which buildDataLakeMembershipFilter defers to
  // rather than testing the creator itself.
  if (!scope.creatorUserId || file.userId !== scope.creatorUserId) return false;
  return prefixArmTagNames(tagNames, scope.fileTagPrefix).length > 0;
};

/**
 * The membership half of `removeFileFromDataLake`, without the stats recompute: clears EVERY
 * signal the read path honors - the lake's `datalake:` meta-tag and any tag carrying the lake's
 * `fileTagPrefix` - in one atomic write. The rationale for clearing both, for the ownership
 * conjunct on the prefix arm, and for leaving the file and its chunks alone lives on the
 * exported `removeFileFromDataLake`; read that first.
 *
 * Split out so a batch caller can remove several files and recompute the lake's stats ONCE at
 * the end instead of re-running the aggregate per file. A caller that skips the recompute owns
 * running it: until it does, `fileCount`/`totalSizeBytes` are stale.
 *
 * Returns the pulled `contentTags` (widened from `void` for #2248) so a caller with an Undo
 * affordance can capture what a restore should push back; a caller that ignores the return value
 * keeps compiling. See `removeFileFromDataLake` for the one caller that acts on it.
 */
export const removeFileFromLake = async (
  actor: MembershipActor,
  lake: MembershipLake,
  fabFileId: string,
  { db, logger }: RemoveMembershipAdapters,
  { origin = 'person', undoesEventId, causedByEventId, eventId }: MembershipOriginOptions = {}
): Promise<{ contentTags: { name: string; strength: number }[] }> => {
  if (!(await resolveCanManageLake(lake, actor, { db }))) {
    throw new BadRequestError('You do not have permission to remove files from this data lake');
  }
  // A fallback lake has no document to hold membership, so there is nothing to remove from.
  assertLakeWritable(lake);

  const file = await db.fabFiles.findById(fabFileId);
  // Ownership on the prefix arm is anchored to the LAKE'S CREATOR, not the acting admin; see
  // `lakeMembershipSignals`. Other lake readers (the aggregate browse, semantic search, chat KB
  // tools) still match the prefix within the VIEWER's own access - that is ownership of the file,
  // not membership in this lake, and unaffected by this write.
  const { inLake, tagsToPull, contentTags } = lakeMembershipSignals(lake, file);
  if (!file || !inLake) {
    if (file) await db.memoryLedger.markSourceShredded('lake', lake.datalakeTag, lakeMemoryOwnerId(lake), file.id);
    // LOAD-BEARING for #2248's restore door: this refusal is the entire reason a removal record
    // (see removeFileFromDataLake) can never be minted for a file this lake never held - there is
    // no way to bootstrap one, since the only paths that make a file `inLake` in the first place
    // are the ownership-gated cold-add or the per-file-ACL-gated toggleTags. If this refusal is
    // ever softened (e.g. to make a retry "quietly" tolerate a non-member), the restore path's
    // absent ownership test becomes an unbounded add door. Do not soften it without re-deriving
    // that authorization from scratch.
    // Restamps so a by-id remove retry repairs a post-pull reassign throw (rolled back on transactional
    // routes); costs a findById + findByDatalakeTags per expected NotFound in finalizePrefixArmLeaves.
    if (file) await reassignStorageOwner(file.id, db);
    throw new NotFoundError(FILE_NOT_IN_LAKE_MESSAGE);
  }

  // One atomic $pull for both signals. Two writes would leave a window - and on a crash, a
  // permanent state - where the meta-tag is gone but a prefixed tag still matches this lake.
  const pulled = await db.fabFiles.pullTagsByFabFileId(file.id, tagsToPull);
  await db.memoryLedger.markSourceShredded('lake', lake.datalakeTag, lakeMemoryOwnerId(lake), file.id);
  // Recorded AFTER the write lands, matching the auto-activate config event: the membership
  // change is the artifact, and it has already happened by the time this runs.
  //
  // Gated on the ATOMIC write's own count, not on the `inLake` read above, which is the mirror of
  // `addFileToLake`'s `inserted > 0`. Two concurrent removals both read the file as a member; the
  // first pull clears the tags and the second matches nothing, and recording off the read would
  // append two `removed` events for one transition - a permanent claim that the file left twice.
  if (pulled > 0) {
    await recordLakeMembershipChange(
      { actor, lake, fabFileId: file.id, action: 'removed', origin, undoesEventId, causedByEventId, eventId },
      { db, logger }
    );
  }
  // Unconditional, unlike the event above: the losing half of two concurrent removals has already
  // pulled the tags and would otherwise never recompute the owner. A throw here is repaired only by a retry
  // that targets this file id again (the refusal above restamps); a connector or toggle retry does not.
  await reassignStorageOwner(file.id, db);
  return { contentTags };
};

/**
 * Add a file to a lake by stamping the lake's canonical meta-tag, atomically and idempotently -
 * a file already in the lake is left exactly as it is.
 *
 * Deliberately NOT the mirror image of the removal: removal clears the lake's prefixed content
 * tags too, and this does not restore them. Those tags are assigned when a file is ingested into
 * the lake and cannot be reconstructed from the lake plus the file, so a file removed and then
 * re-added is a member again but has lost its folder grouping within the lake.
 *
 * Writes `lake.datalakeTag` from the document rather than whatever the caller spelled, so a
 * mixed-case meta-tag from a request body cannot create a second, non-matching membership tag.
 * Stats are the caller's job here as well; see `removeFileFromLake`.
 */
export const addFileToLake = async (
  actor: MembershipActor,
  lake: MembershipLake,
  fabFileId: string,
  { db, logger }: AddMembershipAdapters,
  {
    origin = 'person',
    ownerTransferPreCleared = false,
    undoesEventId,
    causedByEventId,
    eventId,
  }: AddMembershipOptions = {}
): Promise<void> => {
  if (!(await resolveCanManageLake(lake, actor, { db }))) {
    throw new BadRequestError('You do not have permission to add files to this data lake');
  }
  assertLakeWritable(lake);

  // Gated before the push so a join refused for quota writes nothing, even outside a transaction.
  // Check-then-write, so concurrent joins can overflow a pool, as concurrent uploads can. A pending,
  // uncharged file moves no bytes and is not gated; its later upload charge lands on the new owner.
  const file = ownerTransferPreCleared ? null : await db.fabFiles.findById(fabFileId);
  if (file) {
    await assertStorageOwnerTransferFits(file, [...storedTagNames(file), lake.datalakeTag], db);
  }

  const priorState = await db.fabFiles.pushTagReturningPriorState(fabFileId, lake.datalakeTag, DATALAKE_TAG_STRENGTH);
  // Idempotent by construction (the push is filtered on the name being absent), so a no-op re-add
  // of an existing member records nothing - matching `recordLakeConfigChange`'s own "no real
  // change, no row" rule.
  //
  // The event is gated on MEMBERSHIP, not on the insert: stamping the meta-tag is not the same
  // fact as joining the lake. A creator-owned file carrying a tag under `fileTagPrefix` already
  // matches through the prefix arm, so filling in its missing meta-tag changes nothing a reader
  // of this log cares about, and a row for it would claim a transition that never happened. The
  // pre-image is the document the WINNING write saw, so the answer cannot be raced - which a
  // separate read of the file, or the insert count alone, both would be.
  if (priorState && !satisfiesMembershipScope(lakeMembershipScope(lake), priorState)) {
    await recordLakeMembershipChange(
      { actor, lake, fabFileId, action: 'added', origin, undoesEventId, causedByEventId, eventId },
      { db, logger }
    );
  }
  // After the event, so a reassign that throws cannot lose it (a retry sees a null pre-image). And
  // unconditional: `priorState === null` is also the state an add-door retry finds. A toggle retry
  // removes instead, so that door relies on its route's transaction to undo the push.
  await reassignStorageOwner(fabFileId, db);
};
