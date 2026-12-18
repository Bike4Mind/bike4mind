import { baseApi } from '@server/middlewares/baseApi';
import { assertLakeDigestEnabled, unsubscribeFromLakeDigest } from '@server/dataLakes/lakeDigest';
import { Request } from 'express';

/** DELETE /api/lake-digest/subscriptions/:lakeId - remove the caller's own subscription; always succeeds. */
const handler = baseApi({ auth: 'jwtOnly' }).delete(
  async (req: Request<{}, unknown, unknown, { lakeId: string }>, res) => {
    await assertLakeDigestEnabled();
    await unsubscribeFromLakeDigest(req.user!.id, req.query.lakeId);
    return res.json({ data: { subscribed: false } });
  }
);

export const config = {
  api: { externalResolver: true },
};

export default handler;
