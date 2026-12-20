import mongoose from 'mongoose';
import {
  SkillListing,
  SkillListingProposal,
  SkillListingVersion,
  skillRepository,
  type ISkillListingProposalDocument,
} from '@bike4mind/database';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  type ISkillListing,
  type ISkillListingProposal,
  type ISkillSnapshot,
} from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { isDuplicateKeyError } from '@bike4mind/server-utils/utils/isDuplicateKeyError';
import {
  adminAudienceIdsFor,
  audienceAdminUserIds,
  audienceIdsFor,
  canMaintainListing,
  findListing,
  notifyUser,
  skillContentHash,
  toSnapshot,
  userDisplayNames,
  type MarketActor,
  type MarketAudience,
} from '@bike4mind/server-utils/skillMarket/market';
import { guardAgainstOverwrite } from './author';
import { submitListingVersion } from './submitVersion';
import { getOperationsClassifierLlm } from './classifySkill';

/**
 * Proposals: an audience member offers their edited copy of a Space or organization listing as a new
 * version. A maintainer (see `canMaintainListing`) accepts it through the normal submit, scan and
 * review path, or declines it.
 */

const QUEUE_LIMIT = 100;

const isHostedListing = (listing: ISkillListing) =>
  listing.visibility === 'organization' || listing.visibility === 'space';

const isLive = (listing: ISkillListing) => listing.status !== 'withdrawn' && listing.status !== 'delisted';

function isMember(listing: ISkillListing, audience: MarketAudience): boolean {
  return listing.visibility === 'organization'
    ? audience.orgIds.includes(listing.organizationId ?? '')
    : audience.spaceIds.includes(listing.spaceId ?? '');
}

const toPlain = (doc: ISkillListingProposalDocument) => doc.toJSON() as unknown as ISkillListingProposal;

const renderProposal = (proposal: ISkillListingProposal, names: Map<string, string>) => ({
  ...proposal,
  proposerName: names.get(proposal.proposerUserId) ?? 'A Bike4Mind user',
});

/** Create the caller's open proposal for a listing, or replace its snapshot, base and note. */
export async function proposeUpdate(
  user: MarketActor & { name?: string; username?: string },
  listingId: string,
  input: { skillId: string; note?: string }
) {
  const listing = await findListing(listingId);
  if (!listing) throw new NotFoundError('Listing not found');
  if (!isHostedListing(listing)) {
    throw new ForbiddenError('Updates can only be proposed to Organization and Space listings');
  }
  if (!isLive(listing)) throw new ConflictError('This listing no longer accepts updates');
  if (listing.authorUserId === user.id) {
    throw new ForbiddenError('You wrote this listing; submit a new version instead');
  }
  if (canMaintainListing(user.id, listing, await adminAudienceIdsFor(user.id))) {
    throw new ForbiddenError('You maintain this listing; submit a new version instead');
  }
  if (!isMember(listing, await audienceIdsFor(user.id))) {
    throw new ForbiddenError('Only members of the listing audience can propose an update');
  }

  const skill = await skillRepository.findById(input.skillId);
  if (!skill || skill.userId !== user.id || skill.deletedAt || skill.importedFrom?.listingId !== String(listing.id)) {
    throw new NotFoundError('Imported copy not found');
  }
  const contentHash = skillContentHash(skill);
  if (contentHash === skill.importedFrom.contentHash) {
    throw new BadRequestError('Your copy has no changes since you imported it');
  }
  const heldIds = [listing.currentApprovedVersionId, listing.pendingVersionId].filter(
    (id): id is string => Boolean(id) && mongoose.isObjectIdOrHexString(id as string)
  );
  if (heldIds.length > 0 && (await SkillListingVersion.exists({ _id: { $in: heldIds }, contentHash }))) {
    throw new BadRequestError('Your copy already matches the live version or the one waiting for review');
  }

  const fields = {
    skillId: String(skill.id),
    baseVersionId: skill.importedFrom.versionId,
    snapshot: { ...toSnapshot(skill), name: listing.name },
    contentHash,
    note: input.note || undefined,
  };
  const open = { listingId: String(listing.id), proposerUserId: user.id, status: 'open' as const };
  const replace = () =>
    SkillListingProposal.findOneAndUpdate(
      open,
      { $set: { ...fields, note: fields.note ?? '' } },
      { returnDocument: 'after', runValidators: true }
    );

  let proposal = await replace();
  if (proposal) return { proposal: toPlain(proposal), created: false };
  try {
    proposal = await SkillListingProposal.create({ ...open, ...fields });
  } catch (error) {
    // A concurrent propose from the same user created the open row first; replace theirs.
    if (!isDuplicateKeyError(error)) throw error;
    proposal = await replace();
    if (!proposal) throw error;
    return { proposal: toPlain(proposal), created: false };
  }

  const recipients = [...new Set([listing.authorUserId, ...(await audienceAdminUserIds(listing))])].filter(
    id => id !== user.id
  );
  const proposer = user.name || user.username || 'A member';
  await Promise.all(
    recipients.map(id =>
      notifyUser(
        id,
        `${proposer} proposed an update to /${listing.name}`,
        'Open Skills > Market > Review > Proposals to see the changes and accept or decline them.'
      )
    )
  );
  return { proposal: toPlain(proposal), created: true };
}

