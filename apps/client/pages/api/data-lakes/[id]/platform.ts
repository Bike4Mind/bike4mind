import { baseApi } from '@server/middlewares/baseApi';
import { DATA_LAKE_WRITE_SCOPES } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { createRehomeLakeMemoryDeps } from '@bike4mind/server-utils/dataLakes/lakeMemoryRehomeDeps';
import { dataLakeService } from '@bike4mind/services';
import {
  withTransaction,
  dataLakeRepository,
  dataLakeAccessGrantRepository,
  dataLakeGrantOfferRepository,
  dataLakeOwnershipOfferRepository,
  fabFileRepository,
  lakeConnectorClaimRepository,
  orgGitHubLakeConnectionRepository,
  orgGoogleDriveConnectionRepository,
} from '@bike4mind/database';
import { Request } from 'express';
import { z } from 'zod';
import { dataLakeResponseSchema, ForbiddenError } from '@bike4mind/common';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { lakeConfigAuditDb } from '@bike4mind/server-utils/dataLakes/lakeConfigAuditDb';
import { lakeConfigAuditPrincipal } from '@server/dataLakes/lakeConfigAuditPrincipal';
import { respond } from '@server/utils/respond';

const Input = z.object({ budgetUsd: z.number().finite().min(0).optional() });

/**
 * POST /api/data-lakes/:id/platform  { budgetUsd? }
 * Platform admin only. Moves a lake the caller solely owns, and whose files are all theirs, to
 * platform ownership. Safe to retry: a lake already transferred finishes any step a failed run left.
 */
const handler = baseApi({ requiredScopes: DATA_LAKE_WRITE_SCOPES })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .post(async (req: Request, res) => {
    const { id } = req.query as { id: string };
    const input = Input.parse(req.body ?? {});
    const ctx = await toAccessContext(req);
    if (!ctx.isAdmin) {
      throw new ForbiddenError('Only a platform admin can transfer a lake to the platform');
    }
    const actor = {
      userId: ctx.userId,
      isAdmin: ctx.isAdmin,
      administeredOrgIds: ctx.administeredOrgIds,
      auditPrincipal: lakeConfigAuditPrincipal(req.user!, req.apiKeyInfo),
    };

    const { lake } = await dataLakeService.transferLakeToPlatform(actor, id, input, {
      db: {
        dataLakes: dataLakeRepository,
        dataLakeAccessGrants: dataLakeAccessGrantRepository,
        grantOffers: dataLakeGrantOfferRepository,
        ownershipOffers: dataLakeOwnershipOfferRepository,
        fabFiles: fabFileRepository,
        orgGoogleDriveConnections: orgGoogleDriveConnectionRepository,
        orgGitHubLakeConnections: orgGitHubLakeConnectionRepository,
        lakeConnectorClaims: lakeConnectorClaimRepository,
        ...lakeConfigAuditDb,
      },
      rehome: createRehomeLakeMemoryDeps(),
      runAtomically: withTransaction,
      logger: req.logger,
    });
    return respond(res, dataLakeResponseSchema, lake);
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
