import { baseApi } from '@server/middlewares/baseApi';
import { DATA_LAKE_WRITE_SCOPES } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { dataLakeResearchService } from '@bike4mind/services';
import { researchConfigEnvelopeResponseSchema, withResearchFeedStatus } from '@bike4mind/common';
import { Request } from 'express';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { MoveResearchSiteInput, moveLakeResearchSite } from '@server/dataLakes/research/researchConfigHandlers';
import { respond } from '@server/utils/respond';

/**
 * POST /api/data-lakes/:id/research/configs/:configId/sites - move one site between the Always use,
 * Ask me first and Never use lists (or off all three). Writes only those lists, so a card can act
 * on one site without resubmitting the rest of the configuration.
 */
const handler = baseApi({ auth: 'jwtOnly', requiredScopes: DATA_LAKE_WRITE_SCOPES })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .post(async (req: Request, res) => {
    const { id, configId } = req.query as { id: string; configId: string };
    const ctx = await toAccessContext(req);

    const updated = await moveLakeResearchSite(req, id, configId, ctx, () => MoveResearchSiteInput.parse(req.body));
    return respond(res, researchConfigEnvelopeResponseSchema, {
      data: withResearchFeedStatus(updated, dataLakeResearchService.feedFingerprintLevers(updated)),
    });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
