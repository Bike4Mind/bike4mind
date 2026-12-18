// apps/client/pages/api/skills/market/proposal-queue.ts
import { baseApi } from '@client/server/middlewares/baseApi';
import { adminAudienceIdsFor } from '@bike4mind/server-utils/skillMarket/market';
import { listProposalQueue } from '@server/skillMarket/proposals';

/**
 * GET /api/skills/market/proposal-queue - open proposals on every Space and organization listing the
 * caller can decide: the ones they wrote and those of audiences they administer.
 */
const handler = baseApi({ auth: 'jwtOnly' }).get(async (req, res) => {
  const adminAudience = await adminAudienceIdsFor(req.user!.id);
  res.json({ data: await listProposalQueue(req.user!, adminAudience) });
});

export default handler;
