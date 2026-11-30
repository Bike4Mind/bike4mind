// apps/client/pages/api/skills/market/proposals/[pid].ts
import { z } from 'zod';
import { baseApi } from '@client/server/middlewares/baseApi';
import { enforceSubmitRateLimits } from '@bike4mind/server-utils/skillMarket/market';
import { decideProposal } from '@server/skillMarket/proposals';

const bodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('accept'),
    contentHash: z.string().min(1),
    note: z.string().trim().max(2000).optional(),
    overwrite: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('decline'),
    contentHash: z.string().min(1),
    note: z.string().trim().min(1, 'A note is required to decline').max(2000),
  }),
  z.object({ action: z.literal('withdraw') }),
]);

/**
 * POST /api/skills/market/proposals/[pid] - the proposer withdraws, or a maintainer accepts or
 * declines. Accept submits the proposal as a new version and so draws on the submit rate limits;
 * `overwrite` confirms a `stale_base` or `pending_by_other` 409. Accept and decline carry the `contentHash` the reviewer saw; a changed proposal returns `proposal_changed`.
 */
const handler = baseApi({ auth: 'jwtOnly' }).post(async (req, res) => {
  const body = bodySchema.parse(req.body);
  if (body.action === 'accept') await enforceSubmitRateLimits(req, res);
  res.json({ proposal: await decideProposal(req.user!, String(req.query.pid), body, req.logger) });
});

export default handler;
