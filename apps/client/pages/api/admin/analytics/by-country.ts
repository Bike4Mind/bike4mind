import { analyticsByCountryQuerySchema } from '@client/app/utils/analyticsByCountry';
import { ANALYTICS_PAGE_READ } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { AnalyticsOverviewQueryError } from '@server/analytics/analyticsOverview';
import { getAnalyticsByCountry } from '@server/analytics/analyticsByCountry';

// Same requirement as analytics/overview.ts: the Analytics and Dashboard tabs both call it.
export default adminApi({ auth: 'jwtOnly', adminPermissions: { GET: ANALYTICS_PAGE_READ } })
  .use(rateLimit({ limit: 30, windowMs: 60_000, bucket: 'admin-analytics-by-country' }))
  .get(async (req, res) => {
    const parsed = analyticsByCountryQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0]?.message ?? 'Invalid analytics query.' });
    }
    res.setHeader('Cache-Control', 'private, no-store');
    try {
      return res.json(await getAnalyticsByCountry(parsed.data));
    } catch (error) {
      if (error instanceof AnalyticsOverviewQueryError) return res.status(400).json({ message: error.message });
      throw error;
    }
  });

export const config = { api: { externalResolver: true } };