/** All proposals on a listing for a maintainer; anyone else sees only their own. */
export async function listListingProposals(user: MarketActor, listingId: string) {
  const listing = await findListing(listingId);
  if (!listing) throw new NotFoundError('Listing not found');
  const maintainer = canMaintainListing(user.id, listing, await adminAudienceIdsFor(user.id));
  const rows = await SkillListingProposal.find({
    listingId: String(listing.id),
    ...(maintainer ? {} : { proposerUserId: user.id }),
  })
    .sort({ createdAt: -1 })
    .limit(QUEUE_LIMIT);
  const proposals = rows.map(toPlain);
  const names = await userDisplayNames(proposals.map(p => p.proposerUserId));
  return proposals.map(p => renderProposal(p, names));
}

export type ProposalDecision =
  | { action: 'accept'; contentHash: string; overwrite?: boolean; note?: string }
  | { action: 'decline'; contentHash: string; note: string }
  | { action: 'withdraw' };

/**
 * The proposer withdraws; a maintainer accepts or declines. Every outcome first moves the row off
 * `open` with a status CAS, so concurrent decisions serialize and only one wins. Accept claims the
 * row before it submits, because the scan runs for seconds and two accepts must not each create a
 * version; a failed submit hands the claim back and the proposal stays open.
 */
