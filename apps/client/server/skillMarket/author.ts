import {
  SkillBundle,
  SkillListing,
  SkillListingImport,
  SkillListingProposal,
  SkillListingReport,
  SkillListingVersion,
  skillRepository,
} from '@bike4mind/database';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  type ISkillListing,
  type ApiKeyExposureCeiling,
  type ISkillListingVersion,
  type SkillListingVisibility,
} from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { isDuplicateKeyError } from '@bike4mind/server-utils/utils/isDuplicateKeyError';
import type { TimeIdKeyset } from '@server/utils/cursorPagination';
import {
  findListing,
  loadMarketSettings,
  meetsPublicAccountAge,
  audienceIdsFor,
  adminAudienceIdsFor,
  canMaintainListing,
  userDisplayNames,
  validateListingTags,
  versionSubmitterId,
  withdrawListing,
  type MarketActor,
  type MarketAudience,
} from '@bike4mind/server-utils/skillMarket/market';
import { rescanVersion, submitListingVersion } from './submitVersion';
import { getOperationsClassifierLlm } from './classifySkill';
import { isSourceModified } from './sourceModified';
import {
  enforceSkillExposureCeiling,
  listingAudience,
  refuseUnderExposureCeiling,
} from '@server/skills/exposureCeiling';

/**
 * The author's side of the Skill Market, shared by the SPA routes under pages/api/skills/market/*
 * and their /api/v1 twins under pages/api/v1/skills/market/*. Each returns domain objects; the
 * routes render them (serializeListing for the SPA, publicView.ts for v1).
 */

export type MarketAuthor = MarketActor & { name?: string; username?: string; createdAt?: Date | string };

/** The calling API key's exposure ceiling (server/skills/exposureCeiling.ts); absent for a session. */
export type AuthorCredential = { exposureCeiling?: ApiKeyExposureCeiling };

const ALREADY_LISTED = 'This skill already has a listing. Submit a new version from My listings instead.';

/**
 * Create a listing from a skill the caller owns and submit its first version for the safety scan.
 * Returns the listing as stored after the scan, and the scanned version.
 */
export async function publishListing(
  user: MarketAuthor,
  input: {
    skillId: string;
    visibility: SkillListingVisibility;
    organizationId?: string;
    spaceId?: string;
    tags?: string[];
  },
  logger: Logger,
  credential: AuthorCredential = {}
) {
  const tags = validateListingTags(input.tags);

  const skill = await skillRepository.findById(input.skillId);
  // Only a user-scoped skill the caller owns can be published - never a shared, org or system one.
  if (!skill || skill.userId !== user.id) throw new NotFoundError('Skill not found');
  await enforceSkillExposureCeiling(
    credential.exposureCeiling,
    'Publishing this listing',
    listingAudience(input.visibility)
  );
  if (skill.importedFrom) {
    throw new BadRequestError("You can't republish a skill imported from the market");
  }

  const settings = await loadMarketSettings();

  if (input.visibility === 'organization') {
    if (!input.organizationId) throw new BadRequestError('Choose an organization');
    if (!(await audienceIdsFor(user.id)).orgIds.includes(input.organizationId)) {
      throw new ForbiddenError('You can only publish to organizations you belong to');
    }
  }
  if (input.visibility === 'space') {
    if (!input.spaceId) throw new BadRequestError('Choose a space');
    // Empty with EnableSpaces off, so the flag refuses here too.
    if (!(await audienceIdsFor(user.id)).spaceIds.includes(input.spaceId)) {
      throw new ForbiddenError('You can only publish to spaces you belong to');
    }
  }
  if (input.visibility === 'public' && !meetsPublicAccountAge(user, settings)) {
    throw new ForbiddenError(
      `New accounts can publish Public listings after ${settings.publicMinAccountAgeDays} days. Organization, Space and unlisted listings are available now.`
    );
  }

  // A moderator takedown is not the author's to undo by publishing the same skill again.
  const takenDown = await SkillListing.exists({
    authorUserId: user.id,
    sourceSkillId: skill.id,
    deletedAt: null,
    $or: [{ status: 'delisted' }, { status: 'withdrawn', hiddenByReports: true }],
  });
  if (takenDown) {
    throw new ForbiddenError(
      'This skill was removed from the Skill Market by moderators. Contact a moderator to have it restored.'
    );
  }

  const live = { authorUserId: user.id, status: { $nin: ['withdrawn', 'delisted'] as const }, deletedAt: null };
  if (await SkillListing.exists({ ...live, sourceSkillId: skill.id })) {
    throw new ConflictError(ALREADY_LISTED);
  }
  // Best-effort: two concurrent publishes of different skills can both pass this count.
  if ((await SkillListing.countDocuments(live)) >= settings.maxListingsPerUser) {
    throw new BadRequestError(`You can have at most ${settings.maxListingsPerUser} active listings`);
  }

  let created;
  try {
    created = await SkillListing.create({
      sourceSkillId: skill.id,
      authorUserId: user.id,
      authorName: (user.name || user.username || 'A Bike4Mind user').slice(0, 200),
      visibility: input.visibility,
      ...(input.visibility === 'organization' ? { organizationId: input.organizationId } : {}),
      ...(input.visibility === 'space' ? { spaceId: input.spaceId } : {}),
      tags,
      name: skill.name,
      description: skill.description,
    });
  } catch (error) {
    // The partial unique index on (authorUserId, sourceSkillId) settles a concurrent publish.
    if (isDuplicateKeyError(error)) throw new ConflictError(ALREADY_LISTED);
    throw error;
  }
  const listing = created.toJSON() as unknown as ISkillListing;

  let version;
  try {
    version = await submitListingVersion(
      listing,
      skill,
      { settings, getClassifier: () => getOperationsClassifierLlm(logger, user.id) },
      { submittedByUserId: user.id }
    );
  } catch (error) {
    // Don't leave an empty listing holding a slot. Soft delete by hand: the plugin's deleteOne
    // would leave `activeSlot` set, so the unique index would still block a retry.
    try {
      if (!(await SkillListingVersion.exists({ listingId: listing.id }))) {
        await SkillListing.updateOne(
          { _id: listing.id },
          { $set: { deletedAt: new Date() }, $unset: { activeSlot: 1 } }
        );
      }
    } catch (cleanupError) {
      // Surface the submit failure, not the cleanup's.
      logger.error(`[SKILL_MARKET] publish cleanup failed listing=${listing.id}`, cleanupError);
    }
    throw error;
  }

  const fresh = await SkillListing.findById(listing.id);
  return { listing: fresh!, version };
}

