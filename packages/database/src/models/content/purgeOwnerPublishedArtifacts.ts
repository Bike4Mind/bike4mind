import type { PublishScopeTier, PublishSourceKind, PublishVisibility } from '@bike4mind/common';
import { Types, type QueryFilter } from 'mongoose';
import { User } from '../auth/UserModel';
import { Organization, orgMembershipFilter } from '../infra/admin/OrganizationModel';
import { Annotation } from './AnnotationModel';
import { UNLISTED_FROM_EXPLORE } from './exploreListedFilter';
import {
  PERSONAL_PUBLICATION_FILTER,
  PublishedArtifact,
  type IPublishedArtifactDocument,
} from './PublishedArtifactModel';
import { PublishedArtifactReaction } from './PublishedArtifactReactionModel';
import { PublishedArtifactReport } from './PublishedArtifactReportModel';
import { PublishedArtifactViewAuditModel } from './PublishedArtifactViewAuditModel';

/** The fields a caller needs to purge the CDN for an artifact this run removed. */
export interface PurgedPublishedArtifact {
  publicId: string;
  tier: PublishScopeTier;
  scopeId: string;
  slug: string;
  visibility: PublishVisibility;
  source: { kind: PublishSourceKind };
}

/** An org-tier artifact handed to `ownerId`, its last publisher, instead of being removed. */
export interface TransferredPublishedArtifact extends PurgedPublishedArtifact {
  ownerId: string;
  /** The handover took it out of Explore. */
  wasListedInExplore: boolean;
}

export interface PurgeOwnerPublishedArtifactsResult {
  /** Artifacts that were live before this call and are now soft-deleted. */
  artifacts: PurgedPublishedArtifact[];
  /** Org-tier artifacts that stay live under their last publisher. */
  transferred: TransferredPublishedArtifact[];
  annotations: number;
  reports: number;
  viewAudits: number;
}

const OBJECT_ID_HEX = /^[a-f0-9]{24}$/i;

/** The subset of `ids` with no row in the users collection. A non-ObjectId id can never match one. */
export async function findMissingUserIds(ids: string[]): Promise<string[]> {
  const valid = ids.filter(id => OBJECT_ID_HEX.test(id));
  const existing = await User.collection
    .find({ _id: { $in: valid.map(id => new Types.ObjectId(id)) } }, { projection: { _id: 1 } })
    .toArray();
  const found = new Set(existing.map(u => String(u._id)));
  return ids.filter(id => !found.has(id));
}

/**
 * The live org-tier artifacts of `ownerId` that someone else published last (an admin republish
 * keeps the original ownerId and only moves `lastPublishedBy`, see
 * apps/client/pages/api/publish/artifact/finalize.ts) and that should outlive the owner's
 * account, so the org's page does not go down with whoever first published it. Only a last
 * publisher that still exists AND is still a
 * member of the artifact's organization qualifies: `ownerId` grants full management of the page
 * (visibility, share links, delete) with no further membership check, so handing it to someone
 * who has since left the org would give an outsider control of the org's page.
 */
export async function findTransferableOrgArtifacts(ownerId: string): Promise<TransferredPublishedArtifact[]> {
  const candidates = await PublishedArtifact.find({
    ownerId,
    ...PERSONAL_PUBLICATION_FILTER,
    tier: 'organization',
    deletedAt: null,
    ownerOnly: { $ne: true },
    lastPublishedBy: { $nin: [null, ownerId] },
  })
    .select('publicId tier scopeId slug visibility source.kind lastPublishedBy listedInExplore')
    .lean<(PurgedPublishedArtifact & { lastPublishedBy: string; listedInExplore?: boolean })[]>();
  if (candidates.length === 0) return [];

  const publisherIds = [...new Set(candidates.map(a => a.lastPublishedBy))].filter(id => OBJECT_ID_HEX.test(id));
  const publishers = await User.collection
    .find({ _id: { $in: publisherIds.map(id => new Types.ObjectId(id)) } }, { projection: { _id: 1 } })
    .toArray();
  const livePublisherIds = new Set(publishers.map(u => String(u._id)));
  const publishedByMember = await Promise.all(
    candidates.map(
      async a =>
        livePublisherIds.has(a.lastPublishedBy) &&
        (await Organization.exists({ _id: a.scopeId, ...orgMembershipFilter(a.lastPublishedBy) })) !== null
    )
  );
  return candidates
    .filter((_, index) => publishedByMember[index])
    .map(({ publicId, tier, scopeId, slug, visibility, source, lastPublishedBy, listedInExplore }) => ({
      publicId,
      tier,
      scopeId,
      slug,
      visibility,
      source: { kind: source.kind },
      ownerId: lastPublishedBy,
      wasListedInExplore: !!listedInExplore,
    }));
}

/**
 * Remove everything a user has published under their own name, for when the account itself is going away.
 * Official posts belong to the organization and stay live.
 *
 * First hands each org-tier artifact a different, still-existing user published last over to
 * that user (see findTransferableOrgArtifacts); those stay live with their annotations, reports
 * and audits. Then soft-deletes the annotations on every PublishedArtifact owned by `ownerId`, resolves their open
 * reports and drops their gated-view audit rows (viewer IPs/user agents kept only for the owner's
 * benefit), then soft-deletes the live artifacts themselves - every reader filters on
 * `deletedAt: null`, so their share tokens and `/p` URLs stop resolving at once.
 *
 * Children go first so a failure leaves the artifacts live: the orphan backfill
 * (packages/scripts/src/backfillOrphanedPublishedArtifacts.ts) only finds owners with live
 * artifacts, so that is what lets it re-run this and finish the job. Idempotent: the child sweep
 * covers ALL of the owner's artifacts, and a clean re-run changes nothing.
 * Stored bundle objects in S3 are left in place; nothing serves them once the row is deleted.
 * The owner-only thumbnail record is cleared with the row; deleting the thumbnail objects and the
 * CDN invalidation are the caller's job (see packages/server-utils/src/services/publish/purgeUserPublishedArtifacts.ts).
 */
