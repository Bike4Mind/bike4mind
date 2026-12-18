import { baseApi } from '@server/middlewares/baseApi';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { dataLakeService } from '@bike4mind/services';
import { Request } from 'express';
import { lakeGrantOfferDb } from '@server/dataLakes/lakeGrantOfferDb';

/**
 * GET /api/data-lakes/grant-offers -> { data: { offers: LakeGrantOfferSummary[], notices: LakeGrantNotice[] } }
 *
 * The caller's own pending access offers, plus the grants they hold on lakes outside their
 * organizations without having agreed to them. Scoped to the authenticated user by construction.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .get(async (req: Request, res) => {
    const userId = req.user!.id;
    const [offers, notices] = await Promise.all([
      dataLakeService.listLakeGrantOffersForRecipient(userId, { db: lakeGrantOfferDb }),
      dataLakeService.listLakeGrantNoticesForRecipient(userId, { db: lakeGrantOfferDb }),
    ]);
    return res.json({ data: { offers, notices } });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