async function requireAudienceMembership(userId: string, listing: ISkillListing): Promise<void> {
  if (listing.visibility !== 'organization' && listing.visibility !== 'space') return;
  const audience = await audienceIdsFor(userId);
  if (listing.visibility === 'organization' && !audience.orgIds.includes(listing.organizationId ?? '')) {
    throw new ForbiddenError('You can only publish to organizations you belong to');
  }
  if (listing.visibility === 'space' && !audience.spaceIds.includes(listing.spaceId ?? '')) {
    throw new ForbiddenError('You can only publish to spaces you belong to');
  }
}

export type SubmitVersionInput = {
  tags?: string[];
  /** A maintainer's imported copy to submit instead of the author's source skill. */
  fromSkillId?: string;
  /** Confirms replacing a live or waiting version that someone else submitted. */
  overwrite?: boolean;
};

/**
 * Refuse a submit that would silently undo someone else's work: a live version the caller did not
 * base theirs on (`stale_base`), or another person's version waiting for review (`pending_by_other`).
 * With `proposalId`, a pending version from a different proposal counts even when the caller
 * submitted it. `overwrite` clears both.
 */
export async function guardAgainstOverwrite(
  listing: ISkillListing,
  callerId: string,
  baseVersionId: string | undefined,
  overwrite: boolean | undefined,
  proposalId?: string
) {
  const [live, pending] = await Promise.all([
    listing.currentApprovedVersionId ? SkillListingVersion.findById(listing.currentApprovedVersionId) : null,
    listing.pendingVersionId ? SkillListingVersion.findById(listing.pendingVersionId) : null,
  ]);
  const submitterOf = (v: { submittedByUserId?: string }) => versionSubmitterId(v, listing.authorUserId);
  // A maintainer's copy base does not advance after their own submit, so their own plain live version is not stale.
  const ownPlainLive = live && proposalId === undefined && !live.proposalId && submitterOf(live) === callerId;
  const staleLive = live && !ownPlainLive && String(live.id) !== baseVersionId ? live : null;
  const pendingByOther =
    pending &&
    pending.reviewStatus === 'pending' &&
    (submitterOf(pending) !== callerId || (pending.proposalId ?? undefined) !== proposalId)
      ? pending
      : null;
  if (!overwrite && (staleLive || pendingByOther)) {
    const names = await userDisplayNames([staleLive, pendingByOther].flatMap(v => (v ? [submitterOf(v)] : [])));
    const nameOf = (v: { submittedByUserId?: string }) => names.get(submitterOf(v)) ?? 'someone else';
    if (staleLive) {
      const alsoPending = pendingByOther
        ? ` A version from ${nameOf(pendingByOther)} is also waiting for review and would be replaced.`
        : '';
      throw new ConflictError(
        `${nameOf(staleLive)} published v${staleLive.version}, which is newer than the version your copy is based on.${alsoPending} Submitting will replace their changes.`,
        { code: 'stale_base', liveVersion: staleLive.version, submittedBy: nameOf(staleLive) }
      );
    }
    throw new ConflictError(
      `${nameOf(pendingByOther!)} has v${pendingByOther!.version} waiting for review. Submitting will replace it.`,
      { code: 'pending_by_other', pendingVersion: pendingByOther!.version, submittedBy: nameOf(pendingByOther!) }
    );
  }
}

