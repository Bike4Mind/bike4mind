import { ExploreReactionTypeSchema } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';
import { requireExploreAccess } from '@server/services/publish/exploreAccess';
import {
  addExploreReaction,
  removeExploreReaction,
  type ExploreReactionResult,
} from '@server/services/publish/exploreReactions';
import { viewerTeamIds } from '@server/services/publish/viewerTeam';

/**
 * PUT / DELETE /api/publish/artifacts/[id]/reactions/[type] - give or take back an Explore reaction
 * (hot, useful, beautiful, mindblown) on a listed page. Signed-in app sessions only. Answers the
 * page's totals and the caller's own reactions. The fixed `bucket` keeps the limit per route, not per page.
 */
function toResponse(result: ExploreReactionResult): { code: number; body: Record<string, unknown> } {
  if (result.status === 'not_found') return { code: 404, body: { error: 'Page not found in Explore' } };
  if (result.status === 'own_page') return { code: 403, body: { error: 'You cannot react to your own page' } };
  const { status: _status, ...state } = result;
  return { code: 200, body: state };
}

function parse(query: Record<string, unknown>) {
  const type = ExploreReactionTypeSchema.safeParse(query.type);
  const publicId = typeof query.id === 'string' && query.id.length <= 64 ? query.id : undefined;
  return type.success && publicId ? { publicId, type: type.data } : null;
}

const handler = baseApi({ auth: 'jwtOnly', allowedMethods: ['PUT', 'DELETE'] })
  .use(requireExploreAccess())
  .use(csrfProtection())
  .use(rateLimit({ limit: 60, windowMs: 60_000, bucket: 'explore-reaction' }))
  .put(async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    const target = parse(req.query);
    if (!target) return res.status(400).json({ error: 'Invalid reaction' });
    const teamIds = await viewerTeamIds(req.user);
    const { code, body } = toResponse(await addExploreReaction({ ...target, userId: String(req.user.id), teamIds }));
    return res.status(code).json(body);
  })
  .delete(async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    const target = parse(req.query);
    if (!target) return res.status(400).json({ error: 'Invalid reaction' });
    const { code, body } = toResponse(await removeExploreReaction({ ...target, userId: String(req.user.id) }));
    return res.status(code).json(body);
  });

export default handler;
