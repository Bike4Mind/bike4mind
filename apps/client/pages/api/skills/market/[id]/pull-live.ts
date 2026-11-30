// apps/client/pages/api/skills/market/[id]/pull-live.ts
import { z } from 'zod';
import { baseApi } from '@client/server/middlewares/baseApi';
import { pullLiveIntoSource } from '@server/skillMarket/author';

const bodySchema = z.object({ confirmed: z.boolean().optional() });

/** POST /api/skills/market/[id]/pull-live - the author copies the live version into their source skill. */
const handler = baseApi({ auth: 'jwtOnly' }).post(async (req, res) => {
  const { confirmed } = bodySchema.parse(req.body ?? {});
  res.json(await pullLiveIntoSource(req.user!.id, String(req.query.id), confirmed));
});

export default handler;
