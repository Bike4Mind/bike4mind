import { baseApi } from '@server/middlewares/baseApi';
import { requireExplorePublicAccess } from '@server/services/publish/exploreAccess';
import { showOwnPagesToEveryone } from '@server/services/publish/exploreAudience';

/**
 * POST /api/explore/audience - the signed-in owner agrees to show all their pages in Explore to everyone,
 * signed in or not. Answers with how many pages that changed.
 */
const handler = baseApi({ auth: 'jwtOnly', allowedMethods: ['POST'] })
  .use(requireExplorePublicAccess())
  .post(async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    return res.status(200).json({ count: await showOwnPagesToEveryone(req.user, req) });
  });

export default handler;
