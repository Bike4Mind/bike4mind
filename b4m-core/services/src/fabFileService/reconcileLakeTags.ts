import { DATALAKE_TAG_PREFIX, DATALAKE_TAG_STRENGTH, prefixArmTagNames } from '@bike4mind/common';
import type {
  IAdminSettingsRepository,
  IDataLakeAccessGrantRepository,
  IDataLakeRepository,
  IFabFileRepository,
  IScopedSettingsRepository,
} from '@bike4mind/common';
import { BadRequestError } from '@bike4mind/utils';
import { assertLakeWritable } from '../dataLakeService/assertLakeAccess';
import {
  assertCanWriteStaticRegistryTags,
  canManageLake,
  extractDataLakeMetaTags,
  extractStaticRegistryPrefixedTags,
  isStaticRegistryDatalakeTag,
} from '../dataLakeService/authorizeLakeWrite';
import { makeLakeGrantResolver } from '../dataLakeService/authorizeLakeManage';
import { canColdAddFileToLake } from '../dataLakeService/manageRule';
import { reconcileDataLakeFallbackTags } from '../dataLakeService/fallbackLakeTags';
import type { MembershipActor, MembershipLake } from '../dataLakeService/lakeMembership';
import { findPrefixArmChanges, loadPrefixArmCandidateLakes } from '../dataLakeService/prefixArmMembership';
import { recomputeLakeStats } from '../dataLakeService/recomputeLakeStats';
import type { LakeConfigAuditAdapters } from '../dataLakeService/recordLakeConfigChange';
import {
  recordLakeMembershipChange,
  type LakeMembershipAuditAdapters,
} from '../dataLakeService/recordLakeMembershipChange';
import { assertLakeAdmission } from '../dataLakeService/lakeAdmissionGate';

interface ReconcileLakeTagsAdapters extends LakeConfigAuditAdapters, LakeMembershipAuditAdapters {
  db: LakeConfigAuditAdapters['db'] &
    LakeMembershipAuditAdapters['db'] & {
      fabFiles: Pick<IFabFileRepository, 'findById' | 'computeDataLakeStats'>;
      dataLakes: Pick<IDataLakeRepository, 'findByDatalakeTag' | 'setStats' | 'activateIfDraft' | 'find'>;
      // Grant-aware manage gates: consult a lake's active grants so a curator / org-admin /
      // transferred owner is honored (and a superseded creator is not). Optional -> absent degrades
      // to createdByUserId + org rung (grant supersession not honored on this door then). Batched via
      // makeLakeGrantResolver so the many per-lake gates below cost one query.
      dataLakeAccessGrants?: Pick<IDataLakeAccessGrantRepository, 'listActiveByLakes'>;
      // The admission contract's lever (#1680) resolves from these. `adminSettings` is REQUIRED so a
      // caller cannot quietly opt this door out of the contract; `scopedSettings` is optional and its
      // absence just resolves the lever at its platform value.
      adminSettings: Pick<IAdminSettingsRepository, 'findAll' | 'findBySettingNames'>;
      scopedSettings?: Pick<IScopedSettingsRepository, 'findOverrides'>;
    };
  /** Forwarded to the fallback tagger's skip-path diagnostics; never fails the write on its own. */
  logger?: { warn?: (msg: string, ...args: unknown[]) => void };
  /**
   * The FILE's owner - the prefix-arm membership predicate is anchored here, NOT the acting
   * user (a shared-edit file's owner can differ from whoever is editing it). Omitted, it is
   * resolved via `db.fabFiles.findById`, so a caller that forgets to pass it does not silently
   * lose the check.
   */
  fileOwnerUserId?: string;
  /**
   * The effective target the file's EXISTING chunks were built with, for the admission contract.
   * Supplied by a caller that already holds the file (as `fileOwnerUserId` is); omitted, it falls
   * back to the document this function fetches, and absent entirely the contract PREDICTS from the
   * owner's chunk policy instead.
   */
  fileChunkedPassageTokenTarget?: number | null;
  /**
   * Throws when the caller lacks the API-key scope to write a lake's membership. The route's own
   * scope gate (`assertDataLakeTagWriteScope`) only sees the raw `tags`/`primaryTag` payload, so it
   * catches a `datalake:*` meta-tag join before this runs - but a file can also join a lake purely
   * through a `fileTagPrefix` content tag, which the route cannot recognize without the resolved
   * file owner this function anchors the prefix arm to (mirrors `toggleTags`'s identical gap and
   * fix). Called here, once, only when a prefix-arm join was actually found, so a caller that never
   * reaches a lake this way pays nothing extra. Undefined means "no API-key scope gate to run",
   * same convention as `assertDataLakeWriteScope` letting through a caller with no `apiKeyInfo`.
   */
  assertWriteScope?: () => void;
  /**
   * Drop the newly added content tags behind a refused prefix-arm join instead of throwing. For a
   * caller carrying tags forward rather than acting on a user's request (session summarization),
   * where a deterministic refusal would fail every retry of an otherwise valid write.
   */
  dropRefusedPrefixArmJoins?: boolean;
}

