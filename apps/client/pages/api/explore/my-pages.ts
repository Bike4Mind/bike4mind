import { ExploreAddPagesRequestSchema } from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';
import { requireExploreAccess } from '@server/services/publish/exploreAccess';
import { addPagesToExplore, listAddablePages } from '@server/services/publish/exploreMyPages';

/**
 * The caller's own public pages that are not in Explore yet.
 * GET lists them, with who would see an added page. POST { publicIds, audience } adds the ones the owner
 * picked and answers with how many were added; 409 when `audience` is no longer the current one.
 */
const handler = baseApi({ auth: 'jwtOnly', allowedMethods: ['GET', 'POST'] })
  .use(requireExploreAccess())
  .get(async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).json(await listAddablePages(String(req.user.id)));
  })
  .post(async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const parsed = ExploreAddPagesRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid request', issues: parsed.error.issues });
    }
    return res.status(200).json({ count: await addPagesToExplore(req.user, parsed.data, req) });
  });

export default handler;
