/**
 * GET /api/v1/data-lakes/{id}/files/{file_id}/download - a lake member file with a signed download
 * URL (`getDataLakeFileDownloadContract`).
 *
 * Authorized by lake membership (`loadLakeMemberFile`, shared with GET .../files/{file_id}), not the
 * per-file ACL behind /api/v1/files/{id}, so a lake reader can open a file another member uploaded.
 * Member-scoped (`toMemberAccessContext`): a platform admin who is not a member of the lake gets a 404.
 * The URL is withheld until moderation passes, by both the signer and `toPublicFile`.
 */
import { getDataLakeFileDownloadContract } from '@bike4mind/common';
import { dataLakeService, fabFilesService } from '@bike4mind/services';
import { adminSettingsRepository, lakeAccessEventRepository } from '@bike4mind/database';
import { normalizeId } from '@bike4mind/utils/normalizeId';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { toMemberAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { resolveAuditPrincipal } from '@bike4mind/server-utils/dataLakes/resolveAuditPrincipal';
import { buildFabFileAdapter } from '@bike4mind/server-utils/files/loadAccessibleFabFile';
import { loadLakeMemberFile } from '@server/dataLakes/loadLakeMemberFile';
import { toPublicFile } from '@server/files/toPublicFile';

const handler = nextRouteForContract(getDataLakeFileDownloadContract, {
  rateLimit: perUserRateLimit('GET /api/v1/data-lakes/[id]/files/[file_id]/download'),
})
  .use(requireFeatureEnabled('EnableDataLakes'))
  .get(async (req, res) => {
    const ctx = await toMemberAccessContext(req);
    const { lake, file } = await loadLakeMemberFile(
      req.validatedParams.id,
      req.validatedParams.file_id,
      ctx,
      req.logger
    );
    const body = toPublicFile(await fabFilesService.generateSignedUrl(file, buildFabFileAdapter(req)));

    // Audited only when a URL was issued: a file still moderating returns metadata the status GET
    // already serves unaudited. Best-effort: recordLakeAccessEvent never rethrows for a member read.
    if (body.download_url) {
      await dataLakeService.recordLakeAccessEvent(
        lakeAccessEventRepository,
        {
          ...resolveAuditPrincipal(req.user, req.apiKeyInfo),
          organizationId: normalizeId(req.user.organizationId),
          resolvedLakeIds: [lake.id],
          fileIds: [file.id],
          surface: 'data-lake-api-v1-file-download',
        },
        req.logger,
        adminSettingsRepository
      );
    }

    res.setHeader('Cache-Control', 'private, no-store');
    return res.json(body);
  });

export default handler;

export const config = {
  api: { externalResolver: true },
};
