// apps/client/pages/api/skills/market/[id]/proposals.ts
import { z } from 'zod';
import { baseApi } from '@client/server/middlewares/baseApi';
import { submitRateLimits } from '@bike4mind/server-utils/skillMarket/market';
import { listListingProposals, proposeUpdate } from '@server/skillMarket/proposals';

const bodySchema = z.object({
  skillId: z.string().min(1),
  note: z.string().trim().max(2000).optional(),
});

/**
 * POST /api/skills/market/[id]/proposals - offer the caller's edited imported copy as an update to a
 * Space or organization listing; a second propose replaces their open one.
 * GET - every proposal on the listing for a maintainer, the caller's own for anyone else.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .get(async (req, res) => {
    res.json({ data: await listListingProposals(req.user!, String(req.query.id)) });
  })
  .use(...submitRateLimits())
  .post(async (req, res) => {
    const input = bodySchema.parse(req.body ?? {});
    const { proposal, created } = await proposeUpdate(req.user!, String(req.query.id), input);
    res.status(created ? 201 : 200).json({ proposal });
  });

export default handler;
