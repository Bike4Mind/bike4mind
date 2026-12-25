// GET /api/publish/feed/{slug}[/page/{n}|/feed.xml], served at /o/...: an organization's public feed of official posts.
import type { Request, Response } from 'express';
import { resolveDocOrigin } from '@bike4mind/server-utils/services/publish/viewerSecurity';
import { WEBSITE_URL, getBrandName } from '@client/config/general';
import { baseApi } from '@server/middlewares/baseApi';
import { logoOriginOf } from '@server/services/publish/officialByline';
import { loadOfficialFeed } from '@server/services/publish/officialFeed';
import { renderOfficialFeedPage, renderOfficialFeedRss } from '@server/services/publish/renderOfficialFeed';
import { sendLinkNotFound } from '@server/services/publish/sendLinkNotFound';

// Short enough that a new, removed or turned-off post shows without a CDN purge, long enough to absorb a crowd.
const FEED_CACHE_CONTROL = 'public, max-age=0, s-maxage=30';

type FeedRequest = { slug: string; page: number; format: 'html' | 'rss' };

function parseFeedPath(segments: string[]): FeedRequest | null {
  const [slug, kind, page] = segments;
  if (segments.length === 1) return { slug, page: 1, format: 'html' };
  if (segments.length === 2 && kind === 'feed.xml') return { slug, page: 1, format: 'rss' };
  if (segments.length === 3 && kind === 'page' && /^[1-9]\d{0,3}$/.test(page)) {
    return { slug, page: Number(page), format: 'html' };
  }
  return null;
}

const handler = baseApi({ auth: false }).get(async (req: Request, res: Response) => {
  const segments = req.query.path;
  const request = parseFeedPath(Array.isArray(segments) ? segments.map(String) : [String(segments ?? '')]);
  const feed = request && (await loadOfficialFeed(request.slug, request.page));
  if (!request || !feed) return sendLinkNotFound(req, res);

  const origin = resolveDocOrigin(req.headers.host, req.headers['x-forwarded-proto']);
  res.setHeader('Cache-Control', FEED_CACHE_CONTROL);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (request.format === 'rss') {
    res.setHeader('Content-Type', 'application/rss+xml; charset=utf-8');
    return res.status(200).send(renderOfficialFeedRss(feed, origin));
  }

  const logoOrigin = logoOriginOf(feed.logoUrl);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      `img-src 'self' data:${logoOrigin ? ` ${logoOrigin}` : ''}`,
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'",
    ].join('; ')
  );
  return res
    .status(200)
    .send(renderOfficialFeedPage(feed, { origin, brandName: getBrandName(), brandUrl: WEBSITE_URL || `${origin}/` }));
});

export const config = { api: { externalResolver: true } };
export default handler;
