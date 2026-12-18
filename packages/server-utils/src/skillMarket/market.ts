import { timingSafeEqual } from 'crypto';
import mongoose from 'mongoose';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { inboxRepository } from '@bike4mind/database/models/social/InboxModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { spaceRepository } from '@bike4mind/database/models/infra/admin/SpaceModel';
import { SkillListing, type ISkillListingDocument } from '@bike4mind/database/models/ai/SkillListingModel';
import { SkillListingProposal } from '@bike4mind/database/models/ai/SkillListingProposalModel';
import { SkillListingVersion } from '@bike4mind/database/models/ai/SkillListingVersionModel';
import type { RequestHandler } from 'express';
import { rateLimit } from '../middlewares/rateLimit';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import {
  BadRequestError,
  canAdministerOrganization,
  InboxType,
  compareSkillFilePaths,
  SKILL_LISTING_MAX_TAGS as MAX_TAGS,
  SKILL_LISTING_TAG_PATTERN as TAG_PATTERN,
  type ISkillListing,
  type ISkillListingVersion,
  type ISkillSnapshot,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { isFeatureEnabled } from '../middlewares/featureFlag';

const logger = new Logger({ metadata: { service: 'skillMarket' } });

/**
 * Shared Skill Market helpers. The visibility gate lives ONLY in `marketVisibilityFilter` /
 * `canSeeListing`: browse, search, recommendations, similar, detail, import, rating and report all
 * route through them, so they cannot drift apart.
 */

export type MarketActor = { id: string; isAdmin?: boolean };

export type MarketSettings = {
  highRiskTools: string[];
  urlAllowlist: string[];
  minConfidence: number;
  auditSampleRate: number;
  reviewSlaHours: number;
  dailySubmitLimit: number;
  maxListingsPerUser: number;
  publicMinAccountAgeDays: number;
  reportAutoHideThreshold: number;
};

const splitList = (value: unknown): string[] =>
  typeof value === 'string'
    ? value
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean)
    : [];

/**
 * An admin setting as a number, falling back to `fallback` when it is unset or not finite (a typo
 * like 'abc' must not become NaN and silently disable a cap). `positive` also rejects 0 and below.
 */
export function numericSetting(value: unknown, fallback: number, opts: { positive?: boolean } = {}): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  if (opts.positive && parsed <= 0) return fallback;
  return parsed;
}

