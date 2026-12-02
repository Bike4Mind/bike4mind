/**
 * GET /api/v1/public-data-lakes - the public-lake catalog, cursor-paginated
 * (`listPublicDataLakesContract`). Twin of GET /api/data-lakes/public on the same service read.
 *
 * Ordered by (name, id), so the cursor carries both. The follow fields and `trusted_sites` are
 * present only while EnableLakeFollow is on. Owners appear by display name only.
 */
import { createHash } from 'node:crypto';
import { listPublicDataLakesContract, type PublicDataLakeCard, type PublicDataLakeSummary } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { resolveUserRateLimitPerMin } from '@bike4mind/server-utils/utils/userRateTier';
import { toMemberAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { browsePublicLakes } from '@server/dataLakes/browsePublicLakes';
import { decodeNameIdCursor, encodeNameIdCursor } from '@server/utils/cursorPagination';

// Bound to the search so a cursor cannot page a different result set.
const cursorScope = (search: string | undefined) =>
  `v1.public-data-lakes:${createHash('sha256')
    .update((search ?? '').trim())
    .digest('hex')
    .slice(0, 16)}`;

const toIso = (value: Date | string | undefined): string | null => {
  if (value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

function toPublicCard(card: PublicDataLakeSummary): PublicDataLakeCard {
  return {
    id: card.id,
    name: card.name,
    slug: card.slug,
    description: card.description || null,
    owner_display_name: card.ownerDisplayName || null,
    file_count: card.fileCount ?? 0,
    total_size_bytes: card.totalSizeBytes ?? 0,
    is_own: card.isOwn,
    can_manage: card.canManage,
    last_updated_at: toIso(card.lastUpdatedAt),
    ...(card.trustedSites === undefined ? {} : { trusted_sites: card.trustedSites }),
    ...(card.followerCount === undefined ? {} : { follower_count: card.followerCount }),
    ...(card.isFollowed === undefined ? {} : { is_followed: card.isFollowed }),
  };
}

const handler = nextRouteForContract(listPublicDataLakesContract, {
  rateLimit: rateLimit({
    limit: req => resolveUserRateLimitPerMin(req.user, req),
    windowMs: 60 * 1000,
    bucket: '/api/v1/public-data-lakes',
  }),
})
  .use(requireFeatureEnabled('EnableDataLakes'))
  .get(async (req, res) => {
    const { limit, cursor, search } = req.validatedQuery;
    const scope = cursorScope(search);
    const after = cursor === undefined ? undefined : decodeNameIdCursor(cursor, scope);
    // One extra row says whether another page exists; it is neither served nor audited.
    const result = await browsePublicLakes(
      req,
      await toMemberAccessContext(req),
      { search, limit: limit + 1, after },
      limit
    );
    const page = result.data.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor =
      result.data.length > limit && last ? encodeNameIdCursor(scope, { name: last.name, id: last.id }) : null;
    return res.json({ data: page.map(toPublicCard), next_cursor: nextCursor });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
