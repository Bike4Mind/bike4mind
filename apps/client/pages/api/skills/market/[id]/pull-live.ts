// apps/client/pages/api/skills/market/[id]/pull-live.ts
import { baseApi } from '@client/server/middlewares/baseApi';
import { pullLiveIntoSource } from '@server/skillMarket/author';

/** POST /api/skills/market/[id]/pull-live - the author copies the live version into their source skill. */
const handler = baseApi({ auth: 'jwtOnly' }).post(async (req, res) => {
  res.json(await pullLiveIntoSource(req.user!.id, String(req.query.id)));
});

export default handler;
