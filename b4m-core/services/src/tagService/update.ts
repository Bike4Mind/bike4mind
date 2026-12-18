import type { LakeSourceShredDb } from '../dataLakeService/lakeMembership';
import {
  IDataLakeAccessGrantRepository,
  IDataLakeRepository,
  IFabFileRepository,
  ITagRepository,
  IUserDocument,
  LakeAuditPrincipal,
  MAX_LAKE_FILE_TAG_NAME_LENGTH,
  prefixArmTagNames,
} from '@bike4mind/common';
import { secureParameters, BadRequestError } from '@bike4mind/utils';
import { z } from 'zod';
import {
  assertCanWriteStaticRegistryTags,
  extractStaticRegistryPrefixedTags,
} from '../dataLakeService/authorizeLakeWrite';
import { couldMatchTagPrefixArmLoosely, loadPrefixArmCandidateLakes } from '../dataLakeService/prefixArmMembership';
import { makeLakeGrantResolver } from '../dataLakeService/authorizeLakeManage';
import { canColdAddFileToLake, canManageLake } from '../dataLakeService/manageRule';
import { prefixArmJoinRefusal } from '../dataLakeService/prefixArmJoinGate';
import { recomputeLakeStats } from '../dataLakeService/recomputeLakeStats';
import { foldTagName, isDataLakeTagName, normalizeTagName } from './tagName';
import type { LakeConfigAuditAdapters } from '../dataLakeService/recordLakeConfigChange';
import type { LakeMembershipAuditAdapters } from '../dataLakeService/recordLakeMembershipChange';
import { recordMembershipTransitions } from '../dataLakeService/recordMembershipTransitions';
import { registryCandidateLakes } from '../dataLakeService/registryCandidateLakes';
import { claimBulkTagRewrite } from './claimBulkTagRewrite';

const tagUpdateSchema = z.object({
  id: z.string(),
  name: z.string().trim().min(1).optional(),
  icon: z.string().optional(),
  description: z.string().optional(),
  color: z.string().optional(),
});

export type TagUpdateParams = z.infer<typeof tagUpdateSchema>;

/** Exactly what this service hands to `tags.update` - see the note on TagUpdateAdapters. */
type TagUpdateWrite = TagUpdateParams & { updatedAt: Date };

