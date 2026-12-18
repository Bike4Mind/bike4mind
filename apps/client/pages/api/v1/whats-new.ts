import { releaseNoteRepository, type IReleaseNoteDocument } from '@bike4mind/database/models/content/ReleaseNoteModel';
import { listWhatsNewContract, type PublicReleaseNote } from '@bike4mind/common';
import { Resource } from 'sst';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { setAllowOrigin } from '@server/utils/allowOrigin';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import {
  decodeCursor,
  decodeTimeIdCursor,
  encodeCursor,
  encodeTimeIdCursor,
  type TimeIdKeyset,
} from '@server/utils/cursorPagination';
import { findDeniedInNote, loadReleaseNotesConfig } from '@bike4mind/server-utils/releaseNotes/adminReleaseNotes';
import { fetchUpstreamFeed, getWhatsNewFeedUrl } from '@server/releaseNotes/upstreamFeed';
import { toPublicFeedImage, toPublicFeedVideo } from '@server/releaseNotes/publicMedia';

const CURSOR_SCOPE = 'v1.whats-new';
// The upstream is usually another deployment of this route, so its raw cursor would decode here as a local
// one; wrapping it in its own scope keeps the two apart.
const UPSTREAM_CURSOR_SCOPE = 'v1.whats-new.upstream';
// Seconds. Bounds how long a hidden note stays visible at the CDN (s-maxage + stale-while-revalidate).
// This is the "about 15 minutes" in whatsNew.contract.ts and the +15 of its "about 31 minutes"; keep in sync.
const CACHE_CONTROL = 'public, s-maxage=300, stale-while-revalidate=600';
const FALLBACK_CACHE_CONTROL = 'public, s-maxage=30, stale-while-revalidate=30';

const toPublicReleaseNote = (note: IReleaseNoteDocument): PublicReleaseNote => ({
  id: note.id,
  release_tag: note.releaseTag,
  headline: note.headline,
  summary: note.summary,
  published_at: note.publishAt.toISOString(),
  items: note.items.map(({ category, text, importance }) => ({ category, text, importance })),
  ...(note.video && { video: toPublicFeedVideo(note.id, note.video, Resource.fabFileBucket.name) }),
  ...(note.image && { image: toPublicFeedImage(note.id, note.image, Resource.fabFileBucket.name) }),
});

type PageCursor = { kind: 'upstream'; cursor: string } | { kind: 'local'; after: TimeIdKeyset };

/** Throws a 422 for a cursor that is neither a wrapped upstream cursor nor a local one. */
function parsePageCursor(cursor: string | undefined): PageCursor | undefined {
  if (cursor === undefined) return undefined;
  try {
    return { kind: 'upstream', cursor: decodeCursor(cursor, UPSTREAM_CURSOR_SCOPE) };
  } catch {
    return { kind: 'local', after: decodeTimeIdCursor(cursor, CURSOR_SCOPE) };
  }
}

// No user on a public route, so the limiter keys on the client IP.
const limiter = rateLimit({ limit: 60, windowMs: 60_000, bucket: 'GET /api/v1/whats-new' });

const handler = nextRouteForContract(listWhatsNewContract, {
  // Set ahead of the limiter so a 429 or a validation error stays readable cross-origin. The CDN caches
  // by URL alone, so the header must not depend on whether this request sent an Origin.
  rateLimit: (req, res, next) => {
    setAllowOrigin(req, res, '*');
    return limiter(req, res, next);
  },
}).get(async (req, res) => {
  const { limit, cursor } = req.validatedQuery;
  const page = parsePageCursor(cursor);
  // A malformed config is served as disabled (loadReleaseNotesConfig logs it).
  const { config, malformed } = await loadReleaseNotesConfig(req.logger);
  const withholdDenied = (note: Parameters<typeof findDeniedInNote>[0] & { id: string }) => {
    const term = findDeniedInNote(note, config.denylist);
    if (term) req.logger.warn('[whats-new] withholding a release note that matches the denylist', { id: note.id });
    return !term;
  };

  // Setting WHATS_NEW_FEED_URL is the operator's opt-in, so the upstream is served even while local
  // release notes are disabled - but not while the config is malformed, whose defaults carry an empty
  // denylist. A local cursor keeps paging locally, so a list begun on fallback stays consistent.
  const usingUpstream = getWhatsNewFeedUrl() !== undefined;
  if (usingUpstream && !malformed && page?.kind !== 'local') {
    const upstream = await fetchUpstreamFeed(
      { limit, cursor: page?.kind === 'upstream' ? page.cursor : undefined },
      req.logger
    );
    if (upstream) {
      res.setHeader('Cache-Control', CACHE_CONTROL);
      return res.json({
        data: upstream.data.slice(0, limit).filter(withholdDenied),
        next_cursor: upstream.next_cursor ? encodeCursor(UPSTREAM_CURSOR_SCOPE, upstream.next_cursor) : null,
      });
    }
  }

  let body: { data: PublicReleaseNote[]; next_cursor: string | null } = { data: [], next_cursor: null };
  // An upstream cursor that can no longer be served upstream ends the list.
  if (!malformed && config.enabled && page?.kind !== 'upstream') {
    const after = page?.kind === 'local' ? page.after : undefined;
    const { items, hasMore } = await releaseNoteRepository.listPublished({
      now: new Date(),
      after: after && { publishAt: after.at, id: after.id },
      limit,
    });
    // The denylist can grow after a note was generated, and a scheduled note goes live without passing the
    // admin routes' check, so it is rechecked on read. A page can come back short; the cursor still
    // advances past the last row read, withheld or not.
    const shown = items.filter(withholdDenied);
    const last = items[items.length - 1];
    body = {
      data: shown.map(toPublicReleaseNote),
      next_cursor: hasMore ? encodeTimeIdCursor(CURSOR_SCOPE, { at: last.publishAt, id: last.id }) : null,
    };
  }

  // Set only on success, so error responses are never cached. A fallback page is cached briefly so the
  // upstream is retried soon after it recovers.
  res.setHeader('Cache-Control', usingUpstream ? FALLBACK_CACHE_CONTROL : CACHE_CONTROL);
  return res.json(body);
});

export default handler;

export const config = {
  api: {
    externalResolver: true,
  },
};
