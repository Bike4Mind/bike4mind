import { baseApi } from '@server/middlewares/baseApi';
import { toMemberAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import {
  assertLakeDigestEnabled,
  listLakeDigestSubscriptions,
  subscribeToLakeDigest,
} from '@server/dataLakes/lakeDigest';
import { LAKE_DIGEST_CADENCES } from '@bike4mind/common';
import { z } from 'zod';

const SubscribeBodySchema = z.object({
  dataLakeId: z.string().min(1),
  cadence: z.enum(LAKE_DIGEST_CADENCES).optional(),
});

/**
 * POST /api/lake-digest/subscriptions - subscribe to a lake's digest (idempotent).
 *                Takes an optional `cadence`; without one a new row is daily and an existing row keeps its cadence.
 * GET  /api/lake-digest/subscriptions - the caller's subscriptions.
 * Both check access as a member, so an admin's platform reach does not count.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .post(async (req, res) => {
    await assertLakeDigestEnabled();
    const { dataLakeId, cadence } = SubscribeBodySchema.parse(req.body);
    const row = await subscribeToLakeDigest(dataLakeId, await toMemberAccessContext(req), cadence);
    return res.json({
      data: { dataLakeId: row.dataLakeId, subscribedAt: row.createdAt.toISOString(), cadence: row.cadence },
    });
  })
  .get(async (req, res) => {
    await assertLakeDigestEnabled();
    const data = await listLakeDigestSubscriptions(req.user!.id, await toMemberAccessContext(req));
    return res.json({ data });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
