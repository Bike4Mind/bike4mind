import type { Request } from 'express';
import { ExplorePublicQuerySchema } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { getClientIp } from '@bike4mind/server-utils/utils/ip';
import { baseApi } from '@server/middlewares/baseApi';
import { requireExplorePublicAccess } from '@server/services/publish/exploreAccess';
import { listPublicExplorePages } from '@server/services/publish/listExplorePages';

const WINDOW_MS = 60_000;
const REQUESTS_PER_WINDOW = 60;
const SEARCHES_PER_WINDOW = 20;

const isSearch = (req: Request) => String(req.query.q ?? '').trim() !== '';

/**
 * GET /api/explore/public - Explore as anyone can see it: listed pages whose owner chose to show them to
 * everyone. Every caller gets the same answer, so a session sent along is ignored and the answer may be
 * cached. Query: ExplorePublicQuerySchema; answer: ExplorePublicResponseSchema.
 */
const handler = baseApi({ auth: false, allowedMethods: ['GET'] })
  // Only the 200 below may be cached: a refusal is about one caller or one moment.
  .use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  })
  .use(rateLimit({ limit: REQUESTS_PER_WINDOW, windowMs: WINDOW_MS, bucket: 'explore-public', subject: getClientIp }))
  .use(
    rateLimit({
      limit: req => (isSearch(req) ? SEARCHES_PER_WINDOW : Infinity),
      windowMs: WINDOW_MS,
      bucket: 'explore-public-search',
      subject: getClientIp,
    })
  )
  .use(requireExplorePublicAccess())
  .get(async (req, res) => {
    const parsed = ExplorePublicQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid query', issues: parsed.error.issues });
    }
    const result = await listPublicExplorePages({ query: parsed.data });
    // A thumbnail link lives at least 15 minutes, so a minute-old copy still shows its images.
    if (!parsed.data.q) res.setHeader('Cache-Control', 'public, max-age=60');
    return res.status(200).json(result);
  });

export default handler;