export async function decideProposal(
  user: MarketActor,
  proposalId: string,
  decision: ProposalDecision,
  logger: Logger
) {
  const doc = mongoose.isObjectIdOrHexString(proposalId) ? await SkillListingProposal.findById(proposalId) : null;
  if (!doc) throw new NotFoundError('Proposal not found');
  const proposal = toPlain(doc);
  const gone = () => new ConflictError('This proposal was already decided or closed');
  if (proposal.status !== 'open') throw gone();

  if (decision.action === 'withdraw') {
    if (proposal.proposerUserId !== user.id) throw new ForbiddenError('Only the proposer can withdraw a proposal');
    const stamped = await SkillListingProposal.findOneAndUpdate(
      { _id: proposalId, status: 'open' },
      { $set: { status: 'withdrawn', decidedByUserId: user.id, decidedAt: new Date() } },
      { returnDocument: 'after', runValidators: true }
    );
    if (!stamped) throw gone();
    return toPlain(stamped);
  }

  const listing = await findListing(proposal.listingId);
  if (!listing) throw new NotFoundError('Listing not found');
  if (!isHostedListing(listing) || !canMaintainListing(user.id, listing, await adminAudienceIdsFor(user.id))) {
    throw new ForbiddenError('Only the author or an administrator of its organization or Space can decide a proposal');
  }
  if (!isLive(listing)) throw gone();
  // The proposer can replace an open proposal, so the decision is pinned to the content the reviewer saw.
  const changed = () =>
    new ConflictError('This proposal changed since you opened it. Reload to review the new content.', {
      code: 'proposal_changed',
    });
  if (decision.contentHash !== proposal.contentHash) throw changed();
  const changedOrGone = async () => {
    const now = await SkillListingProposal.findById(proposalId).select('status contentHash').lean();
    return now?.status === 'open' && now.contentHash !== decision.contentHash ? changed() : gone();
  };

  if (decision.action === 'decline') {
    const stamped = await SkillListingProposal.findOneAndUpdate(
      { _id: proposalId, status: 'open', contentHash: decision.contentHash },
      { $set: { status: 'declined', decidedByUserId: user.id, decidedAt: new Date(), decisionNote: decision.note } },
      { returnDocument: 'after', runValidators: true }
    );
    if (!stamped) throw await changedOrGone();
    await notifyUser(
      proposal.proposerUserId,
      `Your proposed update to /${listing.name} was declined`,
      `Note from the reviewer: ${decision.note}`
    );
    return toPlain(stamped);
  }

  if (!isMember(listing, await audienceIdsFor(proposal.proposerUserId))) {
    await SkillListingProposal.updateOne(
      { _id: proposalId, status: 'open' },
      { $set: { status: 'closed' } },
      { runValidators: true }
    );
    throw new ConflictError('The proposer is no longer a member of this audience, so the proposal was closed', {
      code: 'proposer_left',
    });
  }

  await guardAgainstOverwrite(listing, user.id, proposal.baseVersionId, decision.overwrite, proposalId);
  const claimed = await SkillListingProposal.findOneAndUpdate(
    { _id: proposalId, status: 'open', contentHash: decision.contentHash },
    {
      $set: {
        status: 'accepted',
        decidedByUserId: user.id,
        decidedAt: new Date(),
        ...(decision.note ? { decisionNote: decision.note } : {}),
      },
    },
    { returnDocument: 'after', runValidators: true }
  );
  if (!claimed) throw await changedOrGone();

  let version;
  try {
    version = await submitListingVersion(
      listing,
      proposal.snapshot,
      { getClassifier: () => getOperationsClassifierLlm(logger, user.id) },
      {
        submittedByUserId: user.id,
        baseVersionId: proposal.baseVersionId,
        proposalId,
        name: listing.name,
      }
    );
  } catch (error) {
    await releaseClaim(proposalId, user.id, logger);
    throw error;
  }

  // Live, rejected, failed and superseded outcomes already told the proposer; a version waiting for review
  // or for a maintainer to retry its errored scan has not.
  if (version.reviewStatus === 'pending') {
    await notifyUser(
      proposal.proposerUserId,
      `Your proposed update to /${listing.name} was accepted`,
      'It is waiting for review. You will hear again when it is decided.'
    );
  } else if (version.scanStatus === 'error') {
    await notifyUser(
      proposal.proposerUserId,
      `Your proposed update to /${listing.name} was accepted`,
      'The safety scan could not finish. A maintainer has to retry it before it can go live.'
    );
  }

  const result = await SkillListingProposal.findOneAndUpdate(
    { _id: proposalId, status: 'accepted' },
    { $set: { resultVersionId: version.id } },
    { returnDocument: 'after', runValidators: true }
  );
  return toPlain(result ?? claimed);
}

/** Put a claimed proposal back to open after its submit failed; closed if the proposer opened a new one meanwhile. */
async function releaseClaim(proposalId: string, userId: string, logger: Logger) {
  const claim = {
    _id: proposalId,
    status: 'accepted' as const,
    decidedByUserId: userId,
    resultVersionId: { $exists: false },
  };
  const reopen = { $set: { status: 'open' }, $unset: { decidedByUserId: 1, decidedAt: 1, decisionNote: 1 } };
  try {
    await SkillListingProposal.updateOne(claim, reopen, { runValidators: true });
  } catch (error) {
    if (!isDuplicateKeyError(error)) {
      logger.error(`[SKILL_MARKET] could not reopen proposal ${proposalId}`, error);
      return;
    }
    await SkillListingProposal.updateOne(claim, { $set: { status: 'closed' } }, { runValidators: true });
  }
}