export async function loadMarketSettings(): Promise<MarketSettings> {
  const get = adminSettingsRepository.getSettingsValue.bind(adminSettingsRepository);
  const [tools, allow, minConf, sample, sla, daily, maxListings, minAge, hide] = await Promise.all([
    get('SkillMarketHighRiskTools'),
    get('SkillMarketUrlAllowlist'),
    get('SkillMarketClassifierMinConfidence'),
    get('SkillMarketAuditSampleRate'),
    get('SkillMarketReviewSlaHours'),
    get('SkillMarketDailySubmitLimit'),
    get('SkillMarketMaxListingsPerUser'),
    get('SkillMarketPublicMinAccountAgeDays'),
    get('SkillMarketReportAutoHideThreshold'),
  ]);
  return {
    highRiskTools: splitList(tools),
    urlAllowlist: splitList(allow),
    minConfidence: numericSetting(minConf, 0.8),
    auditSampleRate: numericSetting(sample, 0.1),
    reviewSlaHours: numericSetting(sla, 72, { positive: true }),
    dailySubmitLimit: numericSetting(daily, 20, { positive: true }),
    maxListingsPerUser: numericSetting(maxListings, 25, { positive: true }),
    publicMinAccountAgeDays: numericSetting(minAge, 3),
    reportAutoHideThreshold: numericSetting(hide, 3, { positive: true }),
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether an account is old enough to put content in front of everyone: publishing a Public listing
 * (publish.ts) and saving a global skill (globalSkillUpdate.ts). Super-admins always pass.
 */
export function meetsPublicAccountAge(
  user: { isAdmin?: boolean; createdAt?: Date | string },
  settings: Pick<MarketSettings, 'publicMinAccountAgeDays'>
): boolean {
  if (user.isAdmin) return true;
  const ageDays = (Date.now() - new Date(user.createdAt ?? Number.NaN).getTime()) / DAY_MS;
  return ageDays >= settings.publicMinAccountAgeDays;
}

/** The orgs and Spaces whose listings a user may see (or, for the admin form, review). */
export type MarketAudience = { orgIds: string[]; spaceIds: string[] };

/** Orgs the user belongs to or runs, plus their live Spaces; no Spaces at all while `EnableSpaces` is off. */
export async function audienceIdsFor(userId: string): Promise<MarketAudience> {
  const [member, administered, spaceIds] = await Promise.all([
    organizationRepository.findMembershipOrgIds(userId),
    organizationRepository.findIdsAdministeredBy(userId),
    spaceIdsWhenEnabled(() => spaceRepository.findIdsForUser(userId)),
  ]);
  return { orgIds: [...new Set([...member, ...administered])], spaceIds };
}

/** Orgs and Spaces the user may review listings for: org owners and managers, Space owners and admins. */
export async function adminAudienceIdsFor(userId: string): Promise<MarketAudience> {
  const [orgIds, spaceIds] = await Promise.all([
    organizationRepository.findIdsAdministeredBy(userId),
    spaceIdsWhenEnabled(() => spaceRepository.findIdsAdministeredBy(userId)),
  ]);
  return { orgIds, spaceIds };
}

async function spaceIdsWhenEnabled(load: () => Promise<string[]>): Promise<string[]> {
  return (await isFeatureEnabled('EnableSpaces')) ? load() : [];
}

/**
 * The market's visibility gate as a Mongo filter. Unlisted listings are deliberately absent: they
 * are reachable only by token, never by browse/search/recommendations.
 */
export function marketVisibilityFilter(audience: MarketAudience): Record<string, unknown> {
  return {
    status: 'approved',
    deletedAt: null,
    hiddenByReports: { $ne: true },
    $or: [
      { visibility: 'public' },
      { visibility: 'organization', organizationId: { $in: audience.orgIds } },
      { visibility: 'space', spaceId: { $in: audience.spaceIds } },
    ],
  };
}

const tokenMatches = (expected: string, given: string | undefined): boolean => {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * In-memory twin of `marketVisibilityFilter` for a single listing. Unlisted needs its token, or an
 * earlier import of it (so the importer can see and pull updates without keeping the link). That
 * importer grant is unlisted-only: someone who left an org loses its listings like any non-member.
 */
export function canSeeListing(
  listing: ISkillListing,
  audience: MarketAudience,
  token?: string,
  hasImported = false
): boolean {
  if (listing.status !== 'approved' || listing.deletedAt || listing.hiddenByReports) return false;
  if (listing.visibility === 'public') return true;
  if (listing.visibility === 'organization') return audience.orgIds.includes(listing.organizationId ?? '');
  if (listing.visibility === 'space') return audience.spaceIds.includes(listing.spaceId ?? '');
  return hasImported || tokenMatches(listing.shareToken, token);
}

/**
 * Who may approve/reject/delist/audit a listing. Public and unlisted: super-admins, but never on
 * their own Public listing. Organization: the org's owner or manager (the `manageContent`
 * predicate, i.e. `findIdsAdministeredBy`), self-approval allowed, or a super-admin. Space: the
 * Space's owner or an admin member, on the same terms.
 */
export function canReviewListing(listing: ISkillListing, actor: MarketActor, adminAudience: MarketAudience): boolean {
  if (listing.visibility === 'organization') {
    return Boolean(actor.isAdmin) || adminAudience.orgIds.includes(listing.organizationId ?? '');
  }
  if (listing.visibility === 'space') {
    return Boolean(actor.isAdmin) || adminAudience.spaceIds.includes(listing.spaceId ?? '');
  }
  if (!actor.isAdmin) return false;
  return !(listing.visibility === 'public' && listing.authorUserId === actor.id);
}

/**
 * Who may submit a new version of a listing: its author, or (Organization and Space listings only)
 * an administrator of that audience, on the same sets as `canReviewListing`. Public and unlisted
 * listings stay author-only. Super-admin status grants nothing here.
 */
export function canMaintainListing(actorId: string, listing: ISkillListing, adminAudience: MarketAudience): boolean {
  if (listing.authorUserId === actorId) return true;
  if (listing.visibility === 'organization') return adminAudience.orgIds.includes(listing.organizationId ?? '');
  if (listing.visibility === 'space') return adminAudience.spaceIds.includes(listing.spaceId ?? '');
  return false;
}

/** Who submitted a version; versions from before submitter tracking read as the author's. */
export const versionSubmitterId = (v: Pick<ISkillListingVersion, 'submittedByUserId'>, authorUserId: string): string =>
  v.submittedByUserId ?? authorUserId;

/** Delisting is a takedown, so a super-admin may always do it (even on their own listing). */
export function canDelistListing(listing: ISkillListing, actor: MarketActor, adminAudience: MarketAudience): boolean {
  return Boolean(actor.isAdmin) || canReviewListing(listing, actor, adminAudience);
}

/** Must stay in sync with the restore guard in pages/api/skills/market/[id]/moderate.ts. */
export function canRestoreListing(listing: ISkillListing, actor: MarketActor, adminAudience: MarketAudience): boolean {
  if (!canDelistListing(listing, actor, adminAudience)) return false;
  if (actor.isAdmin) return true;
  return listing.authorUserId !== actor.id && !(listing.status === 'delisted' && listing.delistedBySuperAdmin);
}

export const isListingAuthor = (listing: ISkillListing, actor: MarketActor): boolean =>
  listing.authorUserId === actor.id;

export const toSnapshot = (skill: ISkillSnapshot): ISkillSnapshot => ({
  name: skill.name,
  description: skill.description,
  body: skill.body,
  ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}),
  ...(skill.allowedTools?.length ? { allowedTools: [...skill.allowedTools] } : {}),
  ...(skill.claudeCodeAllowedTools?.length ? { claudeCodeAllowedTools: [...skill.claudeCodeAllowedTools] } : {}),
  ...(skill.claudeCodeModel ? { claudeCodeModel: skill.claudeCodeModel } : {}),
  disableModelInvocation: Boolean(skill.disableModelInvocation),
  ...(skill.files?.length
    ? {
        files: [...skill.files].sort(compareSkillFilePaths).map(({ path, content }) => ({ path, content })),
      }
    : {}),
});

export { skillContentHash } from './contentHash';

export { TAG_PATTERN, MAX_TAGS };

export function validateListingTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new BadRequestError('tags must be an array');
  const tags = [...new Set(value.map(t => (typeof t === 'string' ? t.trim().toLowerCase() : '')))];
  if (tags.length > MAX_TAGS) throw new BadRequestError(`At most ${MAX_TAGS} tags`);
  for (const tag of tags) {
    if (!TAG_PATTERN.test(tag)) {
      throw new BadRequestError('Tags are 1-24 lowercase letters, digits or hyphens');
    }
  }
  return tags;
}