/**
 * Submit a new version, scanned and tiered like the first one; until it is approved, everyone keeps
 * seeing and importing the previous approved version. The author submits their source skill; an
 * administrator of an Organization or Space listing's audience submits their imported copy of it
 * (`fromSkillId`), which must be based on the listing. Public and unlisted listings are author-only.
 */
export async function submitNewVersion(
  user: MarketActor,
  listingId: string,
  input: SubmitVersionInput,
  logger: Logger,
  credential: AuthorCredential = {}
) {
  const listing = await findListing(listingId);
  if (!listing) throw new NotFoundError('Listing not found');
  const isAuthor = listing.authorUserId === user.id;
  if (!isAuthor && !input.fromSkillId) throw new ForbiddenError('Only the author can submit a new version');
  if (!canMaintainListing(user.id, listing, await adminAudienceIdsFor(user.id))) {
    throw new ForbiddenError(
      'Only the author or an administrator of its organization or Space can submit a new version'
    );
  }
  if (listing.status === 'withdrawn' || listing.status === 'delisted') {
    throw new ConflictError('This listing no longer accepts new versions');
  }
  // Membership is checked at publish time but can lapse afterwards. An Organization or Space listing
  // must not keep auto-publishing into an audience its author has been removed from.
  await requireAudienceMembership(user.id, listing);
  // A clean version goes live to the listing's audience at once.
  await enforceSkillExposureCeiling(
    credential.exposureCeiling,
    'Submitting a version of this listing',
    listingAudience(listing.visibility)
  );

  let skill;
  let baseVersionId: string | undefined;
  if (input.fromSkillId) {
    skill = await skillRepository.findById(input.fromSkillId);
    if (!skill || skill.userId !== user.id || skill.deletedAt || skill.importedFrom?.listingId !== String(listing.id)) {
      throw new NotFoundError('Imported copy not found');
    }
    baseVersionId = skill.importedFrom.versionId;
  } else {
    skill = await skillRepository.findById(listing.sourceSkillId);
    if (!skill || skill.userId !== user.id || skill.deletedAt) {
      throw new NotFoundError('The skill this listing was published from no longer exists');
    }
    baseVersionId = listing.authorBaseVersionId ?? listing.currentApprovedVersionId ?? undefined;
  }

  const validTags = input.tags ? validateListingTags(input.tags) : undefined;
  await guardAgainstOverwrite(listing, user.id, baseVersionId, input.overwrite);

  const version = await submitListingVersion(
    listing,
    skill,
    { getClassifier: () => getOperationsClassifierLlm(logger, user.id) },
    {
      submittedByUserId: user.id,
      ...(baseVersionId ? { baseVersionId } : {}),
      ...(input.fromSkillId ? { name: listing.name } : {}),
    }
  );
  // Only after the submit is accepted, so a refused resubmit leaves the listing untouched.
  if (validTags) await SkillListing.updateOne({ _id: listing.id }, { $set: { tags: validTags } });
  const fresh = await SkillListing.findById(listing.id);
  return { listing: fresh!, version };
}

