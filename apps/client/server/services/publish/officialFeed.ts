import type { PublishScopeTier, PublishSourceKind } from '@bike4mind/common';
import { OrgSlugSchema } from '@bike4mind/common';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { Organization } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { canonicalPublishPath } from '@bike4mind/server-utils/services/publish/paths';
import { pickSharedByName } from '@client/app/utils/shareFooter';
import { officialFeedPath } from '@client/app/utils/officialFeedPath';
import { LIVE_OFFICIAL_ORG_QUERY, loadLiveOwnerNames } from './loadLiveOwner';
import { loadOrganizationLogoUrl } from './officialByline';

export const FEED_PAGE_SIZE = 20;

export interface OfficialFeedPost {
  path: string;
  title: string;
  description?: string;
  authorName?: string;
  publishedAt: Date;
}

export interface OfficialFeed {
  slug: string;
  organizationName: string;
  description?: string;
  logoUrl?: string;
  page: number;
  hasOlder: boolean;
  posts: OfficialFeedPost[];
}

interface FeedOrg {
  _id: unknown;
  name: string;
  slug: string;
  description?: string;
  logoFileId?: unknown;
}

interface FeedRow {
  publicId: string;
  tier: PublishScopeTier;
  scopeId: string;
  slug: string;
  source: { kind: PublishSourceKind };
  title: string;
  description?: string;
  ownerId: string;
  publishedAt: Date;
}

/** Official posts anyone may open without a passphrase. Members' personal pages never match. */
const FEED_POST_QUERY = {
  tier: 'organization',
  publishedAs: 'organization',
  visibility: 'public',
  ownerOnly: { $ne: true },
  accessGate: null,
  deletedAt: null,
  moderationStatus: { $ne: 'taken_down' },
} as const;

/**
 * One page of an organization's official posts, newest first. Null when there is no such feed: an unknown
 * address, official publishing off, or a page past the last post. An organization with no posts has a feed.
 */
export async function loadOfficialFeed(rawSlug: string, page = 1): Promise<OfficialFeed | null> {
  const slug = OrgSlugSchema.safeParse(rawSlug);
  if (!slug.success) return null;
  const org = await Organization.findOne({ slug: slug.data, ...LIVE_OFFICIAL_ORG_QUERY })
    .select('name slug description logoFileId')
    .lean<FeedOrg | null>();
  if (!org) return null;

  const rows = await PublishedArtifact.find({ ...FEED_POST_QUERY, scopeId: String(org._id) })
    .select('publicId tier scopeId slug source.kind title description ownerId publishedAt')
    .sort({ publishedAt: -1, publicId: 1 })
    .skip((page - 1) * FEED_PAGE_SIZE)
    .limit(FEED_PAGE_SIZE + 1)
    .lean<FeedRow[]>();
  if (rows.length === 0 && page > 1) return null;

  const shown = rows.slice(0, FEED_PAGE_SIZE);
  const [authors, logoUrl] = await Promise.all([
    loadLiveOwnerNames(shown.map(row => row.ownerId)),
    loadOrganizationLogoUrl(org.logoFileId),
  ]);
  return {
    slug: org.slug,
    organizationName: org.name,
    description: org.description?.trim() || undefined,
    logoUrl,
    page,
    hasOlder: rows.length > FEED_PAGE_SIZE,
    posts: shown.map(row => ({
      path: canonicalPublishPath({ ...row, sourceKind: row.source.kind }),
      title: row.title,
      description: row.description?.trim() || undefined,
      authorName: pickSharedByName(authors.get(row.ownerId.toLowerCase())),
      publishedAt: row.publishedAt,
    })),
  };
}

/** Sitemap entries for every live feed that has something to read. */
export async function listOfficialFeedEntries(): Promise<Array<{ path: string; lastmod: Date }>> {
  const orgs = await Organization.find({ slug: { $type: 'string' }, ...LIVE_OFFICIAL_ORG_QUERY })
    .select('slug')
    .lean<Array<{ _id: unknown; slug: string }>>();
  if (orgs.length === 0) return [];
  const newest = await PublishedArtifact.aggregate<{ _id: string; publishedAt: Date }>([
    { $match: { ...FEED_POST_QUERY, scopeId: { $in: orgs.map(org => String(org._id)) } } },
    { $group: { _id: '$scopeId', publishedAt: { $max: '$publishedAt' } } },
  ]);
  const newestByOrg = new Map(newest.map(row => [row._id, row.publishedAt]));
  return orgs.flatMap(org => {
    const lastmod = newestByOrg.get(String(org._id));
    return lastmod ? [{ path: officialFeedPath(org.slug), lastmod }] : [];
  });
}
