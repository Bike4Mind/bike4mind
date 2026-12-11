// apps/client/pages/api/skills/market/[id]/index.ts
import { Request } from 'express';
import { baseApi } from '@client/server/middlewares/baseApi';
import { NotFoundError } from '@bike4mind/common';
import { findListing } from '@bike4mind/server-utils/skillMarket/market';
import { withdrawOwnListing } from '@server/skillMarket/author';
import { buildListingDetail } from '@server/skillMarket/detail';
import { requestExposureCeiling } from '@server/skills/exposureCeiling';

const handler = baseApi({ auth: 'jwtOnly' })
  /** GET /api/skills/market/[id] - listing detail. Unlisted share links open through `by-token` (`x-share-token`). */
  .get<Request<{}, {}, {}, { id: string }>>(async (req, res) => {
    const listing = await findListing(String(req.query.id));
    if (!listing) throw new NotFoundError('Listing not found');
    res.json(await buildListingDetail(listing, { id: req.user!.id, isAdmin: req.user!.isAdmin }));
  })
  /** DELETE /api/skills/market/[id] - the author withdraws the listing (see `withdrawListing`). */
  .delete<Request<{}, {}, {}, { id: string }>>(async (req, res) => {
    await withdrawOwnListing(req.user!.id, String(req.query.id), { exposureCeiling: requestExposureCeiling(req) });
    res.status(204).end();
  });

export default handler;
