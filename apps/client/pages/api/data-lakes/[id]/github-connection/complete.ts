import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
import { assertLakePlanAllowed } from '@server/entitlements/lakePlanGate';
import { baseApi } from '@server/middlewares/baseApi';
import { DATA_LAKE_WRITE_SCOPES } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { clearStateNonce, readStateNonceHash, NONCE_SLOT } from '@bike4mind/server-utils/auth/oauthFlowCookie';
import { getGitHubLakeAppConfig } from '@bike4mind/server-utils/integrations/github/dataLake/lakeAppClient';
import {
  completeGitHubLakeConnection,
  requireGitHubLakeAppConfig,
  toGitHubLakeConnectionResponse,
} from '@bike4mind/server-utils/integrations/github/dataLake/githubLakeConnection';
import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { Request } from 'express';
import { z } from 'zod';

const Body = z.object({
  installationId: z.number().int().positive(),
  repositoryId: z.number().int().positive(),
});

/**
 * POST /api/data-lakes/:id/github-connection/complete -> 201 { connection }
 *
 * Binds the repository picked from GET .../repositories. The pick is re-verified against the flow's
 * user token server-side (completeGitHubLakeConnection), so the client cannot name a repository its
 * user cannot see. A failure keeps the flow alive so the user can pick again.
 */
const handler = baseApi({ requiredScopes: DATA_LAKE_WRITE_SCOPES })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .use(requireFeatureEnabled('EnableDataLakeGitHub'))
  .post(async (req: Request, res) => {
    const { id } = req.query as { id: string };
    const { installationId, repositoryId } = parseOrBadRequest(Body, req.body);
    let createdByConnect = false;
    const conn = await completeGitHubLakeConnection({
      config: requireGitHubLakeAppConfig(getGitHubLakeAppConfig()),
      user: req.user,
      dataLakeId: id,
      nonceHash: readStateNonceHash(req, NONCE_SLOT.githubLakeConnect),
      installationId,
      repositoryId,
      logger: req.logger,
      assertAllowed: owner =>
        assertLakePlanAllowed(req, owner.kind === 'organization' ? owner.organizationId : undefined),
      onPendingLakeBound: () => {
        createdByConnect = true;
      },
    });
    clearStateNonce(res, NONCE_SLOT.githubLakeConnect);
    if (createdByConnect) await recordRequestFeatureUsed(req, 'data_lake_created');
    // A connection minted just now has ingested nothing: its first sync is only enqueued.
    return res.status(201).json({ connection: await toGitHubLakeConnectionResponse(conn, 0) });
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
