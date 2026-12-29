import { ExplorePublicEventSchema } from '@bike4mind/common';
import { exploreDailyTotalRepository } from '@bike4mind/database/models/analytics/ExploreDailyTotalModel';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { getClientIp } from '@bike4mind/server-utils/utils/ip';
import { baseApi } from '@server/middlewares/baseApi';
import { requireExplorePublicAccess } from '@server/services/publish/exploreAccess';
import { isCrawlerUserAgent } from '@server/services/publish/isCrawlerUserAgent';

const WINDOW_MS = 60_000;
const REQUESTS_PER_WINDOW = 60;

/**
 * POST /api/explore/public-event - Counts one visit, page open or Sign up click by a signed-out visitor in
 * Explore. Adds one to a daily total, which holds nothing about the visitor or the page.
 * Body: ExplorePublicEventSchema; answer: 204.
 */
const handler = baseApi({ auth: false, allowedMethods: ['POST'] })
  .use(
    rateLimit({ limit: REQUESTS_PER_WINDOW, windowMs: WINDOW_MS, bucket: 'explore-public-event', subject: getClientIp })
  )
  .use(requireExplorePublicAccess())
  .post(async (req, res) => {
    const parsed = ExplorePublicEventSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid request' });
    if (!isCrawlerUserAgent(req.headers['user-agent'])) {
      await exploreDailyTotalRepository.increment(parsed.data.metric);
    }
    return res.status(204).end();
  });

export default handler;