/**
 * JSON form of a listing for a viewer. Only a privileged viewer (the author or a reviewer) gets the
 * unlisted share token, the author's private source skill id, and the pending/latest version
 * pointers that would reveal an unreviewed version is waiting.
 */
export function serializeListing(listing: ISkillListing | ISkillListingDocument, opts: { privileged?: boolean } = {}) {
  const plain = (
    'toJSON' in listing && typeof listing.toJSON === 'function' ? listing.toJSON() : listing
  ) as ISkillListing & { _id?: unknown; __v?: unknown };
  const {
    shareToken,
    sourceSkillId,
    pendingVersionId,
    pendingVersion,
    latestVersion,
    _id,
    __v: _v,
    activeSlot: _activeSlot,
    ...rest
  } = plain as typeof plain & { activeSlot?: boolean };
  return {
    ...rest,
    id: String(rest.id ?? _id),
    ratingAvg: rest.ratingCount > 0 ? Math.round((rest.ratingSum / rest.ratingCount) * 10) / 10 : 0,
    ...(opts.privileged ? { shareToken, sourceSkillId, pendingVersionId, pendingVersion, latestVersion } : {}),
  };
}

/** True when the version's submitter (the author, for older versions) is the one who approved it, so no second person looked at it. */
export const isSelfApproved = (
  v: Pick<ISkillListingVersion, 'reviewStatus' | 'reviewerUserId' | 'submittedByUserId'>,
  authorUserId: string
) =>
  v.reviewStatus === 'approved' &&
  !!v.reviewerUserId &&
  String(v.reviewerUserId) === String(versionSubmitterId(v, authorUserId));

