/**
 * POST /api/v1/data-lakes/{id}/research/configs/{config_id}/sites - put one site on a research
 * config's Always use, Ask me or Never use list, or take it off all three
 * (`moveDataLakeResearchSiteContract`).
 *
 * Public twin of POST /api/data-lakes/:id/research/configs/:configId/sites, on the same handler.
 */
import { moveDataLakeResearchSiteContract } from '@bike4mind/common';
import { dataLakeProposalRepository } from '@bike4mind/database';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { toMemberAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { MoveResearchSiteInput, moveLakeResearchSite } from '@server/dataLakes/research/researchConfigHandlers';
import { researchRateLimit } from '@server/dataLakes/research/v1Shared';
import { toPublicConfig } from '@server/dataLakes/toPublicResearch';

const BUCKET = '/api/v1/data-lakes/[id]/research/configs/[config_id]/sites';

const handler = nextRouteForContract(moveDataLakeResearchSiteContract, { rateLimit: researchRateLimit(BUCKET) })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .post(async (req, res) => {
    const { id, config_id } = req.validatedParams;
    const config = await moveLakeResearchSite(req, id, config_id, await toMemberAccessContext(req), () =>
      MoveResearchSiteInput.parse(req.validated)
    );
    const pending = await dataLakeProposalRepository.countPendingByLakes([config.dataLakeId]);
    return res.json({ data: toPublicConfig(config, pending[config.dataLakeId] ?? 0) });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
