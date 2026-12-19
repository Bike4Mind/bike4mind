import { baseApi } from '@server/middlewares/baseApi';
import { DATA_LAKE_WRITE_SCOPES } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { dataLakeService } from '@bike4mind/services';
import {
  withTransaction,
  dataLakeRepository,
  dataLakeAccessGrantRepository,
  fabFileRepository,
  lakeMembershipRemovalRepository,
  scopedSettingsRepository,
} from '@bike4mind/database';
import { Request } from 'express';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { lakeConfigAuditDb } from '@bike4mind/server-utils/dataLakes/lakeConfigAuditDb';
import { lakeMembershipAuditDb } from '@bike4mind/server-utils/dataLakes/lakeMembershipAuditDb';
import { lakeConfigAuditPrincipal } from '@server/dataLakes/lakeConfigAuditPrincipal';
import { storageOwnerTransferDb } from '@bike4mind/server-utils/files/storageOwnerTransferDb';

/**
 * DELETE /api/data-lakes/:id/files/:fabFileId
 * Removes a single file from a data lake (lake-scoped: drops every tag that makes the file a
 * member of this lake, then recomputes stats; the file and its chunks survive - see
 * removeFileFromDataLake). Also writes a short-TTL removal record (#2248) that authorizes the
 * POST below to put the file back, within its window. "Back", not identically: the restore replays
 * the record's content tags but rejoins through `addFileToLake`, which always stamps the lake's
 * meta-tag - so a member that was in the lake by PREFIX ALONE returns as a meta-tag member too.
 * That is a valid (in fact more durable) membership, not the removal's mirror image.
 * Access-gated like the articles list (org-aware, not-found-style denial); the write is
 * then further restricted to owner/admin inside the service.
 *
 * POST /api/data-lakes/:id/files/:fabFileId
 * Restores or cold-adds a file to a data lake (see addFileToDataLake). The body carries NOTHING
 * that affects authorization - the lake and file come from the route, the actor from the session,
 * and (on a restore) the tags to push back from the server's own removal record. There is no
 * `restoreTags` field; a client that sends one is ignored entirely.
 */
const handler = baseApi({ requiredScopes: DATA_LAKE_WRITE_SCOPES })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .delete(async (req: Request<{}, unknown, unknown, { id: string; fabFileId: string }>, res) => {
    const { id, fabFileId } = req.query;
    const ctx = await toAccessContext(req);

    // The removal recomputes stats, which can flip a draft lake active and emit a config-change
    // row; `auditPrincipal` is what keeps a key-driven removal from being recorded as the human.
    const actor = { ...ctx, auditPrincipal: lakeConfigAuditPrincipal(req.user!, req.apiKeyInfo) };

    // The gate runs inside the transaction so a grant revoke committing mid-request collides on the
    // lake doc and the retry re-reads live grants.
    const result = await withTransaction(async () => {
      const lake = await dataLakeService.assertLakeAccessById(id, ctx, {
        db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
      });
      dataLakeService.assertLakeWritable(lake);

      const removal = await dataLakeService.removeFileFromDataLake(actor, lake.id, fabFileId, {
        db: {
          ...storageOwnerTransferDb,
          dataLakes: dataLakeRepository,
          dataLakeAccessGrants: dataLakeAccessGrantRepository,
          fabFiles: fabFileRepository,
          lakeMembershipRemovals: lakeMembershipRemovalRepository,
          // Without these, `recordLakeConfigChange` returns at its `if (!events) return` guard, so the
          // draft -> active flip a removal can trigger records nothing AND the threaded logger below
          // has nothing to report. Every other audited lake-write route spreads this; omitting it fails
          // silently, which is why it lives in one shared helper.
          ...lakeConfigAuditDb,
          ...lakeMembershipAuditDb,
        },
        logger: req.logger,
      });
      // Serializes this write against a concurrent grant revoke - see WRITE-TIME RESIDUAL on `canManageLake`.
      await dataLakeRepository.touchIfStable(lake.id);
      return removal;
    });

    return res.json(result);
  })
  .post(async (req: Request<{}, unknown, unknown, { id: string; fabFileId: string }>, res) => {
    const { id, fabFileId } = req.query;
    const ctx = await toAccessContext(req);
    // Same MCP-key gate as the public twin (lakeFileConfirmation.ts): owned lakes only, a shared one held for approval.
    const checkLake = req.apiKeyInfo?.exposureCeiling
      ? await (
          await import('@server/services/publish/lakeFileConfirmation')
        ).gateMcpKeyLakeAdd({
          lakeIdOrSlug: id,
          rawFileId: fabFileId,
          ctx,
          userId: String(req.user!.id),
          credentialKeyId: req.apiKeyInfo.keyId,
          logger: req.logger,
        })
      : undefined;

    const actor = { ...ctx, auditPrincipal: lakeConfigAuditPrincipal(req.user!, req.apiKeyInfo) };

    const result = await withTransaction(async () => {
      const { lake, grants } = await dataLakeService.assertLakeAccessWithGrantsById(id, ctx, {
        db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
      });
      dataLakeService.assertLakeWritable(lake);
      checkLake?.(lake, grants);

      const addition = await dataLakeService.addFileToDataLake(actor, lake.id, fabFileId, {
        db: {
          ...storageOwnerTransferDb,
          dataLakes: dataLakeRepository,
          dataLakeAccessGrants: dataLakeAccessGrantRepository,
          fabFiles: fabFileRepository,
          lakeMembershipRemovals: lakeMembershipRemovalRepository,
          scopedSettings: scopedSettingsRepository,
          ...lakeConfigAuditDb,
          ...lakeMembershipAuditDb,
        },
        logger: req.logger,
      });
      await dataLakeRepository.touchIfStable(lake.id);
      return addition;
    });

    return res.json(result);
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
