import { baseApi } from '@server/middlewares/baseApi';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { dataLakeService } from '@bike4mind/services';
import { withTransaction } from '@bike4mind/database';
import { Request } from 'express';
import { lakeGrantOfferDb } from '@server/dataLakes/lakeGrantOfferDb';

/**
 * POST   /api/data-lakes/:id/my-grant -> keep the caller's own grant on this lake (clears its notice)
 * DELETE /api/data-lakes/:id/my-grant -> leave: remove the caller's own reader or curator grant
 *
 * Acts only on the caller's own user grant, so it needs no manage rights. `:id` is the lake's id as
 * the notice carries it; a recipient may not be able to resolve the lake by slug.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .post(async (req: Request<{}, unknown, unknown, { id: string }>, res) => {
    await dataLakeService.keepLakeGrant(req.user!.id, req.query.id, { db: lakeGrantOfferDb });
    return res.json({ data: { kept: true } });
  })
  .delete(async (req: Request<{}, unknown, unknown, { id: string }>, res) => {
    await withTransaction(() =>
      dataLakeService.leaveLakeGrant(req.user!.id, req.query.id, { db: lakeGrantOfferDb, logger: req.logger })
    );
    return res.json({ data: { left: true } });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
