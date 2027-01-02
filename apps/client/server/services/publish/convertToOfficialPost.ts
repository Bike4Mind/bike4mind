import { createHash, randomUUID } from 'node:crypto';
import {
  SlugSchema,
  type ArtifactFile,
  type PublishedAddress,
  type PublishedAs,
  type PublishResult,
  type PublishSource,
} from '@bike4mind/common';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { UNLISTED_FROM_EXPLORE } from '@bike4mind/database/models/content/exploreListedFilter';
import {
  currentPublishedIndexKey,
  downloadPublishedIndex,
  publishedContentSnapshotFilter,
} from '@bike4mind/server-utils/services/publish/currentIndex';
import { recordExploreListingChange } from '@bike4mind/server-utils/services/publish/exploreListingLog';
import { invalidatePublishCdn, toCacheTarget } from '@bike4mind/server-utils/services/publish/invalidatePublishCdn';
import type { MinimalLogger } from '@bike4mind/server-utils/services/publish/minimalLogger';
import { buildPublishS3KeyPrefix, canonicalPublishPath } from '@bike4mind/server-utils/services/publish/paths';
import { isNoSuchKeyError } from '@bike4mind/server-utils/s3/noSuchKeyError';
import { isDuplicateKeyError } from '@bike4mind/server-utils/utils/isDuplicateKeyError';
import { getPublishedArtifactsStorage } from '@bike4mind/server-utils/utils/storage/index';
import { archivedVersionBytes, checkPublishQuota } from './checkPublishQuota';
import { findPostByFormerAddress } from './formerAddress';
import { assertMayPublishAsOrganization, officialScopeId, recordOfficialPostChange } from './officialPublication';
import { assertPublicationPublicLink } from './organizationPolicy';
import { assertNotOwnerOnly } from './ownerOnlyPage';
import { isOfficialPost, ownerHoldsPublication } from './publicationControl';
import { consumePublishAction, type PublishActor } from './publishRateLimit';
import { PublishServiceError } from './publishServiceError';

/**
 * Turns the caller's own page into an official post of an organization they may publish for. One-way.
 *
 * The record is kept, so its `publicId`, views, comments, reports, versions and publish date stay. Its address
 * changes: files are copied to the new prefix, one write switches the record, and only then are the old files
 * removed. Until that write lands the original page is untouched, so a failure at any point leaves it working. The
 * old address is kept in `previousAddresses` (formerAddress.ts).
 *
 * A reply or file page has no stored files and is served by `publicId`, so only its record switches.
 */

export const CONVERT_ERROR_CODES = {
  notFound: 'not_found', // 404
  notOwner: 'forbidden', // 403
  alreadyOfficial: 'already_official', // 409
  otherOrganization: 'other_organization', // 409
  invalidAddress: 'invalid_address', // 400
  addressTaken: 'official_address_taken', // 409
  alreadyPosted: 'official_post_exists', // 409
  pageBusy: 'page_changed', // 409
  filesUnavailable: 'page_files_unavailable', // 409
} as const;

/** Must match the lock revise and restore share, see restorePublishedVersion.ts. */
const LOCK_TTL_MS = 180_000;
const COPY_CONCURRENCY = 8;

export interface ConvertToOfficialPostInput {
  /** No admin flag: an admin converts under the same rules and publish limits as any other publisher. */
  user: Pick<PublishActor, 'id' | 'createdAt'>;
  publicId: string;
  organizationId: string;
  /** The new address. Defaults to the page's current slug; ignored for a reply or file page. */
  slug?: string;
  logger: MinimalLogger;
}

interface ConvertiblePage extends PublishedAddress {
  publicId: string;
  ownerId: string;
  publishedAs: PublishedAs | null | undefined;
  visibility: string;
  accessGate?: unknown;
  source: PublishSource;
  storageKeyPrefix: string;
  indexObjectPath?: string | null;
  sha256Index?: string;
  manifest?: ArtifactFile[];
  versions?: Array<{ sha256Index: string; indexBytes?: number }>;
  size: { totalBytes: number; fileCount: number };
  publishedAt: Date;
  listedInExplore?: boolean;
  ownerOnly?: boolean;
}

type Storage = ReturnType<typeof getPublishedArtifactsStorage>;
type FileCopy = { from: string; to: string };

