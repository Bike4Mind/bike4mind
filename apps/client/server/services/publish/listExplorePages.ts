import {
  EXPLORE_PUBLIC_SKIP_MAX,
  SCOPE_URL_PREFIX,
  normalizePublishTag,
  viewsForLastDays,
  type DailyViewBucket,
  type ExploreItem,
  type ExplorePublicPublisher,
  type ExplorePublicResponse,
  type ExplorePeriod,
  type ExplorePeriodStats,
  type ExploreQuery,
  type ExploreRail,
  type ExploreReactionCounts,
  type ExploreReactionType,
  type ExploreResponse,
  type ExploreStats,
  type PublishScopeTier,
} from '@bike4mind/common';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import { Organization } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import {
  exploreListedFilter,
  explorePublicFilter,
  teamListedFilter,
} from '@bike4mind/database/models/content/exploreListedFilter';
import { PublishedArtifactReaction } from '@bike4mind/database/models/content/PublishedArtifactReactionModel';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { getBrandName } from '@client/config/general';
import { pickSharedByName } from '@client/app/utils/shareFooter';
import { excludeNonLiveOwners } from './loadLiveOwner';
import { displayReplyTitle } from './plainTitle';
import { signExploreThumbnailUrl } from './thumbnailUrl';

const RAIL_CREATORS = 5;
const RAIL_TAGS = 8;
const SPARKLINE_DAYS = 7;

type ExplorePageDoc = {
  _id: unknown;
  publicId: string;
  tier: PublishScopeTier;
  scopeId: string;
  slug: string;
  title?: string;
  description?: string;
  tags?: string[];
  source?: { kind?: string };
  renderedBody?: string;
  publishedAt?: Date;
  viewCount?: number;
  dailyViews?: DailyViewBucket[];
  ownerId: string;
  sha256Index?: string | null;
  thumbnail?: { key?: string; versionId?: string } | null;
  exploreStats?: ExploreStats;
  reactionCounts?: ExploreReactionCounts;
};

const ITEM_FIELDS =
  'publicId tier scopeId slug title description tags source.kind renderedBody publishedAt viewCount dailyViews ownerId sha256Index thumbnail exploreStats reactionCounts';

const NO_REACTIONS: ExploreReactionCounts = { hot: 0, useful: 0, beautiful: 0, mindblown: 0 };
const EMPTY_PERIOD: ExplorePeriodStats = { views: 0, score: 0, hot: 0, useful: 0, beautiful: 0, mindblown: 0 };

function periodStats(page: Pick<ExplorePageDoc, 'exploreStats'>, period: ExplorePeriod): ExplorePeriodStats {
  return page.exploreStats?.[period] ?? EMPTY_PERIOD;
}

/**
 * The stored field a tab ranks by, or null for newest first, which New and the team tab use. A lens on
 * those two ranks by all-time counts.
 */
function rankedField(query: ExploreQuery): string | null {
  if (query.lens) {
    return query.tab === 'new' || query.tab === 'team'
      ? `reactionCounts.${query.lens}`
      : `exploreStats.${query.period}.${query.lens}`;
  }
  if (query.tab === 'views') return `exploreStats.${query.period}.views`;
  if (query.tab === 'trending') return `exploreStats.${query.period}.score`;
  return null;
}

async function loadMyReactions(
  viewerId: string,
  publicIds: readonly string[]
): Promise<Map<string, ExploreReactionType[]>> {
  if (publicIds.length === 0) return new Map();
  const rows = await PublishedArtifactReaction.find({ userId: viewerId, publicId: { $in: [...publicIds] } })
    .select('publicId type')
    .lean<Array<{ publicId: string; type: ExploreReactionType }>>();
  const byPage = new Map<string, ExploreReactionType[]>();
  for (const row of rows) byPage.set(row.publicId, [...(byPage.get(row.publicId) ?? []), row.type].sort());
  return byPage;
}

export function explorePagePath(
  page: Pick<ExplorePageDoc, 'tier' | 'scopeId' | 'slug' | 'publicId' | 'source'>
): string {
  if (page.source?.kind === 'reply') return `/p/r/${page.publicId}`;
  if (page.source?.kind === 'fabfile') return `/p/f/${page.publicId}`;
  return `${SCOPE_URL_PREFIX[page.tier]}/${page.scopeId}/${page.slug}`;
}

function itemKind(page: Pick<ExplorePageDoc, 'source'>): ExploreItem['kind'] {
  if (page.source?.kind === 'reply') return 'reply';
  if (page.source?.kind === 'fabfile') return 'file';
  return 'page';
}

async function loadBylines(ownerIds: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ownerIds)];
  if (unique.length === 0) return new Map();
  const owners = await User.find({ _id: { $in: unique } })
    .select('name username')
    .lean<Array<{ _id: unknown; name?: string; username?: string }>>();
  return new Map(owners.map(owner => [String(owner._id), pickSharedByName(owner) ?? '']));
}

const OBJECT_ID_HEX = /^[0-9a-f]{24}$/i;

