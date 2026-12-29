import { recordExploreListingChange } from '@bike4mind/server-utils/services/publish/exploreListingLog';
import { randomUUID } from 'node:crypto';
import type { Types } from 'mongoose';
import {
  PERSONAL_PUBLICATION_FILTER,
  PublishedArtifact,
  liveShareTokens,
  type PublishedArtifactShareToken,
} from '@bike4mind/database';
import { UNLISTED_FROM_EXPLORE } from '@bike4mind/database/models/content/exploreListedFilter';
import { assertMayPublishAsOrganization, officialMustBePublic, recordOfficialPostChange } from './officialPublication';
import type { CitableSource, PublishedAs, PublishScopeTier, PublishVisibility } from '@bike4mind/common';
import { checkPublishQuota } from './checkPublishQuota';
import { invalidatePublishCdn, toCacheTarget } from '@bike4mind/server-utils/services/publish/invalidatePublishCdn';
import type { MinimalLogger } from '@bike4mind/server-utils/services/publish/minimalLogger';
import { consumePublishAction } from './publishRateLimit';
import { restrictDuplicatePublications } from './restrictDuplicatePublications';
import { assertPublicationPublicLink } from './organizationPolicy';
import { organizationAudience } from './organizationAudience';
import { teamListingAfterChange } from './teamListing';
import { assertNotOwnerOnly } from './ownerOnlyPage';
import { CONVERTED_PAGES } from './formerAddress';

export type SettleSource =
  { kind: 'reply'; sessionId: string; messageId: string } | { kind: 'fabfile'; fabFileId: string };

export interface SettlePublicationInput {
  ownerId: string;
  isAdmin?: boolean;
  /** The owner's account creation time, which picks their daily publish allowance (publishRateLimit.ts). */
  ownerCreatedAt: Date | string | undefined;
  source: SettleSource;
  tier: PublishScopeTier;
  scopeId: string;
  /** Already authorized and shape-checked by the caller (officialPublication.ts). */
  publishedAs?: PublishedAs;
  /** Already validated against the tier (resolveVisibility). */
  visibility: PublishVisibility;
  title: string;
  renderedBody: string;
  /** Extra source-specific fields written alongside the snapshot (e.g. reply citables). */
  extraSet?: { citables?: CitableSource[] };
  logger: MinimalLogger;
}

const SLUG_PREFIX: Record<SettleSource['kind'], string> = { reply: 'r', fabfile: 'f' };

function newPublicId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 12);
}

/** The owner's own page for this source, if it has since been converted into an official post. */
function findConvertedPost(ownerId: string, kind: SettleSource['kind'], sourceKey: Record<string, string | undefined>) {
  return PublishedArtifact.findOne({
    ownerId,
    ...CONVERTED_PAGES,
    'source.kind': kind,
    ...sourceKey,
    deletedAt: null,
  })
    .sort({ publishedAt: -1 })
    .select('scopeId')
    .lean<{ scopeId: string } | null>();
}

/**
 * Write a reply or file publication, shared by pages/api/publish/reply.ts and fabfile.ts.
 * One record per owner+source for a personal page, and one more per organization for an official post, so
 * neither ever rewrites the other. The exception is a personal page converted into a post: it stays the
 * source's page, so publishing the source again updates the post. Otherwise one record whatever scope it was
 * first published into: a re-publish (a Team <-> Private switch included) rewrites that record in place, so the
 * /p/r or /p/f link the owner already handed out is the one the new scope and visibility apply to. Owner-keyed,
 * so an admin publishing someone else's source never rewrites the owner's record. Afterwards purges
 * the CDN when a cached public copy can exist and narrows older duplicates
 * (restrictDuplicatePublications). Returns the saved record, or the status + body to answer with;
 * throws the 429 from consumePublishAction when the owner's daily publish allowance is used up.
 */