const addressOf = ({ tier, scopeId, slug }: PublishedAddress): PublishedAddress => ({ tier, scopeId, slug });
const isBundle = (page: ConvertiblePage) => page.source.kind === 'bundle';
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const addressTaken = () =>
  new PublishServiceError(409, 'This organization already has a post at this address. Choose another.', {
    errorCode: CONVERT_ERROR_CODES.addressTaken,
  });

const pageBusy = () =>
  new PublishServiceError(409, 'This page is being changed. Please try again.', {
    errorCode: CONVERT_ERROR_CODES.pageBusy,
  });

async function forEachLimited<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
  for (let start = 0; start < items.length; start += COPY_CONCURRENCY) {
    // Settled, not all: the caller cleans up after a failure, so no copy may still be running by then.
    const results = await Promise.allSettled(items.slice(start, start + COPY_CONCURRENCY).map(run));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

async function loadConvertiblePage(publicId: string, userId: string, organizationId: string): Promise<ConvertiblePage> {
  const page = await PublishedArtifact.findOne({ publicId, deletedAt: null })
    .select(
      'publicId tier scopeId slug ownerId publishedAs visibility accessGate source storageKeyPrefix indexObjectPath sha256Index manifest versions size publishedAt listedInExplore ownerOnly'
    )
    .lean<ConvertiblePage | null>();
  if (!page) throw new PublishServiceError(404, 'Page not found', { errorCode: CONVERT_ERROR_CODES.notFound });
  if (!isOfficialPost(page) && !(await ownerHoldsPublication(page, userId))) {
    throw new PublishServiceError(403, 'Only the page owner can make it an official post', {
      errorCode: CONVERT_ERROR_CODES.notOwner,
    });
  }
  await assertMayPublishAsOrganization(organizationId, userId);
  if (isOfficialPost(page)) {
    throw new PublishServiceError(409, 'This page is already an official post', {
      errorCode: CONVERT_ERROR_CODES.alreadyOfficial,
    });
  }
  if (page.tier === 'organization' && page.scopeId !== organizationId) {
    throw new PublishServiceError(409, 'This page belongs to another organization', {
      errorCode: CONVERT_ERROR_CODES.otherOrganization,
    });
  }
  assertNotOwnerOnly(page);
  return page;
}

/** A Team page may keep its own address; any other live page there, or a former address, is a clash. */
async function assertAddressFree(address: PublishedAddress, publicId: string): Promise<void> {
  const [live, former] = await Promise.all([
    PublishedArtifact.exists({ ...address, deletedAt: null, publicId: { $ne: publicId } }),
    findPostByFormerAddress(address),
  ]);
  if (live || former) throw addressTaken();
}

/** One post per source and organization: publishing the source again updates that post, so a second would go stale. */
async function assertNoPostForSource(page: ConvertiblePage, organizationId: string): Promise<void> {
  const { source } = page;
  if (source.kind === 'bundle' && !source.artifactId) return;
  const post = await PublishedArtifact.exists({
    ownerId: page.ownerId,
    publishedAs: 'organization',
    scopeId: organizationId,
    deletedAt: null,
    'source.kind': source.kind,
    ...(source.kind === 'bundle'
      ? { 'source.artifactId': source.artifactId }
      : source.kind === 'reply'
        ? { 'source.messageId': source.messageId }
        : { 'source.fabFileId': source.fabFileId }),
  });
  if (post) {
    throw new PublishServiceError(
      409,
      'This organization already has a post made from this. Update that post instead.',
      {
        errorCode: CONVERT_ERROR_CODES.alreadyPosted,
      }
    );
  }
}

/**
 * Copies the page's files under the new prefix. `copied` collects every key written, so a failure can be undone.
 * The current files are checked against the manifest: another publish may be overwriting them.
 */
async function copyPageFiles(input: {
  page: ConvertiblePage;
  storage: Storage;
  toPrefix: string;
  toIndexPath: string;
  copied: string[];
  logger: MinimalLogger;
}): Promise<void> {
  const { page, storage, toPrefix, toIndexPath, copied, logger } = input;

  await forEachLimited(page.manifest ?? [], async file => {
    const isIndex = file.path === 'index.html';
    const bytes = await (isIndex
      ? downloadPublishedIndex(page, storage)
      : storage.download(`${page.storageKeyPrefix}${file.path}`));
    if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
      throw new PublishServiceError(409, "This page's files could not be read. Please try again.", {
        errorCode: CONVERT_ERROR_CODES.filesUnavailable,
      });
    }
    const key = `${toPrefix}${isIndex ? toIndexPath : file.path}`;
    copied.push(key);
    await storage.upload(bytes, key, { ContentType: file.mimeType });
  });

  await forEachLimited(versionCopies(page, toPrefix), async ({ from, to }) => {
    try {
      copied.push(to);
      await storage.copy(from, to);
    } catch (error) {
      // An entry without archived bytes (older than version history) could not be opened before either.
      if (!isNoSuchKeyError(error)) throw error;
      logger.info(`[PUBLISH] convert ${page.publicId}: a version has no archived copy to move`);
    }
  });
}

