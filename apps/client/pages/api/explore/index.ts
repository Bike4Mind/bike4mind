import { ExploreQuerySchema } from '@bike4mind/common';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { baseApi } from '@server/middlewares/baseApi';
import { listExplorePages } from '@server/services/publish/listExplorePages';

/**
 * GET /api/explore - the Explore gallery: published pages their owners listed, for signed-in
 * users of the app. Query: ExploreQuerySchema (tab, period, lens, tag, q, limit, skip).
 */
const handler = baseApi({ auth: 'jwtOnly', allowedMethods: ['GET'] })
  .use(requireFeatureEnabled('EnableExplore'))
  .get(async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const parsed = ExploreQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid query', issues: parsed.error.issues });
    }
    const result = await listExplorePages({ viewerId: String(req.user.id), query: parsed.data });
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).json(result);
  });

export default handler;
