import { baseApi } from '@server/middlewares/baseApi';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { dataLakeService } from '@bike4mind/services';
import { Request } from 'express';
import { lakeGrantOfferDb } from '@server/dataLakes/lakeGrantOfferDb';
import { sendLakeGrantOfferEmail } from '@server/utils/dataLakeGrantOfferNotifier';

/** POST /api/data-lakes/grant-offers/:offerId/decline -> { data: { id, status } } */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .post(async (req: Request<{}, unknown, unknown, { offerId: string }>, res) => {
    const { offerId } = req.query;
    const offer = await dataLakeService.declineLakeGrantOffer(req.user!.id, offerId, { db: lakeGrantOfferDb });

    const counterpartName = req.user?.name || req.user?.username;
    await sendLakeGrantOfferEmail(
      {
        kind: 'declined',
        toUserId: offer.offeredByUserId,
        dataLakeId: offer.dataLakeId,
        role: offer.role,
        ...(counterpartName ? { counterpartName } : {}),
      },
      { logger: req.logger }
    );

    return res.json({ data: { id: offer.id, status: offer.status } });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