function versionCopies(page: ConvertiblePage, toPrefix: string): FileCopy[] {
  const shas = new Set((page.versions ?? []).map(version => version.sha256Index).filter(Boolean));
  return [...shas].map(sha => ({
    from: `${page.storageKeyPrefix}versions/${sha}.html`,
    to: `${toPrefix}versions/${sha}.html`,
  }));
}

async function deleteQuietly(storage: Storage, keys: readonly string[], logger: MinimalLogger): Promise<void> {
  await forEachLimited([...new Set(keys)], async key => {
    await storage.delete(key).catch((error: unknown) => {
      logger.warn(`[PUBLISH] convert could not remove a page file: ${errorText(error)}`);
    });
  });
}

async function removeCopies(input: {
  storage: Storage;
  copied: string[];
  indexKey: string;
  target: PublishedAddress;
  logger: MinimalLogger;
}): Promise<void> {
  const { storage, copied, indexKey, target, logger } = input;
  // Another page that took the address meanwhile stores its files under the same prefix; only our index is ours alone.
  const takenMeanwhile = await PublishedArtifact.exists({ ...target, deletedAt: null }).catch(() => true);
  await deleteQuietly(storage, takenMeanwhile ? copied.filter(key => key === indexKey) : copied, logger);
}

const releaseLock = (publicId: string, lockedAt: Date) =>
  PublishedArtifact.updateOne(
    { publicId, revisingAt: lockedAt },
    { $set: { revisingAt: null } },
    { runValidators: true }
  );

/**
 * After a switch whose answer was lost: did it land? The lock goes first, because the switch requires it, so a write
 * still in flight can no longer apply once this has read the record. Null when that cannot be established.
 */
async function readSwitchOutcome(publicId: string, target: PublishedAddress, lockedAt: Date): Promise<boolean | null> {
  try {
    await releaseLock(publicId, lockedAt);
    return !!(await PublishedArtifact.exists({ publicId, ...target, publishedAs: 'organization' }));
  } catch {
    return null;
  }
}

