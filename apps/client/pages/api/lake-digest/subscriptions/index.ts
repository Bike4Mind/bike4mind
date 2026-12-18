import { baseApi } from '@server/middlewares/baseApi';
import { toMemberAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import {
  assertLakeDigestEnabled,
  listLakeDigestSubscriptions,
  subscribeToLakeDigest,
} from '@server/dataLakes/lakeDigest';
import { z } from 'zod';

const SubscribeBodySchema = z.object({ dataLakeId: z.string().min(1) });

/**
 * POST /api/lake-digest/subscriptions - subscribe to a lake's daily digest (idempotent).
 * GET  /api/lake-digest/subscriptions - the caller's subscriptions.
 * Both check access as a member, so an admin's platform reach does not count.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .post(async (req, res) => {
    await assertLakeDigestEnabled();
    const { dataLakeId } = SubscribeBodySchema.parse(req.body);
    const row = await subscribeToLakeDigest(dataLakeId, await toMemberAccessContext(req));
    return res.json({ data: { dataLakeId: row.dataLakeId, subscribedAt: row.createdAt.toISOString() } });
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