/**
 * Owners of listed pages whose byline matches `q`. Matches only the name a card shows
 * (pickSharedByName), so a login or an email that a byline hides can never be searched.
 */
async function matchCreatorOwnerIds(listed: Record<string, unknown>, q: string): Promise<string[]> {
  const ownerIds: unknown[] = await PublishedArtifact.distinct('ownerId', listed);
  const candidates = ownerIds.filter((id): id is string => typeof id === 'string' && OBJECT_ID_HEX.test(id));
  if (candidates.length === 0) return [];
  const owners = await User.find({ _id: { $in: candidates }, name: { $regex: escapeRegex(q), $options: 'i' } })
    .select('name username')
    .lean<Array<{ _id: unknown; name?: string; username?: string }>>();
  const needle = q.toLowerCase();
  return owners
    .filter(owner => pickSharedByName(owner)?.toLowerCase().includes(needle))
    .map(owner => String(owner._id));
}

function publicPublisher(ownerId: string, names: Map<string, string>): ExplorePublicPublisher {
  return {
    type: 'user',
    displayName: names.get(ownerId) || `${getBrandName()} user`,
    avatarUrl: null,
  };
}

type RailTotals = {
  creators: Array<{ ownerId: string; pageCount: number; periodViews: number }>;
  tags: ExploreRail['tags'];
};

/** Top creators by views in the period, and the most viewed tags this week with growth over last week. */
async function loadRail(filter: Record<string, unknown>, period: ExplorePeriod): Promise<RailTotals> {
  const [creators, tags] = await Promise.all([
    PublishedArtifact.aggregate<{ _id: string; pageCount: number; periodViews: number }>([
      { $match: filter },
      {
        $group: {
          _id: '$ownerId',
          pageCount: { $sum: 1 },
          periodViews: { $sum: { $ifNull: [`$exploreStats.${period}.views`, 0] } },
        },
      },
      { $sort: { periodViews: -1, pageCount: -1, _id: 1 } },
      { $limit: RAIL_CREATORS },
    ]),
    PublishedArtifact.aggregate<{ _id: string; week: number; previous: number }>([
      { $match: filter },
      { $project: { tags: { $setUnion: [{ $ifNull: ['$tags', []] }, []] }, exploreStats: 1 } },
      { $unwind: '$tags' },
      {
        $group: {
          _id: '$tags',
          week: { $sum: { $ifNull: ['$exploreStats.week.views', 0] } },
          previous: { $sum: { $ifNull: ['$exploreStats.previousWeekViews', 0] } },
        },
      },
      { $match: { week: { $gt: 0 } } },
      { $sort: { week: -1, _id: 1 } },
      { $limit: RAIL_TAGS },
    ]),
  ]);
  return {
    creators: creators.map(({ _id, ...totals }) => ({ ownerId: String(_id), ...totals })),
    tags: tags.map(({ _id, week, previous }) => ({
      tag: _id,
      growthPercent: previous > 0 ? Math.round(((week - previous) / previous) * 100) : null,
    })),
  };
}

type PublicItem = ExplorePublicResponse['items'][number];

async function toPublicItem(
  page: ExplorePageDoc,
  query: ExploreQuery,
  names: Map<string, string>,
  now: Date
): Promise<PublicItem> {
  const stats = periodStats(page, query.period);
  const reactionCounts: ExploreReactionCounts = { ...NO_REACTIONS, ...page.reactionCounts };
  const rawTitle = page.title ?? '';
  const thumbnailUrl = await signExploreThumbnailUrl(page);
  return {
    publicId: page.publicId,
    url: explorePagePath(page),
    title: page.source?.kind === 'reply' ? displayReplyTitle(rawTitle, page.renderedBody ?? '') : rawTitle,
    ...(page.description ? { description: page.description } : {}),
    tags: page.tags ?? [],
    kind: itemKind(page),
    publishedAt: (page.publishedAt ?? new Date(0)).toISOString(),
    viewCount: page.viewCount ?? 0,
    periodViews: stats.views,
    dailyViews: viewsForLastDays(page.dailyViews, now, SPARKLINE_DAYS),
    reactionCounts,
    publisher: publicPublisher(page.ownerId, names),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
  };
}

type ListedPages = {
  pages: ExplorePageDoc[];
  hasMore: boolean;
  names: Map<string, string>;
  /** First page only, when asked for. */
  rail?: RailTotals;
};

/**
 * One page of the pages in `listed` whose owner is live, ranked by the stats runExploreScores stores.
 * Creator search and the rail read the same set, so a page outside `listed` never affects them.
 */