interface TagUpdateAdapters extends LakeMembershipAuditAdapters {
  db: LakeMembershipAuditAdapters['db'] &
    LakeSourceShredDb & {
      // `update` is spelled out rather than picked off ITagRepository, deliberately. IBaseRepository
      // declares it as a property-syntax function type, so strictFunctionTypes checks its parameter
      // contravariantly and a `Partial<IBaseTag>` one refuses the IFileTag-typed repository the
      // file-tag route passes (`TagType` vs `TagType.FILE`) - which is what forced a double cast at
      // that call site. Naming the narrow shape this service actually writes takes both repositories
      // cast-free. tagService/remove needs no equivalent: nothing in its Pick has a tag in parameter
      // position.
      tags: Pick<ITagRepository, 'findByIdAndUserId' | 'findAllByUserId' | 'delete'> & {
        update: (data: TagUpdateWrite) => Promise<unknown>;
      };
      // computeDataLakeStats stays in this Pick even though this file never calls it directly:
      // recomputeLakeStats below forwards this same `db` object and requires it on `fabFiles`.
      fabFiles: Pick<
        IFabFileRepository,
        'updateTagsByUserId' | 'dedupeTagByUserId' | 'computeDataLakeStats' | 'claimTagRewriteByUserId'
      >;
      dataLakes: Pick<IDataLakeRepository, 'find' | 'setStats' | 'activateIfDraft'>;
      // The config-audit repos, OPTIONAL and forwarded straight to recomputeLakeStats below: a
      // prefix-arm rename or delete can flip a draft lake to active, and without these that
      // transition records nothing at all. Optional because this service has many callers and the
      // recorder degrades to a no-op when they are absent - see LakeConfigAuditAdapters.
      lakeConfigChangeEvents?: LakeConfigAuditAdapters['db']['lakeConfigChangeEvents'];
      adminSettings?: LakeConfigAuditAdapters['db']['adminSettings'];
      // Only for the static-registry admin check below - this door had no actor beyond a raw
      // userId string until that check needed isAdmin.
      users: { findById: (id: string) => Promise<Pick<IUserDocument, 'isAdmin'> | null> };
      // Grant-aware manage gate on a rename INTO a lake's prefix. Absent, such a rename is refused:
      // without grants a creator whose ownership moved would pass on createdByUserId.
      dataLakeAccessGrants?: Pick<IDataLakeAccessGrantRepository, 'listActiveByLakes'>;
    };
  /** The caller's org-admin set, for the org rungs of that manage gate. */
  administeredOrgIds?: string[];
  /**
   * See tagService/remove: forwarded to recomputeLakeStats so an audit failure on the
   * draft -> active flip reaches the structured logger rather than `console.warn`. Optional for the
   * same reason the audit repos are.
   */
  logger?: LakeConfigAuditAdapters['logger'];
  /**
   * Names the principal on the membership rows this door records, so a key-driven bulk rewrite
   * attributes the key rather than the human who minted it. Optional, like the audit repos above.
   */
  auditPrincipal?: LakeAuditPrincipal;
  /**
   * Called only when the rename matches a candidate lake's `fileTagPrefix` on either side (a
   * possible join or leave) - mirrors the same callback on `fabFileService/toggleTags`. API-key
   * SCOPE is a separate axis from the manage gate on joins below - a `files:write`-only key should not be
   * able to walk a file into or out of a lake any more than `files/tags/toggle.ts` lets it via a
   * meta-tag. Optional so every other caller of this service (which has nothing to do with lakes)
   * is unaffected.
   */
  assertWriteScope?: () => void;
}

/**
 * Update a tag document AND, when the name changes, carry the rename onto every file that stored
 * the old name. Writing the document alone left the old string on the files, so the tag read zero
 * files while the Workspaces counts still showed the orphan under its old name.
 *
 * Renaming ONTO a name the user already has merges the two: the renamed document survives (it
 * carries the caller's intended icon/colour/description, and keeping its id is what lets the
 * client's optimistic row update match), and the colliding documents are deleted. A file that
 * carried both names ends up with one entry, not two.
 *
 * A `datalake:` name is refused on either side - see tagService/remove.
 *
 * Either name in a rename can also be a lake's `fileTagPrefix` content tag - membership since
 * #1263 - so renaming a file's every-file-they-own tag out of (or into) a prefix can change which
 * lakes it belongs to. Prefix-arm membership requires the file's owner to BE the lake's creator,
 * so any dynamic lake this could affect was created by this same `userId`; renaming INTO such a
 * lake's prefix is still a join and needs current manage rights (ownership may have moved), while
 * renaming out of one is left alone, same as tagService/remove. A STATIC REGISTRY lake (e.g.
 * `opti:`) - it has no creator to anchor on, so renaming a tag INTO its prefix is gated below the
 * same as every other write door. Renaming AWAY from one is left alone (self-cleanup of a legacy
 * tag predating this gate). What the rename does NOT do on its own is recompute the affected
 * lakes' stats.
 */
