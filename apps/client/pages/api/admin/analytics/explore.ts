import { exploreUsageQuerySchema } from '@client/app/utils/analyticsExplore';
import { adminApi } from '@server/middlewares/adminApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { AnalyticsOverviewQueryError } from '@server/analytics/analyticsOverview';
import { getExploreUsage } from '@server/analytics/exploreUsage';

// Computed live from the event log, so it gets its own, tighter bucket.
export default adminApi({ auth: 'jwtOnly', adminPermissions: { GET: 'support:read' } })
  .use(rateLimit({ limit: 20, windowMs: 60_000, bucket: 'admin-analytics-explore' }))
  .get(async (req, res) => {
    const parsed = exploreUsageQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0]?.message ?? 'Invalid analytics query.' });
    }
    res.setHeader('Cache-Control', 'private, no-store');
    try {
      return res.json(await getExploreUsage(parsed.data, new Date()));
    } catch (error) {
      if (error instanceof AnalyticsOverviewQueryError) return res.status(400).json({ message: error.message });
      throw error;
    }
  });

export const config = { api: { externalResolver: true } };