async function queryListedPages(
  listed: Record<string, unknown>,
  viewerId: string | null,
  query: ExploreQuery,
  { withRail }: { withRail: boolean }
): Promise<ListedPages> {
  const liveOwners = await excludeNonLiveOwners(listed, viewerId);
  const base = liveOwners ? { $and: [listed, liveOwners] } : listed;

  const narrowing: Record<string, unknown>[] = [];
  if (query.tag) narrowing.push({ tags: normalizePublishTag(query.tag) });
  if (query.q) {
    const pattern = { $regex: escapeRegex(query.q), $options: 'i' };
    const creatorIds = await matchCreatorOwnerIds(base, query.q);
    narrowing.push({
      $or: [
        { title: pattern },
        { description: pattern },
        { tags: pattern },
        ...(creatorIds.length > 0 ? [{ ownerId: { $in: creatorIds } }] : []),
      ],
    });
  }
  const filter = narrowing.length > 0 ? { $and: [base, ...narrowing] } : base;

  const ranked = rankedField(query);
  // New, Trending and the team tab match the partial indexes on PublishedArtifactSchema. Most viewed and the lenses
  // have none: Mongo sorts the listed set, keeping only the top skip + limit rows.
  const sort: Record<string, 1 | -1> = ranked
    ? { [ranked]: -1, publishedAt: -1, publicId: 1 }
    : { publishedAt: -1, publicId: 1 };
  const [pagePlusOne, rail] = await Promise.all([
    PublishedArtifact.find(filter)
      .sort(sort)
      .skip(query.skip)
      .limit(query.limit + 1)
      .select(ITEM_FIELDS)
      .lean<ExplorePageDoc[]>(),
    withRail && query.skip === 0 ? loadRail(base, query.period) : undefined,
  ]);
  const pages = pagePlusOne.slice(0, query.limit);
  const names = await loadBylines([
    ...pages.map(page => page.ownerId),
    ...(rail?.creators.map(creator => creator.ownerId) ?? []),
  ]);
  return { pages, hasMore: pagePlusOne.length > query.limit, names, rail };
}

async function loadOrganizationNames(ids: string[]): Promise<Map<string, string>> {
  const organizations = await Organization.find({ _id: { $in: [...new Set(ids)] } })
    .select('name')
    .lean<Array<{ _id: unknown; name: string }>>();
  return new Map(organizations.map(({ _id, name }) => [String(_id), name]));
}

/**
 * One page of Explore for a signed-in viewer. The first page also carries the rail, except on the team
 * tab, whose pages must never feed a public total.
 */
export async function listExplorePages(input: {
  viewerId: string;
  /** viewerTeamIds' answer for this viewer. Read only on the team tab, which is empty without any. */
  teamIds: string[];
  query: ExploreQuery;
  now?: Date;
}): Promise<ExploreResponse> {
  const { viewerId, teamIds, query } = input;
  const now = input.now ?? new Date();
  const onTeamTab = query.tab === 'team';
  if (onTeamTab && teamIds.length === 0) return { items: [], nextSkip: null };
  const { pages, hasMore, names, rail } = await queryListedPages(
    onTeamTab ? teamListedFilter(teamIds) : exploreListedFilter(),
    viewerId,
    query,
    { withRail: !onTeamTab }
  );
  const [myReactions, teamNames] = await Promise.all([
    loadMyReactions(
      viewerId,
      pages.map(page => page.publicId)
    ),
    onTeamTab && teamIds.length > 1 ? loadOrganizationNames(pages.map(page => page.scopeId)) : undefined,
  ]);
  const publisher = (ownerId: string) => ({ ...publicPublisher(ownerId, names), id: ownerId });
  const items = await Promise.all(
    pages.map(async (page): Promise<ExploreItem> => ({
      ...(await toPublicItem(page, query, names, now)),
      myReactions: myReactions.get(page.publicId) ?? [],
      isOwn: page.ownerId === viewerId,
      publisher: publisher(page.ownerId),
      ...(teamNames?.has(page.scopeId)
        ? { organization: { id: page.scopeId, name: teamNames.get(page.scopeId) ?? '' } }
        : {}),
    }))
  );
  return {
    items,
    nextSkip: hasMore ? query.skip + query.limit : null,
    ...(onTeamTab ? { teamIds } : {}),
    ...(rail
      ? {
          rail: {
            creators: rail.creators.map(({ ownerId, ...totals }) => ({ publisher: publisher(ownerId), ...totals })),
            tags: rail.tags,
          },
        }
      : {}),
  };
}

/** One page of Explore as everyone sees it: only pages whose owner chose that, and nothing about the caller. */
export async function listPublicExplorePages(input: {
  query: ExploreQuery;
  now?: Date;
}): Promise<ExplorePublicResponse> {
  const { query } = input;
  const now = input.now ?? new Date();
  const { pages, hasMore, names, rail } = await queryListedPages(explorePublicFilter(), null, query, {
    withRail: true,
  });
  const nextSkip = query.skip + query.limit;
  return {
    items: await Promise.all(pages.map(page => toPublicItem(page, query, names, now))),
    nextSkip: hasMore && nextSkip <= EXPLORE_PUBLIC_SKIP_MAX ? nextSkip : null,
    ...(rail
      ? {
          rail: {
            creators: rail.creators.map(({ ownerId, ...totals }) => ({
              publisher: publicPublisher(ownerId, names),
              ...totals,
            })),
            tags: rail.tags,
          },
        }
      : {}),
  };
}