export const update = async (userId: string, params: TagUpdateParams, adapters: TagUpdateAdapters) => {
  const { db, logger, assertWriteScope, auditPrincipal } = adapters;
  const { id, ...rest } = secureParameters(params, tagUpdateSchema);

  const tag = await db.tags.findByIdAndUserId(id, userId);

  if (!tag) {
    throw new Error('Tag Service - Update: Tag not found');
  }

  const newName = rest.name === undefined ? undefined : normalizeTagName(rest.name);

  if (isDataLakeTagName(tag.name) || (newName !== undefined && isDataLakeTagName(newName))) {
    throw new BadRequestError('Tag Service - Update: a data lake membership tag cannot be renamed here');
  }

  // Gated on the DESTINATION alone, not on whether the old name was already in the namespace:
  // the file-side rewrite (`updateTagsByUserId`) matches case-insensitively, while this check is
  // deliberately case-sensitive (see extractStaticRegistryPrefixedTags), so a case-variant tag
  // that slipped past every apply-time gate (e.g. "Opti:x") could otherwise be laundered into the
  // canonical, read-arm-matching name by renaming FROM a same-prefix "old" name TO it - skipping
  // the check because the old name already "counted". Gating on the destination only still lets a
  // non-admin rename AWAY from a legacy registry tag (self-cleanup): the new name isn't registry,
  // so the check is skipped.
  if (newName !== undefined && extractStaticRegistryPrefixedTags([newName]).length > 0) {
    const user = await db.users.findById(userId);
    assertCanWriteStaticRegistryTags({ userId, isAdmin: !!user?.isAdmin }, [newName]);
  }

  // Exact comparison, deliberately. The client PUTs the whole tag, so an icon-only or colour-only
  // edit still carries `name` and must not touch a single file; but `foo` -> `Foo` is a real
  // rename, because the files store the old casing.
  const renaming = newName !== undefined && newName !== tag.name;

  // Capped on a real rename only: tags created before create was capped may be over-long and must
  // stay editable. Checked before any write; the file rewrite is not transactional.
  if (renaming && newName.length > MAX_LAKE_FILE_TAG_NAME_LENGTH) {
    throw new BadRequestError(
      `Tag Service - Update: a tag name cannot be longer than ${MAX_LAKE_FILE_TAG_NAME_LENGTH} characters`
    );
  }

  // Every usable fileTagPrefix ends in ':' (see prefixArmTagNames), so a colon-free name on
  // both sides of the rename can never touch one - skip the lake lookup for the common case.
  // Resolved and gated BEFORE the file rewrite below, not alongside the recompute after it: this
  // service is not transactional, and a 403 raised after the files were already renamed would
  // report failure while leaving the join/leave applied.
  const couldMatchPrefix = renaming && (tag.name.includes(':') || newName.includes(':'));
  const matchesEitherSide = (fileTagPrefix: string | undefined | null) =>
    couldMatchTagPrefixArmLoosely(tag.name, fileTagPrefix) ||
    (newName !== undefined && couldMatchTagPrefixArmLoosely(newName, fileTagPrefix));
  const affectedLakes = couldMatchPrefix
    ? (await loadPrefixArmCandidateLakes([userId], { db })).filter(lake => matchesEitherSide(lake.fileTagPrefix))
    : [];
  // The registry lakes separately, and ONLY for the audit enumeration below: they have no document,
  // so `loadPrefixArmCandidateLakes` (owner-anchored) cannot return one and the stats recompute
  // must never be handed one. Renaming into or out of `opti:` is a real prefix-arm transition all
  // the same - the destination side of it is what the admin gate above refuses to a non-admin.
  const affectedRegistryLakes = couldMatchPrefix
    ? registryCandidateLakes().filter(lake => matchesEitherSide(lake.fileTagPrefix))
    : [];
  const auditedLakes = [...affectedLakes, ...affectedRegistryLakes];

  if (affectedLakes.length > 0) assertWriteScope?.();

  // Renaming INTO a lake's prefix joins every file carrying the old name, so it needs the same
  // manage and cold-add rights as any other prefix-arm join. Gated before the rewrite below.
  // Decided by the strict, case-sensitive membership rule on the new name alone: the file rewrite
  // matches the old name case-insensitively, so `LK:x` -> `lk:x` is a join even though the loose
  // match says the old name already counted.
  const joinedLakes =
    newName === undefined
      ? []
      : affectedLakes.filter(lake => prefixArmTagNames([newName], lake.fileTagPrefix).length > 0);
  if (joinedLakes.length > 0 && newName !== undefined) {
    if (!db.dataLakeAccessGrants) throw prefixArmJoinRefusal(newName);
    const user = await db.users.findById(userId);
    const actor = { userId, isAdmin: !!user?.isAdmin, administeredOrgIds: adapters.administeredOrgIds ?? [] };
    const grants = makeLakeGrantResolver({ db });
    await grants.prime(joinedLakes);
    for (const lake of joinedLakes) {
      const lakeGrants = grants.get(lake.id);
      if (!canManageLake(lake, actor, lakeGrants) || !canColdAddFileToLake(lake, actor, lakeGrants, userId)) {
        throw prefixArmJoinRefusal(newName);
      }
    }
  }

  // Claimed one file at a time, BEFORE the bulk rewrite below, so each recorded transition is one
  // this request's own write produced - `updateTagsByUserId` reports an aggregate count, from which
  // two concurrent renames would each synthesize the same per-file events. Confined to the
  // prefix-candidate path, so a rename that cannot touch a lake pays no extra query.
  //
  // Each claim's membership row is recorded through `onClaimed`, inside the loop, rather than from
  // the returned array afterwards: the rewrite has already landed on that file, so a later claim
  // throwing must not take the fact down with it - nothing can reconstruct it once the source tag
  // is gone. Per (lake, file), unlike the recompute further down which can afford to be
  // approximate. Both directions are live here - renaming a tag INTO a lake's prefix is a join,
  // out of it a leave - and a file that also carries the lake's meta-tag stays a member through
  // either.
  if (auditedLakes.length > 0 && newName !== undefined) {
    await claimBulkTagRewrite(userId, tag.name, newName, {
      db,
      onClaimed: file =>
        recordMembershipTransitions(
          { userId, isAdmin: false, auditPrincipal },
          auditedLakes,
          [file],
          { db, logger },
          { origin: 'person' }
        ),
    });
  }

  if (renaming) {
    const colliders = (await db.tags.findAllByUserId(userId)).filter(
      t => t.id !== tag.id && foldTagName(t.name) === foldTagName(newName)
    );

    // Files before documents. This order converges under retry: if a write below fails, the source
    // document still holds the old name, so re-running the same request finds any straggler.
    // Renaming the document first strands them - the next attempt reads the new name and has
    // nothing left to search for. Not wrapped in a transaction: the rename can touch thousands of
    // files and would hold locks against the 16MB/60s ceiling, and every write here is idempotent.
    // Still runs after the claims above: it is a no-op over what they took, and it is the only pass
    // that reaches soft-deleted files and `primaryTag`.
    await db.fabFiles.updateTagsByUserId(userId, tag.name, newName);

    // Renaming in place is what creates a duplicate, on any file that already carried the target
    // name. Deliberately NOT gated on the rename having moved files this time: if a previous
    // attempt renamed the files and then died here, the retry's rename matches nothing and a
    // count-gated dedupe would skip the duplicate it left behind, stranding it. Its own $expr
    // prefilter makes the no-duplicate case an empty write, so running it every rename is cheap.
    await db.fabFiles.dedupeTagByUserId(userId, newName);

    // Before the update below, not after: the unique index on { userId, name } has no collation, so
    // an exactly-colliding document makes that write fail while this one still exists. There can be
    // more than one collider, for the same reason - `Foo` and `FOO` are separate documents.
    for (const collider of colliders) {
      await db.tags.delete(collider.id);
    }
  }

  const buildData = {
    id,
    ...rest,
    ...(newName === undefined ? {} : { name: newName }),
    updatedAt: new Date(),
  };

  await db.tags.update(buildData);

  if (affectedLakes.length > 0) {
    // Either the OLD name mattered to a lake's prefix (a possible leave) or the NEW one does (a
    // possible join) - recompute covers both directions without needing to know which files
    // actually crossed the boundary, matching tagService/remove's reasoning. Independent
    // per-lake recomputes, so run them concurrently rather than one at a time.
    await Promise.all(affectedLakes.map(lake => recomputeLakeStats(lake, { db, logger })));
  }

  return buildData;
};