/** Fields of a version a non-author viewer may see: the approved snapshot and its honest summary. */
export const publicVersionView = (v: ISkillListingVersion, authorUserId: string) => ({
  id: String(v.id),
  version: v.version,
  snapshot: v.snapshot,
  honestSummary: v.honestSummary,
  riskTier: v.riskTier,
  selfApproved: isSelfApproved(v, authorUserId),
  reviewStatus: v.reviewStatus,
  createdAt: v.createdAt,
});

/**
 * Best-effort inbox notice. Every caller has already committed its state change, so a failed
 * notice is logged and swallowed rather than turning a committed action into a 500.
 */
export async function notifyUser(receiverId: string, title: string, message: string): Promise<void> {
  try {
    await inboxRepository.createInboxMessage({ type: InboxType.COMMON, title, message, receiverId, userId: 'SYSTEM' });
  } catch (error) {
    logger.error(`[SKILL_MARKET] inbox notice failed receiver=${receiverId} title=${JSON.stringify(title)}`, error);
  }
}

/** The administrators of an Organization or Space listing's audience (the same people `canMaintainListing` admits). */
export async function audienceAdminUserIds(listing: ISkillListing): Promise<string[]> {
  if (listing.visibility === 'organization' && listing.organizationId) {
    const org = await organizationRepository.findById(listing.organizationId);
    return org
      ? [org.userId, ...(org.adminUserIds ?? [])].filter(id => Boolean(id) && canAdministerOrganization({ id }, org))
      : [];
  }
  if (listing.visibility === 'space' && listing.spaceId) {
    const space = await spaceRepository.findLiveById(listing.spaceId);
    return space ? [space.ownerUserId, ...space.members.filter(m => m.role === 'admin').map(m => m.userId)] : [];
  }
  return [];
}

/** Display names (name, else username) for the given user ids; ids with no user are absent from the map. */
export async function userDisplayNames(ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const users = await userRepository.findByIds(unique);
  return new Map(users.map(u => [String(u.id), u.name || u.username || 'A Bike4Mind user']));
}

export async function findListing(id: string): Promise<ISkillListing | null> {
  if (!mongoose.isObjectIdOrHexString(id)) return null;
  const doc = await SkillListing.findOne({ _id: id, deletedAt: null });
  return doc ? (doc.toJSON() as unknown as ISkillListing) : null;
}

/**
 * Take a listing off the market. Importers keep their copies and see "no longer available"; a held
 * version is superseded so it can't be approved later. False when it was already withdrawn or delisted.
 */
export async function withdrawListing(listingId: string): Promise<boolean> {
  const before = await SkillListing.findOneAndUpdate(
    { _id: listingId, status: { $nin: ['withdrawn', 'delisted'] } },
    { $set: { status: 'withdrawn', pendingVersionId: null, pendingVersion: null }, $unset: { activeSlot: 1 } },
    { returnDocument: 'before' }
  );
  if (!before) return false;
  await SkillListingVersion.updateMany(
    // Defensive: never supersede the version the listing serves. Read from the pre-image, since a
    // concurrent approve could have moved the pointer since the caller read the listing.
    { listingId: String(listingId), reviewStatus: 'pending', _id: { $ne: before.currentApprovedVersionId } },
    { $set: { reviewStatus: 'superseded' } }
  );
  await closeOpenProposals(String(listingId));
  return true;
}