export async function convertToOfficialPost(input: ConvertToOfficialPostInput): Promise<PublishResult> {
  const { user, publicId, logger } = input;
  const userId = String(user.id);
  const organizationId = officialScopeId({ publishedAs: 'organization', scopeId: input.organizationId });

  const page = await loadConvertiblePage(publicId, userId, organizationId);
  const from = addressOf(page);
  const target: PublishedAddress = { tier: 'organization', scopeId: organizationId, slug: page.slug };
  if (isBundle(page) && input.slug !== undefined) {
    const slug = SlugSchema.safeParse(input.slug);
    if (!slug.success) {
      throw new PublishServiceError(400, slug.error.issues[0]?.message ?? 'Invalid address', {
        errorCode: CONVERT_ERROR_CODES.invalidAddress,
      });
    }
    target.slug = slug.data;
  }
  const moves = from.tier !== target.tier || from.scopeId !== target.scopeId || from.slug !== target.slug;

  await assertPublicationPublicLink({ ...target, source: page.source, ownerId: userId });
  if (isBundle(page)) await assertAddressFree(target, publicId);
  await assertNoPostForSource(page, organizationId);

  const quota = await checkPublishQuota({
    ownerId: userId,
    orgScopeId: organizationId,
    publishedAs: 'organization',
    incoming: {
      bytes: page.size.totalBytes,
      fileCount: page.size.fileCount,
      archivedBytes: archivedVersionBytes(page.versions, page.sha256Index),
    },
    replacing: from,
  });
  if (!quota.ok) {
    throw new PublishServiceError(quota.status, quota.error, { errorCode: quota.code, details: quota.details });
  }

  // The state every later step relies on: still this personal page, at this address, with this content.
  const unchanged = {
    publicId,
    ownerId: userId,
    deletedAt: null,
    publishedAs: { $ne: 'organization' as const },
    ownerOnly: { $ne: true },
    ...from,
    publishedAt: page.publishedAt,
    ...publishedContentSnapshotFilter(page),
  };
  const lockedAt = new Date();
  const locked = await PublishedArtifact.updateOne(
    {
      ...unchanged,
      $or: [{ revisingAt: null }, { revisingAt: { $lt: new Date(lockedAt.getTime() - LOCK_TTL_MS) } }],
    },
    { $set: { revisingAt: lockedAt } },
    { runValidators: true }
  );
  if (locked.matchedCount === 0) throw pageBusy();

  const movesFiles = isBundle(page) && moves;
  const toPrefix = movesFiles
    ? buildPublishS3KeyPrefix(target.tier, target.scopeId, target.slug)
    : page.storageKeyPrefix;
  // A payload path of its own, so a publish racing for the same address cannot overwrite the page we switch to.
  const toIndexPath = `revisions/${randomUUID()}/index.html`;
  const storage = movesFiles ? getPublishedArtifactsStorage() : null;
  const copied: string[] = [];

  let switching = false;
  let switched = false;
  let refund: (() => Promise<void>) | undefined;
  try {
    refund = (await consumePublishAction(user)).refund;
    if (storage) await copyPageFiles({ page, storage, toPrefix, toIndexPath, copied, logger });

    switching = true;
    const result = await PublishedArtifact.updateOne(
      { ...unchanged, revisingAt: lockedAt },
      {
        $set: {
          ...target,
          publishedAs: 'organization',
          visibility: 'public',
          accessGate: null,
          organizationId: null,
          // A post is not listed under its author, and a grant made for a personal page does not carry over.
          ...UNLISTED_FROM_EXPLORE,
          listedForTeam: false,
          agentUpdatePermission: null,
          revisingAt: null,
          ...(movesFiles ? { storageKeyPrefix: toPrefix, indexObjectPath: toIndexPath } : {}),
        },
        $unset: {
          gatedToGroupId: 1,
          teamOrganizationId: 1,
          // Embedding is granted on an open page only, so a list left on any other page was not in force.
          ...(page.visibility !== 'public' || page.accessGate ? { embedOrigins: 1 } : {}),
        },
        // Recorded even when a Team page keeps its address, so an update from its source still finds the post.
        $push: { previousAddresses: from },
      },
      { runValidators: true }
    );
    if (result.matchedCount === 0) {
      switching = false;
      throw pageBusy();
    }
    switched = true;
  } catch (error) {
    const clash = isDuplicateKeyError(error);
    const landed = switching && !clash ? await readSwitchOutcome(publicId, target, lockedAt) : false;
    if (landed === null) {
      logger.warn(`[PUBLISH] convert ${publicId}: the switch is unconfirmed, so both copies of its files are kept`);
      throw error;
    }
    if (!landed) {
      await refund?.();
      if (storage) {
        await removeCopies({ storage, copied, indexKey: `${toPrefix}${toIndexPath}`, target, logger });
      }
      throw clash ? addressTaken() : error;
    }
    switched = true;
  } finally {
    if (!switched) await releaseLock(publicId, lockedAt).catch(() => undefined);
  }

  // The post is live from here on; nothing below may fail the request.
  await recordOfficialPostChange(
    'converted',
    { publicId, scopeId: organizationId, publishedAs: 'organization' },
    userId
  );
  if (page.listedInExplore) {
    await recordExploreListingChange({ publicId, change: 'removed', reason: 'owner', userId });
  }
  if (storage) {
    const replaced = [
      currentPublishedIndexKey(page),
      ...(page.manifest ?? []).map(file => `${page.storageKeyPrefix}${file.path}`),
      ...versionCopies(page, toPrefix).map(copy => copy.from),
    ];
    await deleteQuietly(storage, replaced, logger);
  }
  // Both addresses: the old one may hold a cached page, the new one a cached not-found.
  await invalidatePublishCdn(toCacheTarget(page), logger);
  if (moves) await invalidatePublishCdn(toCacheTarget({ ...page, ...target }), logger);

  const url = canonicalPublishPath({ ...target, publicId, sourceKind: page.source.kind });
  logger.info(`[PUBLISH] convert ${publicId} -> ${url} as organization=${organizationId}`);
  return {
    publicId,
    url,
    ...target,
    visibility: 'public',
    publishedAt: new Date(page.publishedAt).toISOString(),
  };
}
