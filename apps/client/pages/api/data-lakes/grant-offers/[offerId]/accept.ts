import { baseApi } from '@server/middlewares/baseApi';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { dataLakeService } from '@bike4mind/services';
import { withTransaction } from '@bike4mind/database';
import { Request } from 'express';
import { lakeGrantOfferDb } from '@server/dataLakes/lakeGrantOfferDb';
import { sendLakeGrantOfferEmail } from '@server/utils/dataLakeGrantOfferNotifier';

/**
 * POST /api/data-lakes/grant-offers/:offerId/accept -> { data: { id, dataLakeId, role } }
 *
 * The recipient accepts a pending access offer; only then is the grant written. A caller who is not
 * the recipient gets a not-found. The resolution and the grant write share one transaction.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .post(async (req: Request<{}, unknown, unknown, { offerId: string }>, res) => {
    const { offerId } = req.query;
    const { offer } = await withTransaction(() =>
      dataLakeService.acceptLakeGrantOffer(req.user!.id, offerId, { db: lakeGrantOfferDb, logger: req.logger })
    );

    const counterpartName = req.user?.name || req.user?.username;
    await sendLakeGrantOfferEmail(
      {
        kind: 'accepted',
        toUserId: offer.offeredByUserId,
        dataLakeId: offer.dataLakeId,
        role: offer.role,
        ...(counterpartName ? { counterpartName } : {}),
      },
      { logger: req.logger }
    );

    return res.json({ data: { id: offer.id, dataLakeId: offer.dataLakeId, role: offer.role } });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
