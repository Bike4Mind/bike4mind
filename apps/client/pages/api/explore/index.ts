import { ExploreQuerySchema } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { baseApi } from '@server/middlewares/baseApi';
import { requireExploreAccess } from '@server/services/publish/exploreAccess';
import { countMembersOnlyPages } from '@server/services/publish/exploreAudience';
import { countAddablePages } from '@server/services/publish/exploreMyPages';
import { listExplorePages } from '@server/services/publish/listExplorePages';
import { viewerTeamIds } from '@server/services/publish/viewerTeam';

// The gallery is worth showing without the offer to add pages.
const logCountFailure = (error: unknown): undefined => {
  Logger.error('Explore: could not count the pages a viewer could add', { error });
};

/**
 * GET /api/explore - the Explore gallery: published pages their owners listed, for signed-in
 * users of the app. Query: ExploreQuerySchema (tab, period, lens, tag, q, limit, skip). `tab=team` lists
 * the pages of every organization the caller belongs to, never of one named in the query.
 */
const handler = baseApi({ auth: 'jwtOnly', allowedMethods: ['GET'] })
  .use(requireExploreAccess())
  .get(async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const parsed = ExploreQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid query', issues: parsed.error.issues });
    }
    const viewerId = String(req.user.id);
    const onTeamTab = parsed.data.tab === 'team';
    const teamIds = onTeamTab ? await viewerTeamIds(req.user) : [];
    const isFirstPage = parsed.data.skip === 0;
    const [result, membersOnlyCount, addableCount] = await Promise.all([
      listExplorePages({ viewerId, teamIds, query: parsed.data }),
      isFirstPage && !onTeamTab ? countMembersOnlyPages(viewerId) : undefined,
      isFirstPage ? countAddablePages(viewerId).catch(logCountFailure) : undefined,
    ]);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).json({
      ...result,
      ...(membersOnlyCount === undefined ? {} : { membersOnlyCount }),
      ...(addableCount === undefined ? {} : { addableCount }),
    });
  });

export default handler;
