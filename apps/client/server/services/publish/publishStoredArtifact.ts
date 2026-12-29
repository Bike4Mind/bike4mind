import { createHash, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import {
  PUBLISH_LIMITS,
  SlugSchema,
  type ArtifactFile,
  type ArtifactType,
  type PublishAccessGateRequest,
  type PublishedAddress,
  type PublishedAs,
  type PublishVisibility,
  type ValidationViolation,
} from '@bike4mind/common';
import { PublishedArtifact, liveShareTokens, type PublishedArtifactShareToken } from '@bike4mind/database';
import { registrableDomain } from '@bike4mind/utils/registrableDomain';
import { isDuplicateKeyError } from '@bike4mind/server-utils/utils/isDuplicateKeyError';
import { deletePublishThumbnails, enqueuePublishThumbnail } from '@bike4mind/server-utils/utils/publishThumbnails';
import { getPublishedArtifactsStorage } from '@bike4mind/server-utils/utils/storage/index';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableEntityError,
} from '@bike4mind/server-utils/utils/errors';
import { buildPublishS3KeyPrefix, buildPublishUrlPath } from '@bike4mind/server-utils/services/publish/paths';
import {
  downloadPublishedIndex,
  deleteRetiredPublishedIndex,
  publishedContentSnapshotFilter,
} from '@bike4mind/server-utils/services/publish/currentIndex';
import { recordExploreListingChange } from '@bike4mind/server-utils/services/publish/exploreListingLog';
import { validateBundle } from '@bike4mind/server-utils/services/publish/validateBundle';
import { invalidatePublishCdn, toCacheTarget } from '@bike4mind/server-utils/services/publish/invalidatePublishCdn';
import { absolutePublishUrl, LATEST_PAGE_FIRST } from './publishedPageUrl';
import { convertedFromUserSpace, findPostByFormerAddress } from './formerAddress';
import { assertMayPublishAsOrganization, recordOfficialPostChange } from './officialPublication';
import { isOfficialPost, mayUnpublishPublication } from './publicationControl';
import { assertPublicationPublicLink, type PublicationCredential } from './organizationPolicy';
import { planVersionedPublish, versionsPushUpdate } from './planPublishVersions';
import { consumePublishAction } from './publishRateLimit';
import { enforceExposureCeiling, pageAudience } from './exposureCeiling';
import { renderArtifactIndexHtml } from './renderArtifactHtml';
import { resolveVisibility } from './resolveVisibility';
import { organizationAudience } from './organizationAudience';
import {
  ReactArtifactTranspileError,
  UnsupportedReactDependencyError,
} from '@bike4mind/server-utils/services/publish/reactArtifactErrors';
import { buildReactArtifactBundle } from '@bike4mind/server-utils/services/publish/reactBundleRunner';
import type { PublishUser } from './checkScopePermission';

/**
 * Publishes a STORED artifact as a page: the server reads the content, renders it with the same
 * renderer `finalize` uses, and writes the page and its record in one call, with the access gate set
 * in the same write as the visibility. Backs the public `/api/v1/artifacts/{id}/publish` family;
 * the web app keeps the upload-url -> PUT -> finalize flow and its canonical object writes.
 *
 * A first publish only reaches the user tier: the page lives at `user/<ownerId>/<slug>`, and the
 * stored artifact's owner is the only caller allowed to publish it. A page its owner converted into an
 * official post stays this artifact's page, so a later republish updates the post at its new address.
 */

/** How long a revise, restore, finalize or conversion may hold a page; must match their lock TTLs. */
const LOCK_TTL_MS = 180_000;

type PublishLogger = NonNullable<Parameters<typeof invalidatePublishCdn>[1]>;

export interface StoredArtifactToPublish {
  id: string;
  type: ArtifactType;
  title: string;
  /** The artifact's current version, reported back as the version the page shows. */
  version: number;
}

type Publisher = PublishUser & { createdAt?: Date | string | null };