export interface LakeTagReconciliation {
  /**
   * The tag array to persist. Every meta-tag or prefix-arm content tag the file currently holds
   * membership through is kept here regardless of what the caller sent, so a whole-array write can
   * never drop membership out from under it.
   */
  tagsToPersist: { name: string; strength: number }[];
  /** Run AFTER the tag array is persisted. Applies any new joins, then recomputes stats. */
  commit: () => Promise<void>;
}

const isMetaTag = (name: string): boolean => name.toLowerCase().startsWith(DATALAKE_TAG_PREFIX);

/**
 * Reconcile the lake membership implied by a WHOLE-ARRAY tag replacement (the shape
 * `PUT /api/files/:id` and session summarization send) against what the file currently holds.
 *
 * A whole array is not a reliable signal of intent to leave: a client holding a copy fetched
 * before the last membership change resends it on an unrelated edit and, read literally, that
 * looks identical to "the user removed this tag." So this door can only ever JOIN a lake or
 * PRESERVE existing membership - never LEAVE one, for either mechanism (a `datalake:` meta-tag,
 * or a content tag matching a lake's `fileTagPrefix`), and for both a Mongo-backed lake and the
 * static-registry namespace (see below - no owning document, but no DB round trip is needed to
 * preserve one either). Through THIS door, the only ways to remove that membership are the
 * single-tag toggle (`POST /api/files/tags/toggle`, which never reaches this function - it calls
 * `findPrefixArmChanges` and the membership repository itself) and the dedicated
 * `DELETE /api/data-lakes/:id/files/:fileId` route, both unambiguous explicit actions with no
 * staleness window. (A user's own bulk tag-management doors - deleting or renaming a tag across
 * every file they own - are a separate, already-gated mechanism outside this door's scope; see
 * `tagService/remove.ts` and `tagService/update.ts`.)
 *
 * Preserving membership is not the same as leaving the CONTENT tags under it unprotected: an
 * actor who cannot manage a lake (no relation to it beyond a share on this one file) still gets
 * its meta-tag force-carried back, but any of that lake's content tags this write would otherwise
 * have DROPPED are force-carried too - see the `unmanagedPreservedLakes` and
 * `unmanagedDroppedPrefixNames` force-carries below. Without that, a mere file-share recipient
 * could use this whole-array door to strip another user's lake's content tags despite having no
 * rights over the lake itself. A content tag that newly makes the file a prefix-arm member is a
 * join and is gated on manage rights (see the mirror-case comment below). Adding another tag
 * under a prefix the file already satisfies, or resending one at a different strength, is not a
 * join and stays ungated, so an unmanaged "rename" (old name dropped, new name added) is only
 * half-blocked: the old tag is force-carried back, but the new one is still added alongside it.
 *
 * Because a JOIN needs no write beyond persisting the array itself (the caller's `tagsToPersist`
 * already carries the canonical meta-tag or content tag), `commit()` only ever recomputes stats -
 * there is nothing left to pull.
 *
 * A meta-tag that resolves to no lake is refused when the caller is trying to NEWLY apply it
 * (not currently held), matching the route gate; a currently-held one that resolves to no lake -
 * resent, or dropped - is let through, since neither a static-registry meta-tag's real membership
 * nor an orphaned dynamic lake's leftover string can be told apart from the array shape alone, and
 * either way the file must not become uneditable over it.
 *
 * `tagsToPersist` is also run through the fallback tagger (see `fallbackLakeTags`) before it is
 * returned, so a lake joined here without a real content tag still gets its `<prefix>uncategorized`
 * stamp, and a plain edit that happens to drop a file's last qualifying tag for a lake it remains a
 * member of gets it backfilled too. The tagger's retraction path is unreachable through this door:
 * this function never removes a lake's stamp on its own account, so there is nothing for it to
 * retract by the time it runs.
 *
 * Everything above is keyed by `datalake:*` META-TAGS. A lake a file belongs to ONLY via a
 * `fileTagPrefix` content tag - no meta-tag ever involved - is a second, independent join source
 * evaluated after the tagger runs; see the `findPrefixArmChanges` call below for that half. A
 * consequence worth stating plainly: a whole-array write can never drop a file's LAST tag under a
 * lake's prefix arm either, even if that was the caller's actual intent - the tag is force-carried
 * back in, silently, same as a meta-tag. Only the toggle and DELETE doors can end that membership.
 *
 * A THIRD concern sits ahead of all of it: `ordinaryTags` is also checked against the
 * static-registry namespace (e.g. `opti:`), which has no owning lake document at all. Only ADDING
 * a new static-registry-prefixed tag runs through `assertCanWriteStaticRegistryTags` (admin-only);
 * preserving one already held needs no such gate, and is handled by the
 * `droppedStaticRegistryNames` force-carry below, the content-tag mirror of the meta-tag preserve
 * a few lines up.
 */
