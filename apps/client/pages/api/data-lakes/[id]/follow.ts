import { baseApi } from '@server/middlewares/baseApi';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { followLake, unfollowLake } from '@server/dataLakes/lakeFollow';
import { Request } from 'express';

/**
 * POST /api/data-lakes/:id/follow   - follow a public lake the caller can read.
 * DELETE /api/data-lakes/:id/follow - unfollow; always succeeds. Both are idempotent.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .post(async (req: Request<{}, unknown, unknown, { id: string }>, res) => {
    await followLake(req.query.id, await toAccessContext(req));
    return res.json({ data: { followed: true } });
  })
  .delete(async (req: Request<{}, unknown, unknown, { id: string }>, res) => {
    await unfollowLake(req.user!.id, req.query.id);
    return res.json({ data: { followed: false } });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
