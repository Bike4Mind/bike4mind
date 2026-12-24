import { z } from 'zod';
import type { AccessContext, IDataLakeDocument, IUserDocument } from '@bike4mind/common';
import { dataLakeService } from '@bike4mind/services';
import { mcpConfirmationRepository } from '@bike4mind/database/models/content/McpConfirmationModel';
import { fabFileRepository, lakeMembershipRemovalRepository } from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import { isFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { ConflictError, ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { lakeAudience } from '@server/dataLakes/lakeAudience';
import { toMemberAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { lakeConfigAuditPrincipal } from '@server/dataLakes/lakeConfigAuditPrincipal';
import { addFileToWritableLake, lakeAccessDb, type CheckLakeMembership } from '@server/dataLakes/lakeMembershipWrite';
import { fileIdOrNotFound } from '@server/dataLakes/loadLakeMemberFile';
import { CONFIRMATION_STALE_ERROR_CODE, ConfirmationRequiredError } from './exposureCeiling';
import { isReplayableKey } from './sessionDeleteConfirmation';

export const MCP_KEY_LAKE_NOT_OWNED =
  'An MCP key adds files only to data lakes you own. Add it in the app, or choose a lake you own.';
export const CONNECTOR_SHARED_LAKE_ADD_REFUSED =
  'A connector cannot add files to a data lake others can read. Add it in the app, or with an MCP API key, ' +
  'whose add the owner approves.';

/** The lake and its active grants; a 403 unless `userId` is its effective owner (a manager is not enough). */
async function assertOwnedLake(lakeIdOrSlug: string, ctx: AccessContext, userId: string, logger: Logger) {
  const found = await dataLakeService.assertLakeAccessWithGrants(lakeIdOrSlug, ctx, { db: lakeAccessDb, logger });
  assertLakeOwner(found.lake, found.grants, userId);
  return found;
}

type LakeGrants = Parameters<CheckLakeMembership>[1];

function assertLakeOwner(lake: IDataLakeDocument, grants: LakeGrants, userId: string): void {
  if (!dataLakeService.isEffectiveOwner(lake, { userId }, grants)) throw new ForbiddenError(MCP_KEY_LAKE_NOT_OWNED);
}

/** The sources of lake access, independent of result order, names and ingestion timestamps. */
function audienceSnapshot(lake: IDataLakeDocument, grants: LakeGrants): string {
  return JSON.stringify({
    public: lake.isPublic === true,
    organizationId: lake.organizationId ?? null,
    requiredUserTag: lake.requiredUserTag ?? null,
    requiredEntitlement: lake.requiredEntitlement ?? null,
    ownerKind: lake.ownerKind ?? null,
    released: lake.releasedAt != null,
    grants: grants
      .map(({ principalType, principalId, role }) => JSON.stringify([principalType, principalId, role]))
      .sort(),
  });
}

const frozenLakeAdd = z.object({
  lakeId: z.string().min(1),
  fileId: z.string().min(1),
  audience: z.string().min(1),
});

const staleLakeAdd = () =>
  new ConflictError('The lake audience no longer matches this approval. Request the add again.', {
    errorCode: CONFIRMATION_STALE_ERROR_CODE,
  });

/**
 * The file a parked add would join, loaded before parking so the owner is shown its name and a missing or foreign
 * id answers the direct add's 404 now rather than at replay. Mirrors addFileToDataLake's reach: a restore (live
 * removal record) or a cold add of a file the caller or a co-owner of the lake owns.
 */
async function loadAddableFile(lake: IDataLakeDocument, grants: LakeGrants, fileId: string, userId: string) {
  const file = await fabFileRepository.findById(fileId);
  if (!file || file.deletedAt) throw new NotFoundError('File not found');
  const owner = file.userId ? String(file.userId) : undefined;
  const coldAddable =
    !!owner && (owner === userId || dataLakeService.resolveEffectiveOwnerIds(lake, grants).includes(owner));
  if (!coldAddable && !(await lakeMembershipRemovalRepository.findLive(String(lake.id), fileId))) {
    throw new NotFoundError('File not found');
  }
  return file;
}

/**
 * The MCP-key gate on adding a file to a lake, on both doors: POST /api/v1/data-lakes/{id}/files/{file_id} and its
 * SPA twin POST /api/data-lakes/[id]/files/[fabFileId]. A lake the caller
 * does not own is a 403, even one they manage. A lake others can read (lakeAudience) freezes the add for its owner
 * to approve and throws the 202 needs_confirmation; executeMcpConfirmation.ts replays it through
 * addFileToWritableLake. Returns the write-time check for a direct private add. Parking happens outside the
 * membership transaction so throwing the confirmation response does not roll back the pending record.
 */
export async function gateMcpKeyLakeAdd(input: {
  lakeIdOrSlug: string;
  rawFileId: string;
  ctx: AccessContext;
  userId: string;
  credentialKeyId: string;
  logger: Logger;
}): Promise<CheckLakeMembership> {
  const { lake, grants } = await assertOwnedLake(input.lakeIdOrSlug, input.ctx, input.userId, input.logger);
  dataLakeService.assertLakeWritable(lake);
  const audience = lakeAudience(lake, grants, input.userId);
  if (!audience) {
    return (currentLake, currentGrants) => {
      assertLakeOwner(currentLake, currentGrants, input.userId);
      if (currentLake.id !== lake.id || lakeAudience(currentLake, currentGrants, input.userId)) {
        throw new ForbiddenError('The lake changed before the file was added. Request the add again.');
      }
    };
  }
  const fileId = fileIdOrNotFound(input.rawFileId);
  const file = await loadAddableFile(lake, grants, fileId, input.userId);
  if (!(await isReplayableKey(input.credentialKeyId))) throw new ForbiddenError(CONNECTOR_SHARED_LAKE_ADD_REFUSED);
  const pending = await mcpConfirmationRepository.create({
    userId: input.userId,
    credentialKeyId: input.credentialKeyId,
    operation: 'addDataLakeFile',
    publicId: null,
    frozen: { params: { lakeId: lake.id, fileId, audience: audienceSnapshot(lake, grants) } },
    summary: { title: lake.name || undefined, subject: file.fileName || fileId, to: audience },
  });
  throw new ConfirmationRequiredError(pending);
}

/**
 * Rechecks the owner and the approved audience in the membership transaction. The shared lake document write
 * serializes the check and add against concurrent grant and visibility changes.
 */
export async function replayLakeFileConfirmation(
  user: IUserDocument,
  params: Record<string, unknown> | undefined,
  apiKeyInfo: { keyId: string },
  logger: Logger
): Promise<Record<string, unknown>> {
  if (!(await isFeatureEnabled('EnableDataLakes'))) throw new NotFoundError('Data lake not found');
  const frozen = frozenLakeAdd.safeParse(params);
  if (!frozen.success) throw staleLakeAdd();
  const { lakeId, fileId: approvedFileId, audience } = frozen.data;
  const ctx = await toMemberAccessContext({ user });
  const actor = { ...ctx, auditPrincipal: lakeConfigAuditPrincipal(user, apiKeyInfo) };
  const { lake, fileId, result } = await addFileToWritableLake({
    lakeIdOrSlug: lakeId,
    ctx,
    actor,
    resolveFileId: () => fileIdOrNotFound(approvedFileId),
    logger,
    checkLake(currentLake, grants) {
      assertLakeOwner(currentLake, grants, String(user.id));
      if (currentLake.id !== lakeId || audienceSnapshot(currentLake, grants) !== audience) throw staleLakeAdd();
    },
  });
  return { lake_id: lake.id, file_id: fileId, file_count: result.fileCount, total_size_bytes: result.totalSizeBytes };
}