/** Closes every open proposal on a listing that left the market (withdrawn or delisted). */
export async function closeOpenProposals(listingId: string): Promise<void> {
  await SkillListingProposal.updateMany(
    { listingId, status: 'open' },
    { $set: { status: 'closed', decidedAt: new Date() } },
    { runValidators: true }
  );
}

/** Account deletion: withdraw every listing the user still has on the market. Returns how many. */
export async function withdrawAuthorListings(authorUserId: string): Promise<number> {
  const listings = await SkillListing.find(
    { authorUserId, deletedAt: null, status: { $nin: ['withdrawn', 'delisted'] } },
    { _id: 1 }
  ).lean();
  let withdrawn = 0;
  for (const { _id } of listings) {
    if (await withdrawListing(String(_id))) withdrawn += 1;
  }
  return withdrawn;
}

/** Skill deletion: withdraw every live listing of the skill, whoever authored it. Returns how many. */
export async function withdrawSkillListings(sourceSkillId: string): Promise<number> {
  const listings = await SkillListing.find(
    { sourceSkillId, deletedAt: null, status: { $nin: ['withdrawn', 'delisted'] } },
    { _id: 1 }
  ).lean();
  let withdrawn = 0;
  for (const { _id } of listings) {
    if (await withdrawListing(String(_id))) withdrawn += 1;
  }
  return withdrawn;
}

/** Space deletion: withdraw every live listing published to the Space. Returns how many. */
export async function withdrawSpaceListings(spaceId: string): Promise<number> {
  const listings = await SkillListing.find(
    { spaceId, visibility: 'space', deletedAt: null, status: { $nin: ['withdrawn', 'delisted'] } },
    { _id: 1 }
  ).lean();
  let withdrawn = 0;
  for (const { _id } of listings) {
    if (await withdrawListing(String(_id))) withdrawn += 1;
  }
  return withdrawn;
}

const HOUR_MS = 60 * 60 * 1000;

// The Request augmentation that declares `user` lives in apps/client/global.d.ts, outside this
// package's compilation.
const isAdminRequest = (req: object): boolean => !!(req as { user?: { isAdmin?: boolean } }).user?.isAdmin;

/**
 * Anti-spam for every scan-triggering route (publish, resubmit, rescan): a burst cap plus the
 * admin-set daily cap. Each scan may cost an LLM call, so this also bounds classifier spend.
 * Super-admins are exempt (seeding, moderation tests).
 */
export const submitRateLimits = () => [
  rateLimit({
    limit: req => (isAdminRequest(req) ? Infinity : 10),
    windowMs: HOUR_MS,
    bucket: 'skill-market-submit',
  }),
  rateLimit({
    limit: async req => (isAdminRequest(req) ? Infinity : (await loadMarketSettings()).dailySubmitLimit),
    windowMs: 24 * HOUR_MS,
    bucket: 'skill-market-submit-daily',
  }),
];

/** Imports per user, shared by the SPA import route and its v1 twin so they draw on one allowance. */
export const importRateLimit = () => rateLimit({ limit: 60, windowMs: HOUR_MS, bucket: 'skill-market-import' });

/**
 * Applies `submitRateLimits` from inside a handler, for a route that scans only on some requests (a
 * global-skill save that changes content). Shares the publish buckets, so saves and submissions
 * draw on one allowance. Throws the limiter's TooManyRequestsError when a cap is hit.
 */
export async function enforceSubmitRateLimits(
  req: Parameters<RequestHandler>[0],
  res: Parameters<RequestHandler>[1]
): Promise<void> {
  for (const limiter of submitRateLimits()) {
    const error = await new Promise<unknown>((resolve, reject) => {
      Promise.resolve(limiter(req, res, resolve)).catch(reject);
    });
    if (error) throw error;
  }
}
