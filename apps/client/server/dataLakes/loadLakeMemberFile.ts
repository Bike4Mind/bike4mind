import type { AccessContext } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { dataLakeService } from '@bike4mind/services';
import { fabFileRepository, isExcludedSessionSummary } from '@bike4mind/database';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { toObjectIdString } from '@bike4mind/server-utils/utils/objectId';
import { lakeAccessDb } from './lakeMembershipWrite';

/** A malformed id can name no file, so it answers the same 404 as a missing one. */
export function fileIdOrNotFound(rawFileId: string): string {
  const fileId = toObjectIdString(rawFileId);
  if (!fileId) throw new NotFoundError('File not found');
  return fileId;
}

/**
 * The lake gate, then one live member of that lake, for the public per-file reads under
 * /api/v1/data-lakes/{id}/files/{file_id}. Shared by the status GET and the download door so they
 * cannot disagree on what counts as a member. The lake gate runs first, so its 404/403 wins over a
 * malformed `file_id`; any file that is not a live member of the lake is a 404.
 */
export async function loadLakeMemberFile(lakeIdOrSlug: string, rawFileId: string, ctx: AccessContext, logger: Logger) {
  const lake = await dataLakeService.assertLakeAccess(lakeIdOrSlug, ctx, { db: lakeAccessDb, logger });
  const file = await fabFileRepository.findById(fileIdOrNotFound(rawFileId));
  // Deleted, archived and uncurated session-summary files are out of the lake's browse and file list,
  // so they are not members here either.
  const isMember =
    !!file &&
    !file.deletedAt &&
    !file.archivedAt &&
    !isExcludedSessionSummary(file) &&
    dataLakeService.satisfiesMembershipScope(dataLakeService.resolveLakeMembershipScope(lake), file);
  if (!file || !isMember) throw new NotFoundError('File not found');
  return { lake, file };
}