interface PublishCommon {
  user: Publisher;
  artifact: StoredArtifactToPublish;
  content: string;
  logger: PublishLogger;
  credential?: PublicationCredential;
}

export interface PublishedPage {
  publicId: string;
  slug: string;
  /** Relative path of the page; join it to the app origin with {@link absolutePublishUrl}. */
  path: string;
  visibility: PublishVisibility;
  accessGateKind: 'passphrase' | 'domain' | null;
  publishedVersion: number;
  publishedAt: Date;
}

/** The gate as stored; a confirmed action replays it in this form, so its passphrase is never kept in plain text. */
export type StoredAccessGate =
  { kind: 'passphrase'; passphraseHash: string } | { kind: 'domain'; allowedDomains: string[] };

interface PreviousPage extends PublishedAddress {
  publicId: string;
  publishedAs: PublishedAs | null | undefined;
  publishedAt: Date;
  ownerId: string;
  lastPublishedBy?: string;
  visibility: PublishVisibility;
  size: { totalBytes: number; fileCount: number };
  sha256Index?: string;
  storageKeyPrefix: string;
  indexObjectPath?: string | null;
  versions?: Array<{ sha256Index: string; indexBytes?: number }>;
  shareTokens?: PublishedArtifactShareToken[];
  agentUpdatePermission?: { visibility: string } | null;
}

// Keep in sync with DOMAIN_RE in pages/api/publish/artifacts/[id].ts, which gates the same field.
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

// Re-exported so existing importers keep one entry point.
export { absolutePublishUrl };

// The suffix is derived from the artifact id, not random: two concurrent publishes of one artifact without a
// slug then target the same slug, so the unique index turns the loser into a 409 instead of a second page.
function slugFromTitle(title: string, artifactId: string, attempt = 0): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/, '');
  const seed = attempt === 0 ? artifactId : `${artifactId}:${attempt}`;
  return `${base.length >= 3 ? base : 'page'}-${createHash('sha256').update(seed).digest('hex').slice(0, 6)}`;
}

const DERIVED_SLUG_ATTEMPTS = 5;

/** The derived slug, or the next one in the same fixed order when an official post left that address behind. */
async function freeSlugFromTitle(artifact: StoredArtifactToPublish, userId: string): Promise<string> {
  for (let attempt = 0; attempt < DERIVED_SLUG_ATTEMPTS; attempt++) {
    const slug = slugFromTitle(artifact.title, artifact.id, attempt);
    if (!(await findPostByFormerAddress({ tier: 'user', scopeId: userId, slug }))) return slug;
  }
  throw slugReserved();
}

const slugReserved = () =>
  new ConflictError('This slug belongs to a page that is now an official post. Choose a different slug.');

function violation(type: ValidationViolation['type'], message: string): UnprocessableEntityError {
  return new UnprocessableEntityError('Validation failed', {
    violations: [{ type, message, file: 'index.html' }],
  });
}

/** Renders the artifact to the final `index.html` bytes and validates them, as finalize does. */
async function renderPage(artifact: StoredArtifactToPublish, content: string) {
  let html: string;
  if (artifact.type === 'react') {
    try {
      html = (await buildReactArtifactBundle({ source: content, title: artifact.title })).indexHtml;
    } catch (err) {
      if (err instanceof UnsupportedReactDependencyError || err instanceof ReactArtifactTranspileError) {
        throw violation('forbidden_pattern', err.message);
      }
      throw err;
    }
  } else {
    html = renderArtifactIndexHtml(artifact.type, content, artifact.title);
  }

  const buffer = Buffer.from(html, 'utf-8');
  if (buffer.length > PUBLISH_LIMITS.maxFileBytes) {
    throw violation('size_exceeded', `index.html (${buffer.length}B) exceeds per-file limit`);
  }
  const validation = validateBundle({
    indexHtml: html,
    manifest: [{ path: 'index.html', mimeType: 'text/html' }],
  });
  if (!validation.valid) {
    throw new UnprocessableEntityError('Validation failed', { violations: validation.violations });
  }
  return { buffer, sha256: createHash('sha256').update(buffer).digest('hex') };
}

