import { z } from 'zod';
import { baseApi } from '@server/middlewares/baseApi';
import { requireExploreAccess } from '@server/services/publish/exploreAccess';
import { listExploreSuggestions } from '@server/services/publish/exploreSuggestions';

const QuerySchema = z.object({ artifactId: z.string().min(1).max(100).optional() });

/**
 * The caller's own private artifacts they may want to publish to Explore, at most three. With `artifactId`,
 * that one artifact or nothing.
 */
const handler = baseApi({ auth: 'jwtOnly', allowedMethods: ['GET'] })
  .use(requireExploreAccess())
  .get(async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const parsed = QuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid request', issues: parsed.error.issues });
    }
    res.setHeader('Cache-Control', 'private, no-store');
    const suggestions = await listExploreSuggestions(String(req.user.id), parsed.data.artifactId);
    return res.status(200).json({ suggestions });
  });

export default handler;
