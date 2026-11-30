import { baseApi } from '@server/middlewares/baseApi';
import { DATA_LAKE_READ_SCOPES } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { lakeProposalHostCountsResponseSchema } from '@bike4mind/common';
import { Request } from 'express';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { getLakeProposalHostCounts } from '@server/dataLakes/research/proposalListHandler';
import { respond } from '@server/utils/respond';

/**
 * GET /api/data-lakes/:id/proposals/host-counts - how many research proposals from each source host
 * a reviewer has approved or declined in this lake. Same manage gate as the queue list.
 */
const handler = baseApi({ auth: 'jwtOnly', requiredScopes: DATA_LAKE_READ_SCOPES })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .get(async (req: Request, res) => {
    const { id } = req.query as { id: string };
    const data = await getLakeProposalHostCounts(id, await toAccessContext(req));
    return respond(res, lakeProposalHostCountsResponseSchema, { data });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