async function buildAccessGate(gate: PublishAccessGateRequest | StoredAccessGate): Promise<StoredAccessGate> {
  if ('passphraseHash' in gate || 'allowedDomains' in gate) return gate;
  if (gate.kind === 'passphrase') {
    return { kind: 'passphrase', passphraseHash: await bcrypt.hash(gate.passphrase, 10) };
  }
  const entries = gate.allowed_domains.map(d => d.trim().toLowerCase());
  // Each entry must be a real registrable domain and is stored as entered, never reduced: reducing
  // `acme.onmicrosoft.com` to the shared `onmicrosoft.com` would admit every other tenant.
  if (entries.some(d => !DOMAIN_RE.test(d) || registrableDomain(d, { allowPrivateDomains: true }) === null)) {
    throw new UnprocessableEntityError(
      'Each allowed domain must be a registrable domain (e.g. acme.com or a specific subdomain), not a public suffix like co.uk'
    );
  }
  return { kind: 'domain', allowedDomains: [...new Set(entries)] };
}

/** The stored content a confirmed publish must still find, so an edit after confirmation is not published unseen. */
function contentState(artifact: StoredArtifactToPublish, content: string) {
  return { version: artifact.version, contentSha256: createHash('sha256').update(content).digest('hex') };
}

/** The caller's pages for an artifact: those in their own space, and official posts converted from there. */
const ownedArtifactPages = (userId: string) => ({
  ownerId: userId,
  deletedAt: null,
  $or: [{ tier: 'user' as const, scopeId: userId }, convertedFromUserSpace(userId)],
});

/** The caller's newest page for the artifact, or exactly `publicId` when given. */
function findPreviousPage(artifactId: string, userId: string, publicId?: string) {
  return PublishedArtifact.findOne({
    'source.artifactId': artifactId,
    ...ownedArtifactPages(userId),
    ...(publicId ? { publicId } : {}),
  })
    .sort(LATEST_PAGE_FIRST)
    .select(
      'publicId tier scopeId slug publishedAs publishedAt ownerId lastPublishedBy visibility size sha256Index storageKeyPrefix indexObjectPath versions shareTokens agentUpdatePermission'
    )
    .lean<PreviousPage | null>();
}