export async function purgeOwnerPublishedArtifacts(
  ownerId: string,
  { deletedBy }: { deletedBy: string }
): Promise<PurgeOwnerPublishedArtifactsResult> {
  const transferred = await findTransferableOrgArtifacts(ownerId);
  for (const artifact of transferred) {
    await PublishedArtifact.updateOne(
      { publicId: artifact.publicId, ownerId, deletedAt: null, ownerOnly: { $ne: true } },
      // The new owner has not agreed to be shown in Explore.
      { $set: { ownerId: artifact.ownerId, ...UNLISTED_FROM_EXPLORE } }
    );
  }

  return {
    ...(await purgeMatchingPublishedArtifacts({ ownerId, ...PERSONAL_PUBLICATION_FILTER }, { deletedBy })),
    transferred,
  };
}

/**
 * Soft-delete the artifacts matching `filter` the same way purgeOwnerPublishedArtifacts does
 * (children first, then the live rows). The child sweep runs over every matching artifact, live or
 * not, so a re-run after a partial failure finishes the job.
 */
async function purgeMatchingPublishedArtifacts(
  filter: QueryFilter<IPublishedArtifactDocument>,
  { deletedBy }: { deletedBy: string }
): Promise<Omit<PurgeOwnerPublishedArtifactsResult, 'transferred'>> {
  const now = new Date();
  const publicIds = await PublishedArtifact.distinct('publicId', filter);
  if (publicIds.length === 0) {
    return { artifacts: [], annotations: 0, reports: 0, viewAudits: 0 };
  }

  // One at a time: the retention cleanup calls this inside a transaction, and MongoDB does not support
  // parallel operations in one.
  const annotations = await Annotation.updateMany(
    { publicId: { $in: publicIds }, deletedAt: null },
    { $set: { deletedAt: now, deletedBy } }
  );
  const reports = await PublishedArtifactReport.updateMany(
    { publicId: { $in: publicIds }, status: 'open' },
    { $set: { status: 'actioned', resolvedBy: deletedBy, resolvedAt: now } }
  );
  const viewAudits = await PublishedArtifactViewAuditModel.deleteMany({ publicId: { $in: publicIds } });
  // Explore reactions only mean something on a listed page; a deleted page is never listed again.
  await PublishedArtifactReaction.deleteMany({ publicId: { $in: publicIds } });

  const live = await PublishedArtifact.find({ $and: [filter, { deletedAt: null }] })
    .select('_id publicId tier scopeId slug visibility source.kind')
    .lean<(PurgedPublishedArtifact & { _id: Types.ObjectId })[]>();
  if (live.length > 0) {
    await PublishedArtifact.updateMany(
      { _id: { $in: live.map(a => a._id) }, deletedAt: null },
      { $set: { deletedAt: now, deletedBy }, $unset: { thumbnail: 1 } }
    );
  }

  return {
    artifacts: live.map(({ publicId, tier, scopeId, slug, visibility, source }) => ({
      publicId,
      tier,
      scopeId,
      slug,
      visibility,
      source: { kind: source.kind },
    })),
    annotations: annotations.modifiedCount,
    reports: reports.modifiedCount,
    viewAudits: viewAudits.deletedCount,
  };
}

/**
 * The sources a delete removed: notebook ids for published replies, message ids within one notebook
 * for replies published from single messages, file ids for published files.
 */
export type PublishedArtifactSources =
  | { kind: 'reply'; sessionIds: string[] }
  | { kind: 'replyMessage'; sessionId: string; messageIds: string[] }
  | { kind: 'fabfile'; fabFileIds: string[] };

/**
 * Take down the artifacts `ownerId` published from the given notebooks, messages or files, for when the user
 * deletes the source rather than the account. Only artifacts `ownerId` owns are touched: someone
 * else's page built from a shared source is theirs to keep, and so is an official post, which is the
 * organization's. Same cleanup as
 * purgeOwnerPublishedArtifacts, minus the org-page handover (the owner is still around).
 */
export async function purgeOwnerPublishedArtifactsBySource(
  ownerId: string,
  sources: PublishedArtifactSources,
  { deletedBy }: { deletedBy: string }
): Promise<Omit<PurgeOwnerPublishedArtifactsResult, 'transferred'>> {
  if (sources.kind === 'replyMessage') {
    // An empty list must stay a no-op: dropping the messageId clause would take down the whole notebook.
    if (sources.messageIds.length === 0) return { artifacts: [], annotations: 0, reports: 0, viewAudits: 0 };
    return purgeMatchingPublishedArtifacts(
      {
        ownerId,
        ...PERSONAL_PUBLICATION_FILTER,
        'source.kind': 'reply',
        'source.sessionId': sources.sessionId,
        'source.messageId': { $in: sources.messageIds },
      },
      { deletedBy }
    );
  }
  const ids = sources.kind === 'reply' ? sources.sessionIds : sources.fabFileIds;
  if (ids.length === 0) return { artifacts: [], annotations: 0, reports: 0, viewAudits: 0 };
  const sourceField = sources.kind === 'reply' ? 'source.sessionId' : 'source.fabFileId';
  return purgeMatchingPublishedArtifacts(
    { ownerId, ...PERSONAL_PUBLICATION_FILTER, 'source.kind': sources.kind, [sourceField]: { $in: ids } },
    { deletedBy }
  );
}
