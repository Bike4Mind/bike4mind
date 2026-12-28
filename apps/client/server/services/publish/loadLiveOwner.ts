import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { Organization } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import type { PublishedAs } from '@bike4mind/common';
import { Types } from 'mongoose';
import { z } from 'zod';

const OwnerIdSchema = z
  .union([z.string().regex(/^[a-f\d]{24}$/i), z.instanceof(Types.ObjectId).transform(id => id.toHexString())])
  .transform(id => id.toLowerCase());

interface OwnerFields {
  name?: string;
  username?: string;
  isBanned?: boolean | null;
  moderation?: { status?: string | null } | null;
  referralCode?: string | null;
  emailVerified?: boolean;
  authProviders?: Array<{ strategy?: string }>;
}

export interface LiveOwner {
  name?: string;
  username?: string;
  /** The owner's share-link code, for the links on their published pages (server/referrals/shareLink.ts). */
  referralCode: string | null;
  /** The owner may be given a share-link code: the bar GET /api/referrals/link sets. */
  canRefer: boolean;
}

// The Mongo form of loadLiveOwner's check; the two must agree on what makes an owner live.
const LIVE_OWNER_QUERY = { isBanned: { $ne: true }, 'moderation.status': { $ne: 'suspended' } } as const;

/**
 * The owner of a published artifact, or null when nothing should be served on their behalf: the
 * account is gone, banned, or moderation-suspended. A payment dispute (`disputePending`) is not
 * a reason to take someone's pages down, so it is deliberately not checked.
 *
 * Every artifact has an `ownerId` (required on the schema), so there is no ownerless case.
 * The lookup is by `_id` only and is not caught: a DB failure fails the request closed.
 */
export async function loadLiveOwner(ownerId: string): Promise<LiveOwner | null> {
  const owner = await User.findById(ownerId)
    .select('name username isBanned moderation.status referralCode emailVerified authProviders.strategy')
    .lean<OwnerFields | null>();
  if (!owner || owner.isBanned || owner.moderation?.status === 'suspended') return null;
  return {
    name: owner.name,
    username: owner.username,
    referralCode: owner.referralCode ?? null,
    canRefer: owner.emailVerified === true || (owner.authProviders?.length ?? 0) > 0,
  };
}

/** The names of the live owners among `ownerIds`, keyed by lowercase id; an owner loadLiveOwner rejects is absent. */
export async function loadLiveOwnerNames(
  ownerIds: string[]
): Promise<Map<string, Pick<LiveOwner, 'name' | 'username'>>> {
  const ids = ownerIds.flatMap(id => OwnerIdSchema.safeParse(id).data ?? []);
  if (ids.length === 0) return new Map();
  const owners = await User.find({ _id: { $in: ids }, ...LIVE_OWNER_QUERY })
    .select('name username')
    .lean<Array<{ _id: unknown; name?: string; username?: string }>>();
  return new Map(owners.map(owner => [String(owner._id), { name: owner.name, username: owner.username }]));
}

// The Mongo form of "this org's official posts are served"; soft-deleted orgs drop out (softDeletePlugin).
export const LIVE_OFFICIAL_ORG_QUERY = { 'officialPublishing.enabled': true, personal: { $ne: true } } as const;

/**
 * Who a page is served on behalf of, or null when it must not be served. A personal page asks its owner
 * (loadLiveOwner). An official post asks its organization only, so it stays up when the author leaves, is
 * suspended or deletes their account, and goes dark when official publishing is off or the org is gone.
 */
export async function loadLivePublisher(page: {
  ownerId: string;
  scopeId: string;
  publishedAs: PublishedAs | null | undefined;
}): Promise<LiveOwner | null> {
  if (page.publishedAs !== 'organization') return loadLiveOwner(page.ownerId);
  if (!OwnerIdSchema.safeParse(page.scopeId).success) return null;
  const org = await Organization.findOne({ _id: page.scopeId, ...LIVE_OFFICIAL_ORG_QUERY })
    .select('name')
    .lean<{ name?: string } | null>();
  // No referral code: an official post never carries its author's share link.
  return org ? { name: org.name, referralCode: null, canRefer: false } : null;
}

/** The scope ids in `filter` whose official posts must not be listed. */
async function nonLiveOfficialScopes(filter: Record<string, unknown>): Promise<string[]> {
  const scopeIds: unknown[] = await PublishedArtifact.distinct('scopeId', {
    $and: [filter, { publishedAs: 'organization' }],
  });
  const ids = scopeIds.map(String);
  const valid = ids.filter(id => OwnerIdSchema.safeParse(id).success);
  if (valid.length === 0) return ids;
  const live = await Organization.find({ _id: { $in: valid }, ...LIVE_OFFICIAL_ORG_QUERY })
    .select('_id')
    .lean<Array<{ _id: unknown }>>();
  const liveIds = new Set(live.map(org => String(org._id)));
  return ids.filter(id => !liveIds.has(id.toLowerCase()));
}

/**
 * The listing counterpart of loadLivePublisher: a clause that drops rows whose publisher is not live, so the
 * browse listing (GET /api/publish/artifacts) agrees with serve and the metadata GET. Looks up only
 * the owners of rows in `filter` other than `callerId`, whose own rows always list; pass null for a
 * signed-out caller, who has none. Null when every owner is live.
 * Like loadLiveOwner, a missing owner counts as not live and DB errors propagate.
 */
export async function excludeNonLiveOwners(
  filter: Record<string, unknown>,
  callerId: string | null
): Promise<Record<string, unknown> | null> {
  const [hiddenOwners, hiddenScopes] = await Promise.all([
    nonLivePersonalOwners(filter, callerId),
    nonLiveOfficialScopes(filter),
  ]);
  if (hiddenOwners.length === 0 && hiddenScopes.length === 0) return null;
  return {
    $or: [
      { publishedAs: { $ne: 'organization' }, ownerId: { $nin: hiddenOwners } },
      { publishedAs: 'organization', scopeId: { $nin: hiddenScopes } },
    ],
  };
}

async function nonLivePersonalOwners(filter: Record<string, unknown>, callerId: string | null): Promise<unknown[]> {
  const ownerIds: unknown[] = await PublishedArtifact.distinct('ownerId', {
    $and: [
      filter,
      { ...(callerId === null ? {} : { ownerId: { $ne: callerId } }), publishedAs: { $ne: 'organization' } },
    ],
  });
  const caller = OwnerIdSchema.safeParse(callerId);
  const owners = ownerIds
    .map(value => ({ value, parsed: OwnerIdSchema.safeParse(value) }))
    .filter(owner => !caller.success || !owner.parsed.success || owner.parsed.data !== caller.data);
  if (owners.length === 0) return [];

  const canonicalOwnerIds = owners.flatMap(owner => (owner.parsed.success ? [owner.parsed.data] : []));
  const live = await User.find({ _id: { $in: canonicalOwnerIds }, ...LIVE_OWNER_QUERY })
    .select('_id')
    .lean<Array<{ _id: unknown }>>();
  const liveIds = new Set(live.map(owner => String(owner._id).toLowerCase()));
  // This clause is used in a raw aggregation: preserve BSON values instead of stringifying them.
  return owners.filter(owner => !owner.parsed.success || !liveIds.has(owner.parsed.data)).map(owner => owner.value);
}
