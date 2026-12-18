import { baseApi } from '@server/middlewares/baseApi';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { dataLakeService } from '@bike4mind/services';
import { dataLakeAccessGrantRepository, dataLakeRepository, withTransaction } from '@bike4mind/database';
import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { Request } from 'express';
import { z } from 'zod';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { firstQueryValue } from '@bike4mind/server-utils/dataLakes/firstQueryValue';
import { lakeGrantOfferDb } from '@server/dataLakes/lakeGrantOfferDb';

interface GrantOffersQuery {
  id: string;
  offerId?: string | string[];
}

/**
 * GET    /api/data-lakes/:id/grant-offers            -> { data: LakePendingGrantOffer[] }
 * DELETE /api/data-lakes/:id/grant-offers?offerId=   -> { data: { id, status } }
 *
 * The access offers waiting on recipients outside the lake's organization, for its managers, and
 * the withdraw door (open to the offerer and to anyone who manages the lake).
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .get(async (req: Request<{}, unknown, unknown, GrantOffersQuery>, res) => {
    const ctx = await toAccessContext(req);
    const { lake, grants } = await dataLakeService.assertLakeAccessWithGrants(req.query.id, ctx, {
      db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
    });
    if (!dataLakeService.canManageLake(lake, ctx, grants)) {
      throw new ForbiddenError('You must be able to manage this data lake to view its access.');
    }
    const data = await dataLakeService.listPendingLakeGrantOffers(lake.id, { db: lakeGrantOfferDb });
    return res.json({ data });
  })
  .delete(async (req: Request<{}, unknown, unknown, GrantOffersQuery>, res) => {
    const offerId = z.string().trim().min(1).parse(firstQueryValue(req.query.offerId));
    const ctx = await toAccessContext(req);
    const offer = await withTransaction(async () =>
      dataLakeService.cancelLakeGrantOffer(
        ctx,
        req.query.id,
        offerId,
        () =>
          dataLakeService.assertLakeAccessWithGrantsById(req.query.id, ctx, {
            db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
          }),
        { db: lakeGrantOfferDb }
      )
    );
    return res.json({ data: { id: offer.id, status: offer.status } });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