export const reconcileLakeTags = async (
  actor: MembershipActor,
  fabFileId: string,
  currentTagNames: string[],
  desiredTags: { name: string; strength: number }[],
  {
    db,
    logger,
    fileOwnerUserId,
    fileChunkedPassageTokenTarget,
    assertWriteScope,
    dropRefusedPrefixArmJoins,
  }: ReconcileLakeTagsAdapters
): Promise<LakeTagReconciliation> => {
  // `primaryTag` (a separate string field on the route, gated there against `datalake:*` meta-tags
  // alongside `tags`) is deliberately absent from `ordinaryTags`: no lake read arm consults
  // `primaryTag`, so it cannot carry static-registry membership the way a `tags` entry can.
  const ordinaryTags = desiredTags.filter(tag => !isMetaTag(tag.name));
  // Gate only NEWLY-appearing static-registry tags, not ones already stored: a whole-array write
  // must not brick an unrelated edit to a file that already illegitimately carries a legacy
  // registry-prefixed tag (predating this gate). Mirrors toggleTags' equivalent gate, so the two
  // whole-array/element-level doors cannot disagree about what a "join" is.
  const newlyAppearingOrdinaryNames = ordinaryTags.map(tag => tag.name).filter(name => !currentTagNames.includes(name));
  assertCanWriteStaticRegistryTags(actor, newlyAppearingOrdinaryNames);
  const desiredKeys = new Set(extractDataLakeMetaTags(desiredTags.map(tag => tag.name)));
  const currentKeys = new Set(extractDataLakeMetaTags(currentTagNames));

  // Grant-aware manage gates below consult each lake's active grants, batched + cached across the
  // meta-tag and prefix-arm passes so the per-lake checks cost one query (see makeLakeGrantResolver).
  const grantResolver = makeLakeGrantResolver({ db });
  const canManage = (lake: MembershipLake) => canManageLake(lake, actor, grantResolver.get(lake.id));

  const joins: MembershipLake[] = [];
  const metaTagsToPersist: string[] = [];
  // Every lake whose meta-tag is preserved because the file already carries it (regardless of
  // `wanted`). The subset this actor cannot manage (`unmanagedPreservedLakes`, below) is derived
  // after the grants are primed - its content tags are then force-carried, see far below.
  const preservedMemberLakes: MembershipLake[] = [];
  // Joins whose key the file already holds in a non-canonical casing: a client resending the stale
  // tag unchanged. Not membership, so normalizing it would be a real join (see the gate below).
  const resentNonCanonicalLakes = new Set<MembershipLake>();

  for (const key of new Set([...desiredKeys, ...currentKeys])) {
    const wanted = desiredKeys.has(key);
    const lake = await db.dataLakes.findByDatalakeTag(key);

    if (!lake) {
      // Only a genuinely NEW attempt (not currently held) throws - a caller resending a
      // static-registry meta-tag it already carries must not look like an illegitimate "add"
      // just because that namespace has no owning document to look up.
      if (wanted && !currentKeys.has(key)) {
        throw new BadRequestError('You do not have permission to add files to this data lake');
      }
      // A static-registry meta-tag (e.g. `datalake:opti-knowledge`) has no owning document, so it
      // hits this branch on every write, but it is still real membership and needs no DB round
      // trip to identify - preserve it the same as a Mongo-backed lake's meta-tag, whether resent
      // or omitted. An orphaned meta-tag from a genuinely DELETED dynamic lake is the only case
      // this door still drops (resent or not - there is no registry entry to preserve it under).
      if (isStaticRegistryDatalakeTag(key)) metaTagsToPersist.push(key);
      continue;
    }

    // Membership is the CANONICAL tag, matched exactly, because that is what the read arm
    // matches. A meta-tag stored in any other casing confers nothing and is normalized away.
    const isMember = currentTagNames.includes(lake.datalakeTag);

    if (isMember) {
      // Always preserved, regardless of `wanted`: a whole-array write cannot distinguish an
      // intentional removal from a stale client's copy predating the last membership change, so
      // this door never leaves a lake on its own - see the toggle/DELETE doors for that.
      metaTagsToPersist.push(lake.datalakeTag);
      preservedMemberLakes.push(lake);
    } else if (wanted) {
      metaTagsToPersist.push(lake.datalakeTag);
      joins.push(lake);
      if (currentKeys.has(key)) resentNonCanonicalLakes.add(lake);
    }
  }

  // Prime grants for every meta-tag lake in one query, then derive the unmanaged-preserved subset
  // (its content taxonomy is protected below) and gate the joins - all grant-aware.
  await grantResolver.prime([...preservedMemberLakes, ...joins]);
  const unmanagedPreservedLakes: MembershipLake[] = preservedMemberLakes.filter(lake => !canManage(lake));

  const cachedFile = fileOwnerUserId === undefined ? await db.fabFiles.findById(fabFileId) : undefined;
  const owner = fileOwnerUserId ?? cachedFile?.userId;
  if (owner === undefined) {
    // Not reachable from updateFabFile (resolves the file first) or the PUT route (authorizes it
    // first) - both always supply one of the two owner signals. A hypothetical future caller
    // missing both has any meta-tag join refused below, and nothing can join through the
    // owner-scoped prefix arm either, so the admission contract has nothing to grade. Logged
    // rather than thrown so a write that joins nothing still goes through.
    logger?.warn?.(
      'reconcileLakeTags: could not resolve file owner; prefix-arm preservation and admission skipped',
      fabFileId
    );
  }

  for (const lake of [...joins]) {
    // Managing the lake is not enough: its meta-tag is read access, so the cold-add ownership rule applies.
    const mayJoin = canManage(lake) && canColdAddFileToLake(lake, actor, grantResolver.get(lake.id), owner);
    if (!mayJoin && resentNonCanonicalLakes.has(lake)) {
      // A stale miscased tag the actor may not turn into membership: drop it rather than refuse,
      // so an unrelated edit (rename, content) still saves.
      joins.splice(joins.indexOf(lake), 1);
      metaTagsToPersist.splice(metaTagsToPersist.indexOf(lake.datalakeTag), 1);
      continue;
    }
    if (!mayJoin) throw new BadRequestError('You do not have permission to add files to this data lake');
    assertLakeWritable(lake);
  }

  const tagsToPersist = [
    ...ordinaryTags,
    ...metaTagsToPersist.map(name => ({ name, strength: DATALAKE_TAG_STRENGTH })),
  ];
  // previousTags only needs names: the tagger reads nothing else off it, and the departed-lake
  // set it computes is what the doc comment above notes never actually finds anything to retract.
  let reconciledTags = await reconcileDataLakeFallbackTags(tagsToPersist, {
    db,
    logger,
    previousTags: currentTagNames.map(name => ({ name })),
  });

  // A lake a file belongs to ONLY via its prefix arm (no meta-tag) never appears in the loop
  // above, which is keyed by meta-tag - so a write that would otherwise drop that file's last tag
  // under the lake's prefix needs its own detection, purely to force-carry the tag back (below);
  // it is never gated or removed, for the same staleness reason the meta-tag branch preserves.
  // Evaluated against `reconciledTags` (post-tagger), not the raw array: the fallback tagger can
  // mint a nested stamp that re-satisfies a would-be-departing lake's prefix, and judging against
  // the pre-tagger array could force-carry a tag the persisted array already keeps.
  const resultingTagNames = reconciledTags.map(t => t.name);
  // Resolved once and reused for the unmanaged-prefix-drop check below - both need the same
  // owner-scoped candidate set, and querying it twice per write was pure I/O waste (a dropped,
  // non-meta content tag containing ':' is always already part of this diff too). This mirrors
  // (and duplicates the O(N) cost of, not the query of) `resolveCandidates`' own symmetric-diff
  // check in `prefixArmMembership.ts` - unavoidable, since deciding whether to fetch at all has
  // to happen before `findPrefixArmChanges` runs, not inside it.
  const currentNameSet = new Set(currentTagNames);
  const resultingNameSet = new Set(resultingTagNames);
  const changedTagNames = [...new Set([...currentTagNames, ...resultingTagNames])].filter(
    name => !(currentNameSet.has(name) && resultingNameSet.has(name))
  );
  const prefixArmCandidateLakes = changedTagNames.some(name => name.includes(':'))
    ? await loadPrefixArmCandidateLakes([owner], { db })
    : [];
  const { leaves: prefixArmLeaves, joins: prefixArmJoins } = await findPrefixArmChanges(
    { fileOwnerUserId: owner, currentTagNames, resultingTagNames },
    { db, candidateLakes: prefixArmCandidateLakes }
  );
  // Only the prefix arm reaches here with no route-level scope check yet - see
  // assertWriteScope's own doc comment.
  if (prefixArmJoins.length > 0) assertWriteScope?.();
  // The mirror case: a write that newly satisfies a lake's prefix arm is membership, gated on
  // current manage rights and the cold-add ownership rule, as in toggleTags.
  // Prime grants for the prefix-arm lakes (the unmanaged-dropped-prefix check further down
  // consults them), reusing the cached meta-tag lakes.
  await grantResolver.prime([...prefixArmJoins.map(j => j.lake), ...prefixArmCandidateLakes]);
  const allowedPrefixArmJoins: typeof prefixArmJoins = [];
  const refusedSignalTags = new Set<string>();
  for (const j of prefixArmJoins) {
    const mayJoin = canManage(j.lake) && canColdAddFileToLake(j.lake, actor, grantResolver.get(j.lake.id), owner);
    if (mayJoin) {
      assertLakeWritable(j.lake);
      allowedPrefixArmJoins.push(j);
      continue;
    }
    if (!dropRefusedPrefixArmJoins) {
      throw new BadRequestError(
        `You do not have permission to add files to this data lake via tag "${j.signalTags[0]}"`
      );
    }
    for (const name of j.signalTags) refusedSignalTags.add(name);
  }
  if (refusedSignalTags.size > 0) {
    logger?.warn?.(
      `reconcileLakeTags: dropped tag(s) that would join a data lake the actor cannot manage: ${[...refusedSignalTags].join(', ')}`,
      fabFileId
    );
    reconciledTags = reconciledTags.filter(tag => !refusedSignalTags.has(tag.name));
  }
  // Two lakes can share a prefix, so a dropped tag may have been an allowed lake's only signal too.
  for (const j of allowedPrefixArmJoins) {
    if (j.signalTags.some(name => !refusedSignalTags.has(name))) joins.push(j.lake);
  }

  // The admission contract (#1680) over EVERY lake this write joins - meta-tag and prefix-arm,
  // managed and unmanaged alike. All four are real membership, so grading only some of them would
  // leave a door through which unretrievable content still lands in a lake. Runs before `commit()`,
  // so a refusal happens before any join is applied. Leaves and preserved memberships are
  // deliberately absent: the contract governs admission, never eviction.
  //
  // An unresolvable owner joins nothing (see the owner warning above), so there is nothing to grade.
  if (owner !== undefined) {
    await assertLakeAdmission(
      joins,
      [
        {
          id: fabFileId,
          userId: owner,
          chunkedPassageTokenTarget: fileChunkedPassageTokenTarget ?? cachedFile?.chunkedPassageTokenTarget,
        },
      ],
      { db, logger }
    );
  }

  // A DYNAMIC lake this actor cannot manage, reachable ONLY via a prefix content tag (no
  // meta-tag), is invisible to the loop above and to `prefixArmLeaves` unless the write empties
  // every one of its signal tags at once - a sibling tag surviving hides a partial drop from both.
  // So a dropped content tag is checked independently: does it name a prefix arm on a lake owned
  // by this file's owner that this actor cannot manage? If so it is force-carried below too, same
  // as the meta-tag-preserved case - without this, that lake's OWN content-tag taxonomy would be
  // rewritable by any file-share recipient, one sibling tag at a time.
  const droppedContentNames = currentTagNames.filter(name => !resultingTagNames.includes(name) && !isMetaTag(name));
  // Reuses `prefixArmCandidateLakes` resolved above instead of re-querying: any dropped, non-meta
  // tag containing ':' is necessarily part of `changedTagNames`, so that candidate set already
  // covers this check.
  const unmanagedDroppedPrefixNames = droppedContentNames.filter(name => {
    // .some(), not the first match: two lakes can share one fileTagPrefix, and this must force-
    // carry the name if EITHER matching lake is unmanaged, not just whichever is found first.
    const matchingLakes = prefixArmCandidateLakes.filter(l => prefixArmTagNames([name], l.fileTagPrefix).length > 0);
    return matchingLakes.some(l => !canManageLake(l, actor, grantResolver.get(l.id)));
  });

  // Force-carried, mirroring metaTagsToPersist above, for three cases: (a) a prefix-arm-only lake
  // the array would otherwise have dropped the last qualifying tag for, (b) any content tag under
  // a META-TAG-preserved lake this actor cannot manage, and (c) `unmanagedDroppedPrefixNames`
  // above. (b)/(c) matter because the meta-tag preserve only protects membership, not the lake's
  // curated content-tag taxonomy - a mere file-share recipient (findAccessibleById admits a read/
  // write share) could otherwise use this whole-array door to silently strip or rewrite another
  // user's lake's content tags despite having no rights over that lake at all. (A NEW content tag
  // under a lake's prefix is a join, refused above for an actor who cannot manage it.) Restores each tag's ORIGINAL
  // strength (a content tag's strength is user-meaningful, unlike a meta-tag's fixed
  // DATALAKE_TAG_STRENGTH; a stored tag with none defaults to 0, matching every other content-tag
  // write in this codebase - never the meta-tag constant), so re-fetch the stored doc only on this
  // rare path. Deduped by name: two lakes sharing one prefix both list the same tag as their
  // signal, and it only needs carrying once.
  const unmanagedLakeContentNames = unmanagedPreservedLakes.flatMap(lake =>
    prefixArmTagNames(currentTagNames, lake.fileTagPrefix).filter(name => !resultingTagNames.includes(name))
  );
  // A static-registry content tag (e.g. `opti:report`) has no owning lake document either - see
  // the meta-tag branch's equivalent preserve above.
  const droppedStaticRegistryNames = extractStaticRegistryPrefixedTags(currentTagNames).filter(
    name => !resultingTagNames.includes(name)
  );
  let departingPrefixTags: { name: string; strength: number }[] = [];
  if (
    prefixArmLeaves.length > 0 ||
    unmanagedLakeContentNames.length > 0 ||
    unmanagedDroppedPrefixNames.length > 0 ||
    droppedStaticRegistryNames.length > 0
  ) {
    const storedFile = cachedFile ?? (await db.fabFiles.findById(fabFileId));
    const strengthByName = new Map((storedFile?.tags ?? []).map(t => [t.name, t.strength] as const));
    const departingNames = new Set([
      ...prefixArmLeaves.flatMap(l => l.signalTags),
      ...unmanagedLakeContentNames,
      ...unmanagedDroppedPrefixNames,
      ...droppedStaticRegistryNames,
    ]);
    departingPrefixTags = [...departingNames].map(name => ({
      name,
      // 0, not DATALAKE_TAG_STRENGTH: that constant is the meta-tag's fixed weight, not a
      // sensible default for a content tag stored without one (matches pushTagsByFabFileId's own
      // default elsewhere in this codebase).
      strength: strengthByName.get(name) ?? 0,
    }));
  }

  return {
    tagsToPersist: departingPrefixTags.length > 0 ? [...reconciledTags, ...departingPrefixTags] : reconciledTags,
    commit: async () => {
      // Joins need no MEMBERSHIP write here: the caller has already persisted the canonical
      // meta-tag (or, for a prefix-arm join, the qualifying content tag) as part of
      // `tagsToPersist`, and their gate (where one applies) ran above, before that write. The
      // membership EVENT still has to be recorded here, though - this is the one place that
      // knows the write actually landed and which lakes it joined; nothing upstream of `commit()`
      // can see that.
      const recomputed = new Set<string>();
      // Recorded BEFORE the stats recompute, not after: the join is already persisted by the time
      // `commit()` runs, and recording is best-effort while `recomputeLakeStats` can throw - a
      // throw there would otherwise lose this lake's event AND every later join's in one go.
      for (const lake of joins) {
        if (recomputed.has(lake.id)) continue;
        await recordLakeMembershipChange({ actor, lake, fabFileId, action: 'added', origin: 'person' }, { db, logger });
        await recomputeLakeStats(lake, { db, logger });
        recomputed.add(lake.id);
      }
    },
  };
};