/** The author or the version's submitter retries a scan that errored or stalled. */
export async function rescanOwnVersion(
  user: MarketActor,
  versionId: string,
  logger: Logger,
  credential: AuthorCredential = {}
) {
  const version = await SkillListingVersion.findById(versionId).catch(() => null);
  if (!version) throw new NotFoundError('Version not found');
  const listing = await findListing(version.listingId);
  if (!listing || (listing.authorUserId !== user.id && versionSubmitterId(version, listing.authorUserId) !== user.id)) {
    throw new ForbiddenError('Only the author or the submitter can rescan');
  }
  if (!canMaintainListing(user.id, listing, await adminAudienceIdsFor(user.id))) {
    throw new ForbiddenError('Only the author or an administrator of its organization or Space can rescan');
  }
  // A rescan can turn an unpublished Organization or Space version live, so the caller's membership
  // must still hold at this point too.
  await requireAudienceMembership(user.id, listing);
  await enforceSkillExposureCeiling(
    credential.exposureCeiling,
    'Rescanning a version of this listing',
    listingAudience(listing.visibility)
  );

  return rescanVersion(listing, String(version._id), {
    getClassifier: () => getOperationsClassifierLlm(logger, user.id),
  });
}

/**
 * Copy the live approved snapshot into the author's source skill (keeping the skill's own name) and
 * move the author's base to it, so their next submit does not trip `stale_base`. Refuses with
 * `source_changed` over an edited source skill unless `confirmed`.
 */
export async function pullLiveIntoSource(userId: string, listingId: string, confirmed = false) {
  const listing = await findListing(listingId);
  if (!listing) throw new NotFoundError('Listing not found');
  if (listing.authorUserId !== userId) throw new ForbiddenError('Only the author can pull the live version');
  const live = listing.currentApprovedVersionId
    ? await SkillListingVersion.findById(listing.currentApprovedVersionId)
    : null;
  if (!live || listing.status !== 'approved' || listing.hiddenByReports) {
    throw new ConflictError('This listing has no live version to pull');
  }

  const skill = await skillRepository.findById(listing.sourceSkillId);
  if (!skill || skill.userId !== userId || skill.deletedAt) {
    throw new NotFoundError('The skill this listing was published from no longer exists');
  }
  if (skill.isGlobalRead || skill.isGlobalWrite) {
    throw new BadRequestError(
      'This skill is shared with everyone, so it cannot be updated from the market. Edit it directly instead.'
    );
  }

  // The client's own check can be stale (an edit from another tab), so the server decides too.
  if (!confirmed && (await isSourceModified(listing, skill)) !== false) {
    throw new ConflictError('Your skill has edits that are not in the live version. Pulling will replace them.', {
      code: 'source_changed',
    });
  }

  const snap = live.snapshot;
  // Explicit '' / [] (not undefined) so the pull clears fields the live version dropped.
  const updated = await skillRepository.updateIfNonGlobal(
    {
      id: skill.id,
      description: snap.description,
      body: snap.body,
      argumentHint: snap.argumentHint ?? '',
      allowedTools: snap.allowedTools ?? [],
      claudeCodeAllowedTools: snap.claudeCodeAllowedTools ?? [],
      claudeCodeModel: snap.claudeCodeModel ?? '',
      disableModelInvocation: Boolean(snap.disableModelInvocation),
      files: snap.files ?? [],
    },
    { returnDocument: 'after' }
  );
  if (!updated) throw new ConflictError('The skill changed while pulling; try again.');
  await SkillListing.updateOne(
    { _id: listing.id },
    { $set: { authorBaseVersionId: String(live.id) } },
    { runValidators: true }
  );
  return { skill: { id: String(updated.id), name: updated.name }, version: live.version };
}

/** The author withdraws the listing (see `withdrawListing`). */
export async function withdrawOwnListing(
  userId: string,
  listingId: string,
  credential: AuthorCredential = {}
): Promise<void> {
  const listing = await findListing(listingId);
  if (!listing) throw new NotFoundError('Listing not found');
  if (listing.authorUserId !== userId) throw new ForbiddenError('Only the author can withdraw a listing');
  refuseUnderExposureCeiling(credential.exposureCeiling, 'Withdrawing a Skill Market listing');

  if (!(await withdrawListing(listing.id))) throw new ConflictError('This listing is already withdrawn or delisted');
}

/**
 * The author permanently deletes a withdrawn listing and everything keyed to it. Live, held,
 * delisted and report-hidden listings are refused: the last two keep blocking a republish after a
 * takedown. So is a listing with open reports, which moderators have not yet reviewed. Importers keep their copies (`marketStatus` reads a missing listing as removed).
 */
