import { Permission, getFileMembershipArm, type IFabFileDocument } from '@bike4mind/common';
import { dataLakeAccessGrantRepository, dataLakeRepository, fabFileRepository } from '@bike4mind/database';
import { dataLakeService } from '@bike4mind/services';
import { assertDataLakeWriteScope } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { getFabFileById } from '@bike4mind/server-utils/managers/fabFileManager';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import type { Request } from 'express';

/**
 * Resolve the file this caller may reprocess, or null if no grant applies.
 *
 * Two independent grants, in this order:
 *  - the caller's own CASL update right on the file (owner, user/group share, or global-write) -
 *    the historical rule, unchanged and still the fast path; and
 *  - manage rights on a data lake the file belongs to, when the caller NAMES that lake.
 *
 * The second exists because reprocess is lake maintenance rather than file authorship: it resets
 * derived state and re-derives chunks from bytes already stored, mutating no user content. The
 * whole-lake sibling (`POST /api/data-lakes/:id/rechunk`) has always authorized on exactly that
 * basis via `assertLakeRebuildAccess`, and `listDataLakes` computes the `canRebuild` flag the UI
 * lights this button with from the same predicate - so a lake manager who is not the uploader was
 * shown a capability this route then refused with a 404 (#3167).
 *
 * The lake must be NAMED rather than inferred from the file's tags: the caller states which lake's
 * authority they are acting under and membership is verified against it, so managing any lake never
 * becomes a licence to reprocess a file that lake does not hold. Inferring would also silently pick
 * a grant the caller never invoked, which is not something a refusal message could then explain.
 */
export const resolveReprocessableFabFile = async (
  req: Request<unknown, unknown, unknown>,
  fabFileId: string,
  dataLakeId: string | undefined
): Promise<IFabFileDocument | null> => {
  const owned = await getFabFileById(fabFileId, req.ability!, Permission.update);
  if (owned) {
    if (!req.ability?.can?.(Permission.update, owned)) throw new BadRequestError('Unauthorized');
    return owned;
  }
  if (!dataLakeId) return null;

  // Scope-gated like the whole-lake sibling, which declares DATA_LAKE_READ_SCOPES and calls this on
  // its POST. Asserted HERE rather than on `baseApi` so the owner path keeps its existing (files:write)
  // scope alone: this in-handler check only fires on the named-lake path, and declaring a lake gate on
  // the route would 403 every file-scoped key that reprocesses its own file. Without it, a key
  // deliberately minted without `datalake:write` could do through this door exactly what
  // /api/data-lakes/:id/rechunk refuses it. No-op for a browser caller - assertApiKeyScope returns
  // early when there is no apiKeyInfo.
  assertDataLakeWriteScope(req);

  // Throws (400) when the caller cannot rebuild the named lake. Not folded into the 404 below: the
  // caller named this lake, so its existence is not what is being protected, and the gate's own
  // wording is the only thing that distinguishes "you may not manage that lake" from "that file is
  // not in it" for someone debugging a refused repair.
  const ctx = await toAccessContext(req);
  const lake = await dataLakeService.assertLakeRebuildAccess(dataLakeId, ctx, {
    db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
  });

  const [file] = await fabFileRepository.findAllInIds([fabFileId]);
  // `findAllInIds` carries no soft-delete filter (unlike the whole-lake sibling's
  // `findChunkedFilesByScope`, which pins `deletedAt: null, archivedAt: null`), so a trashed or
  // archived member is excluded here rather than left reachable through the lake arm - it would
  // otherwise reset and re-chunk a file its owner removed, under the owner's own identity.
  if (!file || file.deletedAt || file.archivedAt) return null;
  // `resolveLakeMembershipScope`, not `lakeMembershipScope`: `assertLakeRebuildAccess` can hand back
  // a STATIC REGISTRY lake, whose synthetic document has no creator - an `owned` scope over it fails
  // closed to meta-tag-only and would drop the prefix arm most of a registry lake is made of.
  const scope = dataLakeService.resolveLakeMembershipScope(lake);
  // A non-member returns null and the caller gets the same 404 as a missing file. They hold no
  // rights over a file outside the lake they named, so a distinct refusal would confirm that a file
  // with that id exists to anyone who manages any lake at all.
  return getFileMembershipArm(file, scope) ? file : null;
};
