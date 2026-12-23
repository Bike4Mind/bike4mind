import { FileEvents } from '@bike4mind/common';
import {
  dataLakeRepository,
  dataLakeAccessGrantRepository,
  fabFileRepository,
  scopedSettingsRepository,
  userRepository,
  withTransaction,
  organizationRepository,
} from '@bike4mind/database';
import { fabFilesService } from '@bike4mind/services';
import { logEventSafe } from '@bike4mind/server-utils/utils/analyticsLog';
import { getFilesStorage } from '@bike4mind/server-utils/utils/storage/index';
import { lakeConfigAuditDb } from '@bike4mind/server-utils/dataLakes/lakeConfigAuditDb';
import { lakeConfigAuditPrincipal } from '@server/dataLakes/lakeConfigAuditPrincipal';
import { lakeMembershipAuditDb } from '@bike4mind/server-utils/dataLakes/lakeMembershipAuditDb';
import { assertDataLakeWriteScope } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { markPassagesStale, queuePassageRebuild } from '@server/files/rebuildPassagesAfterRewrite';
import type { Request } from 'express';

type UpdateFabFileParams = Parameters<typeof fabFilesService.updateFabFile>[1];
type LakeTagParams = Pick<UpdateFabFileParams, 'tags' | 'primaryTag'>;

/**
 * Updates a FabFile the caller may edit and emits the UPDATE_FILE analytics event. Throws
 * NotFoundError when the caller lacks update access. Any route-level lake-tag gate is the caller's
 * job: this runs only the gates inside `updateFabFile`. That is why tags travel in their own
 * `gatedLakeTags` argument, which a caller passes only after running PUT /api/files/{id}'s prologue gate.
 *
 * Shared by the SPA-internal PUT /api/files/{id} and the public PATCH /api/v1/files/{id}, so the two
 * doors cannot drift apart.
 */
export async function updateFileForUser(
  req: Request,
  administeredOrgIds: string[] | undefined,
  // `?: never` rather than a bare Omit: an Omit still accepts a full UpdateFabFileParams variable
  // carrying tags, which would skip the gate `gatedLakeTags` exists to mark.
  params: Omit<UpdateFabFileParams, keyof LakeTagParams> & { [K in keyof LakeTagParams]?: never },
  gatedLakeTags?: LakeTagParams
) {
  const { updated, stale } = await withTransaction(async session => {
    try {
      const updated = await fabFilesService.updateFabFile(
        req.user,
        { ...params, ...gatedLakeTags },
        {
          db: {
            fabFiles: fabFileRepository,
            users: userRepository,
            organizations: organizationRepository,
            dataLakes: dataLakeRepository,
            dataLakeAccessGrants: dataLakeAccessGrantRepository,
            // `lakeConfigAuditDb` carries `adminSettings`, which is also what the admission
            // contract's lever resolves from; only `scopedSettings` is additional here.
            ...lakeConfigAuditDb,
            ...lakeMembershipAuditDb,
            scopedSettings: scopedSettingsRepository,
          },
          // `reconcileLakeTags` re-gates every lake this write JOINS, so its actor has to stay as
          // wide as PUT /api/files/{id}'s prologue gate - the org rungs of `canManageLake` cannot be
          // derived from the user document this service is handed.
          administeredOrgIds,
          // Same reason deleteFileForUser attaches one: a tag write here can flip a draft lake to
          // active, and both doors accept a `b4m_live_` key.
          auditPrincipal: lakeConfigAuditPrincipal(req.user, req.apiKeyInfo),
          // Covers the fileTagPrefix membership arm the route-level gate cannot see (it has no
          // resolved file owner) - called only when reconcileLakeTags actually finds a prefix-arm
          // join. Mirrors the toggle route's identical gate.
          assertWriteScope: () => assertDataLakeWriteScope(req),
          logger: req.logger,
          session,
          storage: {
            delete: path => getFilesStorage().delete(path),
            upload: (filepath, content, option) => getFilesStorage().upload(content, filepath, option),
            generateSignedUrl: (path: string, expireInSeconds: number) =>
              getFilesStorage().getSignedUrl(path, undefined, { expiresIn: expireInSeconds }),
          },
        }
      );
      return { updated, stale: params.fileContent !== undefined && (await markPassagesStale(params.id)) };
    } catch (error) {
      req.logger.error('Error updating fab file:', { error, fileId: params.id });
      throw error;
    }
  });

  // After the commit, so the worker reads the new row.
  if (stale) await queuePassageRebuild({ id: params.id, userId: String(updated.userId) }, req.logger);

  // After the commit, so an analytics failure cannot turn a saved edit into a 500.
  await logEventSafe(
    {
      userId: req.user.id,
      type: FileEvents.UPDATE_FILE,
      metadata: { fileId: params.id, fileContent: updated.filePath ?? '' },
    },
    { ability: req.ability },
    req.logger
  );

  return updated;
}