export async function deleteOwnWithdrawnListing(userId: string, listingId: string): Promise<void> {
  const listing = await findListing(listingId);
  if (!listing) throw new NotFoundError('Listing not found');
  if (listing.authorUserId !== userId) throw new ForbiddenError('Only the author can delete a listing');

  if (await SkillListingReport.exists({ listingId: String(listing.id), status: 'open' })) {
    throw new ConflictError('This listing has open reports and cannot be deleted until they are reviewed');
  }

  // One atomic delete so a concurrent restore or moderation action cannot slip between check and delete.
  // hardDelete: the soft-delete plugin would otherwise only stamp deletedAt, keeping shareToken
  // and claudePluginName reserved.
  const deleted = await SkillListing.findOneAndDelete(
    {
      _id: listing.id,
      authorUserId: userId,
      status: 'withdrawn',
      hiddenByReports: { $ne: true },
      deletedAt: null,
    },
    { hardDelete: true }
  );
  if (!deleted) throw new ConflictError('Only a withdrawn listing can be deleted permanently');

  const id = String(listing.id);
  await Promise.all([
    SkillListingVersion.deleteMany({ listingId: id }),
    SkillListingImport.deleteMany({ listingId: id }),
    SkillListingProposal.deleteMany({ listingId: id }),
    SkillListingReport.deleteMany({ listingId: id }),
    SkillBundle.updateMany({ listingIds: id }, { $pull: { listingIds: id } }),
  ]);
}

/**
 * Each listing's 5 newest versions (findings and review notes included, snapshot bodies not), one
 * bounded query per listing: a shared sort+limit would let a listing with many versions crowd the
 * others out of the page. A version someone other than the author submitted carries `submittedByName`.
 */
async function recentVersionsByListing(listings: Array<{ _id: unknown; authorUserId: string }>) {
  const perListing = await Promise.all(
    listings.map(l =>
      SkillListingVersion.find({ listingId: String(l._id) })
        .sort({ version: -1 })
        .select('-snapshot.body -snapshot.files')
        .limit(5)
    )
  );
  const authorOf = new Map(listings.map(l => [String(l._id), l.authorUserId]));
  const versions = perListing.flat().map(v => v.toJSON() as unknown as ISkillListingVersion);
  const names = await userDisplayNames(
    versions.flatMap(v =>
      v.submittedByUserId && v.submittedByUserId !== authorOf.get(v.listingId) ? [v.submittedByUserId] : []
    )
  );
  const byListing = new Map<string, Array<ISkillListingVersion & { submittedByName?: string }>>();
  for (const v of versions) {
    const name =
      v.submittedByUserId && v.submittedByUserId !== authorOf.get(v.listingId)
        ? names.get(v.submittedByUserId)
        : undefined;
    byListing.set(v.listingId, [...(byListing.get(v.listingId) ?? []), name ? { ...v, submittedByName: name } : v]);
  }
  return byListing;
}

/**
 * The caller's listings, newest first, each with its recent versions. `next` is the keyset to
 * resume after, null on the last page.
 */
export async function listMyListings(
  userId: string,
  { limit, after, sourceSkillId }: { limit: number; after?: TimeIdKeyset; sourceSkillId?: string }
) {
  const filter: Record<string, unknown> = { authorUserId: userId, deletedAt: null };
  if (sourceSkillId) filter.sourceSkillId = sourceSkillId;
  if (after) {
    filter.$or = [{ createdAt: { $lt: after.at } }, { createdAt: after.at, _id: { $lt: after.id } }];
  }
  const rows = await SkillListing.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1);
  const listings = rows.slice(0, limit);
  const byListing = await recentVersionsByListing(listings);

  const last = listings.at(-1);
  return {
    listings: listings.map(listing => ({ listing, versions: byListing.get(String(listing._id)) ?? [] })),
    next: rows.length > limit && last ? { at: last.createdAt as Date, id: String(last._id) } : null,
  };
}

/** Live Organization and Space listings the caller administers but did not write, newest first. */
export async function listMaintainedListings(userId: string, adminAudience: MarketAudience, limit: number) {
  if (adminAudience.orgIds.length === 0 && adminAudience.spaceIds.length === 0) return [];
  const listings = await SkillListing.find({
    authorUserId: { $ne: userId },
    deletedAt: null,
    status: { $nin: ['withdrawn', 'delisted'] },
    $or: [
      { visibility: 'organization', organizationId: { $in: adminAudience.orgIds } },
      { visibility: 'space', spaceId: { $in: adminAudience.spaceIds } },
    ],
  })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit);
  const byListing = await recentVersionsByListing(listings);
  return listings.map(listing => ({ listing, versions: byListing.get(String(listing._id)) ?? [] }));
}