/** Stages owned immutable bytes before an insert or exact-generation metadata switch. */
async function writePage(
  input: Omit<PublishCommon, 'content'> & {
    slug: string;
    previous: PreviousPage | null;
    settings: {
      visibility: PublishVisibility;
      organizationId: string | null;
      accessGate: StoredAccessGate | null;
    } | null;
    page: Awaited<ReturnType<typeof renderPage>>;
  }
): Promise<PublishedPage> {
  const { user, artifact, logger, slug, previous, settings, page } = input;
  const storage = getPublishedArtifactsStorage();
  const { tier, scopeId } = previous ?? { tier: 'user' as const, scopeId: user.id };
  const canonicalPrefix = buildPublishS3KeyPrefix(tier, scopeId, slug);
  const manifestFile: ArtifactFile = {
    path: 'index.html',
    size: page.buffer.length,
    mimeType: 'text/html',
    sha256: page.sha256,
  };

  // Archive the exact previous payload; a concurrent canonical write cannot become the wrong version.
  const priorIndex = previous?.sha256Index
    ? await downloadPublishedIndex({ ...previous, storageKeyPrefix: canonicalPrefix }, storage)
    : null;
  if (priorIndex && createHash('sha256').update(priorIndex).digest('hex') !== previous?.sha256Index) {
    throw new ConflictError('The published page changed. Reload it before republishing.');
  }

  const now = new Date();
  const { versionsToPush, quota } = await planVersionedPublish({
    previous,
    priorIndex,
    incoming: {
      sha256: page.sha256,
      publishedBy: user.id,
      publishedAt: now,
      size: { totalBytes: page.buffer.length, fileCount: 1 },
      indexBytes: page.buffer.length,
    },
    quota: {
      ownerId: user.id,
      orgScopeId: tier === 'organization' ? scopeId : null,
      publishedAs: previous?.publishedAs,
      isAdmin: user.isAdmin,
      replacing: { tier, scopeId, slug },
    },
  });
  if (!quota.ok) {
    throw new BadRequestError(quota.error, { errorCode: 'storage_limit_exceeded' });
  }

  const action = await consumePublishAction({ id: user.id, isAdmin: user.isAdmin, createdAt: user.createdAt });
  const indexObjectPath = `revisions/${randomUUID()}/index.html`;
  const indexKey = `${canonicalPrefix}${indexObjectPath}`;
  const publicId = previous?.publicId ?? randomUUID().replace(/-/g, '').slice(0, 12);
  let commitState: 'not_attempted' | 'unknown' | 'committed' = 'not_attempted';
  try {
    if (previous?.sha256Index && priorIndex) {
      await storage.upload(priorIndex, `${canonicalPrefix}versions/${previous.sha256Index}.html`, {
        ContentType: 'text/html',
      });
    }
    await storage.upload(page.buffer, indexKey, { ContentType: 'text/html' });
    const fields = {
      publicId,
      title: artifact.title,
      ownerId: user.id,
      lastPublishedBy: user.id,
      source: { kind: 'bundle' as const, artifactId: artifact.id, artifactType: artifact.type },
      storageKeyPrefix: canonicalPrefix,
      indexObjectPath,
      size: { totalBytes: page.buffer.length, fileCount: 1 },
      sha256Index: page.sha256,
      manifest: [manifestFile],
      publishedAt: now,
      previousVersionMeta: previous
        ? {
            publishedAt: previous.publishedAt,
            publishedBy: previous.lastPublishedBy ?? previous.ownerId,
            size: previous.size,
            sha256Index: previous.sha256Index ?? '',
          }
        : undefined,
      // Visibility and gate are written together and only on the first publish: a republish
      // keeps whatever the owner has since set on the page.
      ...(settings
        ? {
            visibility: settings.visibility,
            organizationId: settings.organizationId,
            commentPolicy: 'none' as const,
            ...(settings.accessGate ? { accessGate: settings.accessGate } : {}),
          }
        : {}),
    };
    commitState = 'unknown';
    const saved = previous
      ? await PublishedArtifact.findOneAndUpdate(
          {
            publicId: previous.publicId,
            tier,
            scopeId,
            slug,
            deletedAt: null,
            ownerId: user.id,
            'source.artifactId': artifact.id,
            ...publishedContentSnapshotFilter(previous),
            $or: [{ revisingAt: null }, { revisingAt: { $lt: new Date(now.getTime() - LOCK_TTL_MS) } }],
          },
          { $set: { ...fields, revisingAt: null }, ...versionsPushUpdate(versionsToPush) },
          { upsert: false, returnDocument: 'after', runValidators: true }
        )
      : await PublishedArtifact.create({
          ...fields,
          v1ArtifactId: artifact.id,
          tier,
          scopeId,
          slug,
          versions: versionsToPush,
        });
    if (!saved) {
      commitState = 'not_attempted';
      throw new ConflictError('The published page changed or is being revised. Reload it before republishing.');
    }
    commitState = 'committed';
    await recordOfficialPostChange('updated', saved, user.id);
    if (previous && priorIndex) {
      await deleteRetiredPublishedIndex({ ...previous, storageKeyPrefix: canonicalPrefix }, storage, error => {
        logger.warn(
          `[PUBLISH] ${publicId} could not remove a retired page payload: ${error instanceof Error ? error.message : String(error)}`
        );
      });
    }

    // A public page is CDN-cached, so a republish must purge the prior copy.
    if (saved.visibility === 'public' || previous?.visibility === 'public') {
      await invalidatePublishCdn(toCacheTarget(saved), logger);
    }
    await enqueuePublishThumbnail({ publicId: saved.publicId, versionId: page.sha256 }, logger);

    logger.info(
      `[PUBLISH] v1 ${previous ? 'republish' : 'publish'} artifact=${artifact.id} ${slug} user=${user.id} bytes=${page.buffer.length}`
    );
    return {
      publicId: saved.publicId,
      slug,
      path: buildPublishUrlPath(tier, scopeId, slug),
      visibility: saved.visibility as PublishVisibility,
      accessGateKind: saved.accessGate?.kind ?? null,
      publishedVersion: artifact.version,
      publishedAt: now,
    };
  } catch (error) {
    if (
      commitState === 'unknown' &&
      (isDuplicateKeyError(error) ||
        error instanceof mongoose.Error.ValidationError ||
        error instanceof mongoose.Error.CastError)
    )
      commitState = 'not_attempted';
    if (commitState === 'not_attempted') {
      await action.refund();
      await storage.delete(indexKey).catch((cleanupError: unknown) => {
        logger.warn(
          `[PUBLISH] ${publicId} could not remove an uncommitted page payload: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
        );
      });
    } else if (commitState === 'unknown') {
      // A lost acknowledgement can follow a committed write; its payload and counted action must survive.
      logger.warn(`[PUBLISH] ${publicId} metadata write is unconfirmed; retaining its payload and counted action`);
    }
    if (isDuplicateKeyError(error)) throw new ConflictError('This artifact or slug was published by another request');
    throw error;
  }
}

export async function publishStoredArtifact(
  input: PublishCommon & {
    slug?: string;
    visibility: PublishVisibility;
    accessGate?: PublishAccessGateRequest | StoredAccessGate;
  }
): Promise<PublishedPage> {
  const { user, artifact, content, logger } = input;

  let slug: string;
  if (input.slug === undefined) {
    slug = await freeSlugFromTitle(artifact, user.id);
  } else {
    const parsed = SlugSchema.safeParse(input.slug);
    if (!parsed.success) {
      throw new UnprocessableEntityError(parsed.error.issues[0]?.message ?? 'Invalid slug');
    }
    slug = parsed.data;
  }

  if (input.accessGate && input.visibility !== 'public') {
    throw new UnprocessableEntityError('An access gate requires `visibility: "public"`');
  }
  const viz = resolveVisibility('user', input.visibility);
  if (!viz.ok) throw new UnprocessableEntityError(viz.error);
  const audience = await organizationAudience({ tier: 'user', visibility: viz.visibility, ownerId: user.id });
  if (!audience.ok) throw new UnprocessableEntityError(audience.error);
  const accessGate = input.accessGate ? await buildAccessGate(input.accessGate) : null;

  if (viz.visibility === 'public') {
    await assertPublicationPublicLink({
      tier: 'user',
      scopeId: user.id,
      source: { artifactId: artifact.id },
      ownerId: user.id,
      credential: input.credential,
    });
  }

  const [previous, slugTaken] = await Promise.all([
    findPreviousPage(artifact.id, user.id),
    PublishedArtifact.exists({ tier: 'user', scopeId: user.id, slug, deletedAt: null }),
  ]);
  if (previous) {
    throw new ConflictError(
      isOfficialPost(previous)
        ? 'This artifact already has an official post. Only a publisher of that organization can change it.'
        : 'This artifact already has a page. Republish it, or unpublish it first.'
    );
  }
  if (slugTaken) {
    throw new ConflictError('This slug is used by another of your pages');
  }
  if (await findPostByFormerAddress({ tier: 'user', scopeId: user.id, slug })) throw slugReserved();

  await enforceExposureCeiling({
    credential: input.credential,
    userId: user.id,
    operation: 'publishStored',
    to: viz.visibility,
    summary: { title: artifact.title },
    organizations: { to: audience.organizationId },
    frozen: {
      params: { artifactId: artifact.id, slug, visibility: viz.visibility, accessGate },
      ...(audience.organizationId ? { organizationId: audience.organizationId } : {}),
      ...contentState(artifact, content),
    },
  });

  const page = await renderPage(artifact, content);
  return writePage({
    user,
    artifact,
    logger,
    slug,
    previous: null,
    settings: { visibility: viz.visibility, organizationId: audience.organizationId, accessGate },
    page,
  });
}

/**
 * One artifact may have several pages (the web flow's "publish as new"); `publicId` names the one to refresh.
 * Omitted, the newest of the caller's pages for the artifact is refreshed (see {@link ownedArtifactPages}).
 */
export async function republishStoredArtifact(input: PublishCommon & { publicId?: string }): Promise<PublishedPage> {
  const { user, artifact } = input;
  const previous = await findPreviousPage(artifact.id, user.id, input.publicId);
  if (!previous) throw new NotFoundError('Artifact is not published');
  if (isOfficialPost(previous)) await assertMayPublishAsOrganization(previous.scopeId, user.id);
  await enforceExposureCeiling({
    credential: input.credential,
    userId: user.id,
    operation: 'republishStored',
    publicId: previous.publicId,
    to: () => pageAudience(previous),
    summary: { title: artifact.title, from: previous.visibility },
    frozen: {
      params: { artifactId: artifact.id, publicId: previous.publicId },
      ...contentState(artifact, input.content),
      pageSha256Index: previous.sha256Index ?? null,
      visibility: previous.visibility,
    },
    page: previous,
  });
  // A republish can push new content to a page that is public or reachable through a live share link.
  if (previous.visibility === 'public' || liveShareTokens(previous).length > 0) {
    await assertPublicationPublicLink({
      tier: previous.tier,
      scopeId: previous.scopeId,
      source: { artifactId: artifact.id },
      ownerId: user.id,
      credential: input.credential,
    });
  }
  const page = await renderPage(artifact, input.content);
  return writePage({ ...input, slug: previous.slug, previous, settings: null, page });
}

export async function unpublishStoredArtifact(input: {
  user: PublishUser;
  artifactId: string;
  logger: PublishLogger;
  credential?: PublicationCredential;
}): Promise<void> {
  const { user, artifactId, logger } = input;
  const page = await PublishedArtifact.findOne({
    'source.artifactId': artifactId,
    ...ownedArtifactPages(user.id),
    // A page of the caller's own goes first: an organization's post comes down only when it is the only page.
  }).sort({ publishedAs: 1, ...LATEST_PAGE_FIRST });
  if (!page) throw new NotFoundError('Artifact is not published');
  if (isOfficialPost(page) && !(await mayUnpublishPublication(page, user))) {
    throw new ForbiddenError('You can no longer manage posts of this organization');
  }
  await enforceExposureCeiling({
    credential: input.credential,
    userId: user.id,
    operation: 'unpublishStored',
    publicId: page.publicId,
    summary: { title: page.title, from: page.visibility as PublishVisibility },
    frozen: { params: { artifactId }, publicId: page.publicId },
  });
  const wasPublic = page.visibility === 'public';
  // As in deletePublishedPage: never delete a page that became a post after it was loaded.
  page.$where = { publishedAs: page.publishedAs ?? null };
  await page.softDelete(user.id).catch((err: unknown) => {
    if (err instanceof Error && err.name === 'DocumentNotFoundError') {
      throw new ConflictError('The published page changed. Reload it before unpublishing.');
    }
    throw err;
  });
  await recordOfficialPostChange('unpublished', page, user.id);
  if (page.listedInExplore) {
    await recordExploreListingChange({
      publicId: page.publicId,
      change: 'removed',
      reason: 'owner',
      userId: user.id,
    });
  }
  // The CDN would otherwise keep serving a taken-down public page until its TTL.
  if (wasPublic) await invalidatePublishCdn(toCacheTarget(page), logger);
  await deletePublishThumbnails([page.publicId], logger);
}