export async function settlePublication(input: SettlePublicationInput) {
  const { ownerId, source, tier, scopeId, publishedAs, visibility, renderedBody } = input;
  const sourceKey =
    source.kind === 'reply'
      ? { 'source.sessionId': source.sessionId, 'source.messageId': source.messageId }
      : { 'source.fabFileId': source.fabFileId };
  const existing = await PublishedArtifact.findOne({
    ownerId,
    ...(publishedAs ? { publishedAs, scopeId } : PERSONAL_PUBLICATION_FILTER),
    'source.kind': source.kind,
    ...sourceKey,
    deletedAt: null,
  })
    .sort({ publishedAt: -1 })
    .lean<{
      _id: Types.ObjectId;
      publicId: string;
      slug: string;
      tier: PublishScopeTier;
      scopeId: string;
      publishedAs?: PublishedAs | null;
      visibility: PublishVisibility;
      organizationId?: string | null;
      shareTokens?: PublishedArtifactShareToken[];
      listedInExplore?: boolean;
      ownerOnly?: boolean;
    } | null>();

  if (visibility !== 'private' || tier !== existing?.tier || scopeId !== existing.scopeId) assertNotOwnerOnly(existing);

  if (!existing && !publishedAs) {
    const converted = await findConvertedPost(ownerId, source.kind, sourceKey);
    if (converted) {
      if (visibility !== 'public') throw officialMustBePublic();
      await assertMayPublishAsOrganization(converted.scopeId, ownerId);
      const asPost = { ...input, tier: 'organization' as const, scopeId: converted.scopeId };
      await assertPublicationPublicLink(asPost);
      return settlePublication({ ...asPost, publishedAs: 'organization' });
    }
  }

  if (existing?.shareTokens?.length && liveShareTokens(existing).length > 0) await assertPublicationPublicLink(input);
  // A re-publish into another scope (tier/scopeId) records its org afresh rather than carrying the old one.
  const keepsOrg = existing?.visibility === 'organization' && existing.tier === tier && existing.scopeId === scopeId;
  const audience = await organizationAudience({
    tier,
    visibility,
    ownerId,
    current: keepsOrg ? existing.organizationId : null,
  });
  if (!audience.ok) return { ok: false as const, status: 400, body: { error: audience.error, code: audience.code } };

  const publicId = existing?.publicId ?? newPublicId();
  const slug = existing?.slug ?? `${SLUG_PREFIX[source.kind]}-${publicId}`;
  const bytes = Buffer.byteLength(renderedBody);

  // The in-place rewrite frees the row's OLD tier/scope/slug, so that is the key quota excludes.
  const quota = await checkPublishQuota({
    ownerId,
    orgScopeId: tier === 'organization' ? scopeId : null,
    publishedAs,
    isAdmin: input.isAdmin,
    incoming: { bytes, fileCount: 0 },
    replacing: existing ? { tier: existing.tier, scopeId: existing.scopeId, slug } : null,
  });
  if (!quota.ok) {
    return {
      ok: false as const,
      status: quota.status,
      body: { error: quota.error, code: quota.code, details: quota.details },
    };
  }

  const teamListing = await teamListingAfterChange({
    before: existing,
    after: { tier, visibility },
    ownerId,
    actor: { id: ownerId, isAdmin: input.isAdmin },
  });

  // Counted after every refusal above, so a rejected publish does not use up the allowance. The
  // write below failing or finding the row gone hands the action back, since nothing was published.
  const action = await consumePublishAction({ id: ownerId, isAdmin: input.isAdmin, createdAt: input.ownerCreatedAt });

  const publishedAt = new Date();
  const saved = await PublishedArtifact.findOneAndUpdate(
    existing
      ? { _id: existing._id, ownerId, deletedAt: null, publishedAs: existing.publishedAs ?? null }
      : { tier, scopeId, slug, deletedAt: null },
    {
      $set: {
        ...input.extraSet,
        publicId,
        tier,
        scopeId,
        ...(publishedAs ? { publishedAs } : {}),
        title: input.title,
        visibility,
        organizationId: audience.organizationId,
        // Same de-arm as PATCH /artifacts/[id]: both listings only count while open-public, so leaving
        // it clears the flags rather than letting a later public re-publish silently re-arm them.
        ...(visibility !== 'public' && { discoverable: false, ...UNLISTED_FROM_EXPLORE }),
        ...teamListing,
        lastPublishedBy: ownerId,
        source,
        storageKeyPrefix: '',
        size: { totalBytes: bytes, fileCount: 0 },
        manifest: [],
        renderedBody,
        publishedAt,
      },
      $setOnInsert: { ownerId },
    },
    // Upsert only for a first publish. If `existing` was deleted after the lookup, an upsert would
    // try to re-insert its _id over the soft-deleted row and fail with a duplicate key.
    { upsert: !existing, returnDocument: 'after' }
  ).catch(async (err: unknown) => {
    await action.refund();
    throw err;
  });
  if (!saved) {
    await action.refund();
    return {
      ok: false as const,
      status: 409,
      body: { error: 'This page changed while it was being updated. Please try again.' },
    };
  }

  await recordOfficialPostChange(existing ? 'updated' : 'published', saved, ownerId);
  if (existing?.listedInExplore && visibility !== 'public') {
    await recordExploreListingChange({ publicId, change: 'removed', reason: 'not_public', userId: ownerId });
  }

  // The serve route lets a CDN cache open-public pages under this publicId. A first publish has a
  // fresh publicId with nothing cached; a re-publish that was or is public must purge, or a
  // downgrade keeps serving the cached public copy (and an upgrade the stale body) until its TTL.
  if (existing && (existing.visibility === 'public' || saved.visibility === 'public')) {
    await invalidatePublishCdn(toCacheTarget(saved), input.logger);
  }
  // Records minted before one-per-owner+source can still be serving this source; narrow them too.
  await restrictDuplicatePublications(saved, input.logger);

  return { ok: true as const, saved, slug, publishedAt };
}
