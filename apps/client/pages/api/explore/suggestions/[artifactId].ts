import { z } from 'zod';
import { ExploreSuggestionActionSchema } from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';
import { requireExploreAccess } from '@server/services/publish/exploreAccess';
import { answerExploreSuggestion, readExploreSuggestion } from '@server/services/publish/exploreSuggestions';

const ParamsSchema = z.object({ artifactId: z.string().min(1).max(100) });

/**
 * One suggestion of the caller's own. GET answers with the exact version to look over, or 404 once it can no
 * longer be suggested. POST { action } dismisses it, takes that back, or counts it as published. Publishing
 * itself goes through the publish endpoints.
 */
const handler = baseApi({ auth: 'jwtOnly', allowedMethods: ['GET', 'POST'] })
  .use(requireExploreAccess())
  .get(async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const params = ParamsSchema.safeParse(req.query);
    if (!params.success) {
      return res.status(400).json({ error: 'Invalid request', issues: params.error.issues });
    }
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).json(await readExploreSuggestion(String(req.user.id), params.data.artifactId));
  })
  .post(async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const params = ParamsSchema.safeParse(req.query);
    const body = ExploreSuggestionActionSchema.safeParse(req.body);
    if (!params.success || !body.success) {
      return res.status(400).json({ error: 'Invalid request' });
    }
    await answerExploreSuggestion(String(req.user.id), params.data.artifactId, body.data.action);
    return res.status(204).end();
  });

export default handler;
