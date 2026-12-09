// GET /api/publish/sitemap, served at /sitemap-published.xml: canonical /p/ URLs of search-listed published artifacts.
import { listSearchListedPublishedArtifacts } from '@bike4mind/database/models/content/listSearchListedPublishedArtifacts';
import { canonicalPublishPath } from '@bike4mind/server-utils/services/publish/paths';
import { buildPublishedSitemapXml, isCrawlableStage, normalizeOrigin } from '@client/app/seo/crawlPolicy';
import { CANONICAL_ORIGIN } from '@client/config/general';
import { baseApi } from '@server/middlewares/baseApi';

const handler = baseApi({ auth: false }).get(async (_req, res) => {
  if (!isCrawlableStage(process.env.NEXT_PUBLIC_SEED_STAGE_NAME ?? '')) return res.status(404).end();

  const origin = normalizeOrigin(CANONICAL_ORIGIN);
  const entries = origin
    ? (await listSearchListedPublishedArtifacts()).map(a => ({
        path: canonicalPublishPath({ ...a, sourceKind: a.source.kind }),
        lastmod: a.publishedAt,
      }))
    : [];

  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=900, stale-while-revalidate=300');
  return res.status(200).send(buildPublishedSitemapXml(origin, entries));
});

export const config = { api: { externalResolver: true } };
export default handler;
