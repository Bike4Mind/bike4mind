import type { AccessContext } from '@bike4mind/common';
import { dataLakeService } from '@bike4mind/services';
import { mcpConfirmationRepository } from '@bike4mind/database/models/content/McpConfirmationModel';
import type { Logger } from '@bike4mind/observability';
import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { lakeAudience } from '@server/dataLakes/lakeAudience';
import { toMemberAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { lakeConfigAuditPrincipal } from '@server/dataLakes/lakeConfigAuditPrincipal';
import { addFileToWritableLake, lakeAccessDb } from '@server/dataLakes/lakeMembershipWrite';
import { fileIdOrNotFound } from '@server/dataLakes/loadLakeMemberFile';
import { ConfirmationRequiredError } from './exposureCeiling';
import { isReplayableKey } from './sessionDeleteConfirmation';

export const MCP_KEY_LAKE_NOT_OWNED =
  'An MCP key adds files only to data lakes you own. Add it in the app, or choose a lake you own.';
export const CONNECTOR_SHARED_LAKE_ADD_REFUSED =
  'A connector cannot add files to a data lake others can read. Add it in the app, or with an MCP API key, ' +
  'whose add the owner approves.';

/** The lake and its active grants; a 403 unless `userId` is its effective owner (a manager is not enough). */
async function assertOwnedLake(lakeIdOrSlug: string, ctx: AccessContext, userId: string, logger: Logger) {
  const found = await dataLakeService.assertLakeAccessWithGrants(lakeIdOrSlug, ctx, { db: lakeAccessDb, logger });
  if (!dataLakeService.isEffectiveOwner(found.lake, { userId }, found.grants)) {
    throw new ForbiddenError(MCP_KEY_LAKE_NOT_OWNED);
  }
  return found;
}

/**
 * The MCP-key gate on adding a file to a lake (POST /api/v1/data-lakes/{id}/files/{file_id}). A lake the caller
 * does not own is a 403, even one they manage. A lake others can read (lakeAudience) freezes the add for its owner
 * to approve and throws the 202 needs_confirmation; executeMcpConfirmation.ts replays it through
 * addFileToWritableLake. Returns for an owned lake nobody else reads, which the route then adds to directly.
 */
export async function gateMcpKeyLakeAdd(input: {
  lakeIdOrSlug: string;
  rawFileId: string;
  ctx: AccessContext;
  userId: string;
  credentialKeyId: string;
  logger: Logger;
}): Promise<void> {
  const { lake, grants } = await assertOwnedLake(input.lakeIdOrSlug, input.ctx, input.userId, input.logger);
  const audience = lakeAudience(lake, grants, input.userId);
  if (!audience) return;
  const fileId = fileIdOrNotFound(input.rawFileId);
  if (!(await isReplayableKey(input.credentialKeyId))) throw new ForbiddenError(CONNECTOR_SHARED_LAKE_ADD_REFUSED);
  const pending = await mcpConfirmationRepository.create({
    userId: input.userId,
    credentialKeyId: input.credentialKeyId,
    operation: 'addDataLakeFile',
    publicId: null,
    frozen: { params: { lakeId: lake.id, fileId } },
    summary: { title: lake.name || undefined, to: audience },
  });
  throw new ConfirmationRequiredError(pending);
}

/**
 * Replays an approved add as the route would for the key: the owner check again (the lake may have changed hands
 * since the key asked), then the member-scoped membership write.
 */
export async function replayLakeFileConfirmation(
  user: { id: string },
  params: Record<string, unknown> | undefined,
  apiKeyInfo: { keyId: string },
  logger: Logger
): Promise<Record<string, unknown>> {
  const lakeId = String(params?.lakeId);
  const ctx = await toMemberAccessContext({ user } as Parameters<typeof toMemberAccessContext>[0]);
  await assertOwnedLake(lakeId, ctx, String(user.id), logger);
  const actor = { ...ctx, auditPrincipal: lakeConfigAuditPrincipal(user, apiKeyInfo) };
  const { lake, fileId, result } = await addFileToWritableLake({
    lakeIdOrSlug: lakeId,
    ctx,
    actor,
    resolveFileId: () => fileIdOrNotFound(String(params?.fileId)),
    logger,
  });
  return { lake_id: lake.id, file_id: fileId, file_count: result.fileCount, total_size_bytes: result.totalSizeBytes };
}