/** Hosted, live listings whose proposals the caller can decide: ones they wrote, plus those of orgs and Spaces they administer. */
const decidableListingsFilter = (user: MarketActor, adminAudience: MarketAudience) => ({
  deletedAt: null,
  status: { $nin: ['withdrawn', 'delisted'] as const },
  $or: [
    { visibility: { $in: ['organization', 'space'] as const }, authorUserId: user.id },
    { visibility: 'organization' as const, organizationId: { $in: adminAudience.orgIds } },
    { visibility: 'space' as const, spaceId: { $in: adminAudience.spaceIds } },
  ],
});

/** Whether the caller can decide proposals on at least one listing, even with none open. */
export async function canDecideProposals(user: MarketActor, adminAudience: MarketAudience): Promise<boolean> {
  return Boolean(await SkillListing.exists(decidableListingsFilter(user, adminAudience)));
}

/** Open proposals on every listing the caller can decide. */
export async function listProposalQueue(user: MarketActor, adminAudience: MarketAudience) {
  const listings = await SkillListing.find(decidableListingsFilter(user, adminAudience)).select('_id').lean();
  const listingIds = listings.map(l => String(l._id));
  if (listingIds.length === 0) return [];

  const proposals = (
    await SkillListingProposal.find({ listingId: { $in: listingIds }, status: 'open' })
      .sort({ createdAt: 1, _id: 1 })
      .limit(QUEUE_LIMIT)
  ).map(toPlain);
  const listingDocs = await SkillListing.find({ _id: { $in: proposals.map(p => p.listingId) } });
  const listingById = new Map(listingDocs.map(l => [String(l._id), l.toJSON() as unknown as ISkillListing]));

  const versionIds = [
    ...new Set([
      ...proposals.map(p => p.baseVersionId),
      ...[...listingById.values()].flatMap(l => (l.currentApprovedVersionId ? [l.currentApprovedVersionId] : [])),
    ]),
  ].filter(id => mongoose.isObjectIdOrHexString(id));
  const versions = await SkillListingVersion.find({ _id: { $in: versionIds } }).select(
    'version snapshot.name snapshot.description snapshot.body snapshot.claudeCodeModel snapshot.argumentHint snapshot.disableModelInvocation snapshot.allowedTools snapshot.claudeCodeAllowedTools snapshot.files'
  );
  const versionById = new Map(
    versions.map(v => [String(v._id), v.toJSON() as unknown as { version: number; snapshot: ISkillSnapshot }])
  );
  const names = await userDisplayNames(proposals.map(p => p.proposerUserId));

  return proposals.flatMap(proposal => {
    const listing = listingById.get(proposal.listingId);
    if (!listing) return [];
    const live = listing.currentApprovedVersionId ? versionById.get(listing.currentApprovedVersionId) : undefined;
    return [
      {
        proposal: renderProposal(proposal, names),
        listing: { id: String(listing.id), name: listing.name, visibility: listing.visibility },
        live: live
          ? {
              version: live.version,
              body: live.snapshot.body,
              description: live.snapshot.description,
              claudeCodeModel: live.snapshot.claudeCodeModel,
              argumentHint: live.snapshot.argumentHint,
              disableModelInvocation: live.snapshot.disableModelInvocation,
              allowedTools: live.snapshot.allowedTools ?? [],
              claudeCodeAllowedTools: live.snapshot.claudeCodeAllowedTools ?? [],
              files: live.snapshot.files ?? [],
            }
          : null,
        baseVersion: versionById.get(proposal.baseVersionId)?.version ?? null,
        stale: Boolean(listing.currentApprovedVersionId && listing.currentApprovedVersionId !== proposal.baseVersionId),
      },
    ];
  });
}

/** Open proposal counts per listing, for the My listings rows. */
export async function openProposalCounts(listingIds: string[]): Promise<Map<string, number>> {
  if (listingIds.length === 0) return new Map();
  const rows = await SkillListingProposal.aggregate<{ _id: string; count: number }>([
    { $match: { listingId: { $in: listingIds }, status: 'open' } },
    { $group: { _id: '$listingId', count: { $sum: 1 } } },
  ]);
  return new Map(rows.map(r => [r._id, r.count]));
}
