import { recordExploreListingChange } from '@bike4mind/server-utils/services/publish/exploreListingLog';
import {
  downloadPublishedIndex,
  deleteRetiredPublishedIndex,
  publishedContentSnapshotFilter,
} from '@bike4mind/server-utils/services/publish/currentIndex';
import { assertPublicationPublicLink, type PublicationCredential } from '@server/services/publish/organizationPolicy';
import { organizationAudience } from '@server/services/publish/organizationAudience';
import { teamListingAfterChange } from '@server/services/publish/teamListing';
import { assertNotOwnerOnly } from '@server/services/publish/ownerOnlyPage';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { findConvertedPostOfArtifact, findPostByFormerAddress, resolveAddressUse } from './formerAddress';
import {
  assertMayPublishAsOrganization,
  assertOfficialShape,
  assertSamePublisher,
  officialScopeId,
  recordOfficialPostChange,
} from './officialPublication';
import { getPublishedArtifactsStorage } from '@bike4mind/server-utils/utils/storage/index';
import { isDuplicateKeyError } from '@bike4mind/server-utils/utils/isDuplicateKeyError';
import { isNoSuchKeyError } from '@bike4mind/server-utils/s3/noSuchKeyError';
import { anyTemporarySession } from '@bike4mind/server-utils/sessions/temporarySessionGuard';
import { enqueuePublishThumbnail } from '@bike4mind/server-utils/utils/publishThumbnails';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  HTTPError,
  NotFoundError,
  UnprocessableEntityError,
} from '@bike4mind/server-utils/utils/errors';
import { PublishedArtifact, liveShareTokens, type PublishedArtifactShareToken } from '@bike4mind/database';
import { UNLISTED_FROM_EXPLORE } from '@bike4mind/database/models/content/exploreListedFilter';
import {
  PUBLISH_LIMITS,
  ALLOWED_MIME_PREFIXES,
  ALLOWED_MIME_EXACT,
  ArtifactTypeSchema,
  PublishedAsSchema,
  SLUG_OWNED_BY_OTHER,
  PUBLIC_SHARING_BLOCKED_ERROR_CODE,
  EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
  BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE,
  TEMPORARY_SESSION_REFUSAL,
  normalizePublishTags,
  parseShareImageUrl,
  VISIBILITY_ORDER,
  type ArtifactFile,
  type PublishResult,
  type PublishedAs,
  type PublishScopeTier,
  type PublishVisibility,
  type UploadUrlRequest,
  type UploadUrlResponse,
  type ValidationViolation,
  NOT_ORGANIZATION_MEMBER_CODE,
} from '@bike4mind/common';
import {
  validateBundle,
  checkScopePermission,
  resolveVisibility,
  archivedVersionBytes,
  checkPublishQuota,
  consumePublishAction,
  mintDraftUploadUrl,
  planVersionedPublish,
  versionsPushUpdate,
  buildPublishS3KeyPrefix,
  buildPublishUrlPath,
  invalidatePublishCdn,
  toCacheTarget,
  validateEmbedOrigins,
  buildReactArtifactBundle,
  renderArtifactIndexHtml,
  UnsupportedReactDependencyError,
  ReactArtifactTranspileError,
  mayRepublishSlug,
  type PublishUser,
} from '@server/services/publish';
import { decodeReactPublishUpload } from '@client/app/utils/reactArtifactPublish';
import type { PublishFileSourceResolver } from '@server/services/publish/resolvePublishFileSource';
import { enforceExposureCeiling, opensComments } from '@server/services/publish/exposureCeiling';

/**
 * Business logic of the bundle publish flow: `createBundleUpload` issues a draft and its upload
 * targets, `finalizeBundle` promotes the draft to the canonical key and upserts the record. The
 * legacy `/api/publish/artifact/{upload-url,finalize}` handlers and the v1 routes both call these.
 *
 * Failures throw HTTP errors whose `additionalInfo.errorCode` is one of {@link PUBLISH_BUNDLE_ERROR_CODES}
 * (or a code from a shared helper: quota, embed origins, visibility). Legacy handlers turn them back
 * into their historical `{ error, code? }` bodies with {@link toLegacyPublishErrorResponse}.
 */

export interface PublishLogger {
  info: (message: string) => unknown;
  warn: (message: string, meta?: Record<string, unknown>) => unknown;
}

export type BundlePublisher = PublishUser & { createdAt?: Date | string | null };

const PRESIGNED_URL_EXPIRY_SECONDS = 600; // 10 minutes

/** Error codes minted here. Each throws the HTTP status noted beside it. */
export const PUBLISH_BUNDLE_ERROR_CODES = {
  tooManyFiles: 'too_many_files', // 400
  invalidFilePath: 'invalid_file_path', // 400
  fileTooLarge: 'file_too_large', // 400
  disallowedMimeType: 'disallowed_mime_type', // 400
  bundleTooLarge: 'bundle_too_large', // 400
  missingIndexHtml: 'missing_index_html', // 400
  scopeNotPermitted: 'scope_not_permitted', // 401 | 403
  notOrganizationMember: NOT_ORGANIZATION_MEMBER_CODE, // 403
  invalidDraftId: 'invalid_draft_id', // 400
  draftNotFound: 'draft_not_found', // 404
  draftNotOwned: 'draft_not_owned', // 403
  draftFromTemporarySession: 'draft_from_temporary_session', // 403
  draftVisibilityInvalid: 'draft_visibility_invalid', // 400
  validationFailed: 'validation_failed', // 422, additionalInfo.violations
  slugOwnedByOther: SLUG_OWNED_BY_OTHER, // 403 on a republish by a non-owner, 409 on a lost race
  invalidVisibilityOverride: 'invalid_override', // 400
  baseVersionMismatch: 'base_version_mismatch', // 409: the page is not at the version the republish was built on
  keepMismatch: 'keep_mismatch', // 422: a kept path is not in the current version with that sha
  slugTaken: 'slug_taken', // 409: a create-only publish found a live page at the address
} as const;

// Codes from this file that the legacy bodies never carried as `code`.
const LEGACY_UNCODED = new Set<string>([
  PUBLISH_BUNDLE_ERROR_CODES.tooManyFiles,
  PUBLISH_BUNDLE_ERROR_CODES.invalidFilePath,
  PUBLISH_BUNDLE_ERROR_CODES.fileTooLarge,
  PUBLISH_BUNDLE_ERROR_CODES.disallowedMimeType,
  PUBLISH_BUNDLE_ERROR_CODES.bundleTooLarge,
  PUBLISH_BUNDLE_ERROR_CODES.missingIndexHtml,
  PUBLISH_BUNDLE_ERROR_CODES.scopeNotPermitted,
  PUBLISH_BUNDLE_ERROR_CODES.invalidDraftId,
  PUBLISH_BUNDLE_ERROR_CODES.draftNotFound,
  PUBLISH_BUNDLE_ERROR_CODES.draftNotOwned,
  PUBLISH_BUNDLE_ERROR_CODES.draftFromTemporarySession,
  PUBLISH_BUNDLE_ERROR_CODES.draftVisibilityInvalid,
  PUBLISH_BUNDLE_ERROR_CODES.validationFailed,
]);

// Organization policy refusals (organizationPolicy.ts) go to the shared error handler, whose body keeps
// `errorCode` like every other route's, so the CLI shows the policy message rather than a key-scope hint.
const SHARED_HANDLER_CODES = new Set<string>([
  PUBLIC_SHARING_BLOCKED_ERROR_CODE,
  EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
  BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE,
]);

/**
 * Maps an error thrown by this file's services to the legacy `{ error, code?, details?, violations? }`
 * response, or null for anything else (rate limits, organization policy, unexpected failures), which
 * the caller rethrows to the shared error handler as before.
 */
export function toLegacyPublishErrorResponse(err: unknown): { status: number; body: Record<string, unknown> } | null {
  if (!(err instanceof HTTPError)) return null;
  const { errorCode, details, violations } = (err.additionalInfo ?? {}) as {
    errorCode?: unknown;
    details?: unknown;
    violations?: unknown;
  };
  if (typeof errorCode !== 'string' || SHARED_HANDLER_CODES.has(errorCode)) return null;
  return {
    status: err.statusCode,
    body: {
      error: err.message,
      ...(LEGACY_UNCODED.has(errorCode) ? {} : { code: errorCode }),
      ...(details !== undefined ? { details } : {}),
      ...(violations !== undefined ? { violations } : {}),
    },
  };
}

function validationFailed(violations: ValidationViolation[]): UnprocessableEntityError {
  return new UnprocessableEntityError('Validation failed', {
    errorCode: PUBLISH_BUNDLE_ERROR_CODES.validationFailed,
    violations,
  });
}

function slugOwnedByOther(message: string, make: typeof ForbiddenError | typeof ConflictError) {
  return new make(message, { errorCode: PUBLISH_BUNDLE_ERROR_CODES.slugOwnedByOther });
}

function baseVersionMismatch(): ConflictError {
  return new ConflictError('The page has changed since the version this republish was built on', {
    errorCode: PUBLISH_BUNDLE_ERROR_CODES.baseVersionMismatch,
  });
}

function slugTaken(): ConflictError {
  return new ConflictError('A page already has this address', { errorCode: PUBLISH_BUNDLE_ERROR_CODES.slugTaken });
}

function keepMismatch(path: string): UnprocessableEntityError {
  return new UnprocessableEntityError(`Kept file ${path} is not in the current version with that sha256`, {
    errorCode: PUBLISH_BUNDLE_ERROR_CODES.keepMismatch,
  });
}

// No traversal, no absolute/backslash paths, no control chars, and not the reserved server-written
// draft manifest (an attacker could otherwise request a presigned PUT to overwrite drafts/{id}/_manifest.json).
function assertBundlePath(path: string) {
  if (
    !path ||
    path.includes('..') ||
    path.startsWith('/') ||
    path.includes('\\') ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f]/.test(path) ||
    path === '_manifest.json'
  ) {
    throw new BadRequestError(`Invalid file path: ${path}`, { errorCode: PUBLISH_BUNDLE_ERROR_CODES.invalidFilePath });
  }
}

function assertFileFits(path: string, size: number, mimeType: string) {
  if (size > PUBLISH_LIMITS.maxFileBytes) {
    throw new BadRequestError(`File ${path} exceeds per-file limit`, {
      errorCode: PUBLISH_BUNDLE_ERROR_CODES.fileTooLarge,
    });
  }
  if (!isAllowedMime(mimeType)) {
    throw new BadRequestError(`Disallowed MIME type for ${path}: ${mimeType}`, {
      errorCode: PUBLISH_BUNDLE_ERROR_CODES.disallowedMimeType,
    });
  }
}

function isAllowedMime(mimeType: string): boolean {
  return ALLOWED_MIME_EXACT.includes(mimeType) || ALLOWED_MIME_PREFIXES.some(p => mimeType.startsWith(p));
}

/** Short public id for /p/r|f URLs (no nanoid dep in this package). */
export function uuidPublicId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 12);
}

export function decodeReactUpload(raw: string, siblings: string[]): { source: string; files: Record<string, string> } {
  try {
    const { entry, files } = decodeReactPublishUpload(raw, siblings);
    return { source: entry, files };
  } catch (err) {
    throw new ReactArtifactTranspileError((err as Error).message);
  }
}

async function assertScope(user: PublishUser, tier: UploadUrlRequest['tier'], scopeId: string) {
  const perm = await checkScopePermission({ user, tier, scopeId });
  if (!perm.ok) {
    const errorCode = perm.code ?? PUBLISH_BUNDLE_ERROR_CODES.scopeNotPermitted;
    throw new HTTPError(perm.status, perm.error, { errorCode });
  }
}

function assertVisibility(tier: UploadUrlRequest['tier'], visibility: string | undefined) {
  const viz = resolveVisibility(tier, visibility as UploadUrlRequest['visibility']);
  if (!viz.ok) {
    throw new BadRequestError(viz.error, { errorCode: viz.code });
  }
  return viz;
}

/**
 * May `user` write this address? An existing page asks the manage rule and keeps whose name it is under; a new
 * official post asks for the right to publish as the org. A new personal page is covered by assertScope.
 */
async function assertMayWriteAddress(
  existing: { ownerId: string; publishedAs?: PublishedAs | null } | null,
  target: { tier: PublishScopeTier; scopeId: string; publishedAs?: PublishedAs | null },
  user: PublishUser
): Promise<void> {
  if (!existing) {
    if (target.publishedAs === 'organization') await assertMayPublishAsOrganization(target.scopeId, user.id);
    return;
  }
  const { ownerId, publishedAs } = existing;
  if (!(await mayRepublishSlug({ ownerId, publishedAs, tier: target.tier, scopeId: target.scopeId }, user))) {
    throw slugOwnedByOther("You don't have permission to manage this page", ForbiddenError);
  }
  assertSamePublisher(existing, target);
}

/**
 * Where a publish must land. A page converted into an official post left its address behind: an update from the same
 * source goes to the post, as the organization, and nothing else may take the address. The ordinary checks for an
 * official post (its shape, and the right to publish it) then apply to the result.
 *
 * Publishing the source as the organization at an unused address also goes to its converted post, which need not be at
 * the address the caller derived. Must match findOfficialPost.
 */
async function resolveBundleTarget<
  T extends {
    tier: PublishScopeTier;
    scopeId: string;
    slug: string;
    publishedAs?: PublishedAs;
    source?: { artifactId?: string };
  },
>(request: T, userId: string, createOnly: boolean | undefined): Promise<T> {
  const use = await resolveAddressUse(
    { tier: request.tier, scopeId: request.scopeId, slug: request.slug },
    request.source
  );
  if (use.kind === 'ordinary') {
    const artifactId = request.source?.artifactId;
    if (createOnly || request.publishedAs !== 'organization' || !artifactId) return request;
    const { tier, scopeId, slug } = request;
    if (await PublishedArtifact.exists({ tier, scopeId, slug, deletedAt: null })) return request;
    const post = await findConvertedPostOfArtifact({ organizationId: scopeId, ownerId: userId, artifactId });
    return post ? { ...request, slug: post.slug } : request;
  }
  if (createOnly) throw slugTaken();
  if (use.kind === 'reserved') throw addressReserved();
  const { tier, scopeId, slug } = use.post;
  return { ...request, tier, scopeId, slug, publishedAs: 'organization' };
}

const addressReserved = () =>
  slugOwnedByOther('This address belongs to an official post. Choose a different address.', ConflictError);

export interface CreateBundleUploadInput extends UploadUrlRequest {
  user: BundlePublisher;
  logger: PublishLogger;
  /** Paths of the current version carried over unchanged. Requires `baseSha256Index`. */
  keep?: Array<{ path: string; sha256: string }>;
  /** The current version's `sha256Index` the republish was built on; a mismatch is a 409. */
  baseSha256Index?: string;
  /** Refuse (409 `slug_taken`) when a live page already has the address, whoever owns it. Carried to finalize. */
  createOnly?: boolean;
  /** Stored files copied in server-side at finalize, checked through `resolve` here and again there. */
  fileSources?: { resolve: PublishFileSourceResolver; entries: Array<{ path: string; fileId: string }> };
  credential?: PublicationCredential;
}

/**
 * Validates the bundle declaration, writes the draft manifest, and mints one upload target per
 * uploaded file. `keep` and `fileSources` entries get no upload target; finalize fills them in.
 */
export async function createBundleUpload(input: CreateBundleUploadInput): Promise<UploadUrlResponse> {
  const { user, logger, credential, keep = [], baseSha256Index, createOnly, fileSources, ...request } = input;
  const requested = { ...request, scopeId: officialScopeId(request) };
  const sources = fileSources?.entries ?? [];
  const allPaths = [...requested.files, ...sources, ...keep].map(f => f.path);

  if (allPaths.length > PUBLISH_LIMITS.maxFiles) {
    throw new BadRequestError(`Too many files (max ${PUBLISH_LIMITS.maxFiles})`, {
      errorCode: PUBLISH_BUNDLE_ERROR_CODES.tooManyFiles,
    });
  }
  allPaths.forEach(assertBundlePath);
  let totalBytes = 0;
  for (const f of requested.files) {
    assertFileFits(f.path, f.size, f.mimeType);
    totalBytes += f.size;
  }
  if (allPaths.filter(p => p === 'index.html').length !== 1) {
    throw new BadRequestError('Bundle must contain exactly one index.html at the root', {
      errorCode: PUBLISH_BUNDLE_ERROR_CODES.missingIndexHtml,
    });
  }

  const official = requested.publishedAs === 'organization';
  if (!official) await assertScope(user, requested.tier, requested.scopeId);
  const body = await resolveBundleTarget(requested, user.id, createOnly);
  const viz = assertVisibility(body.tier, body.visibility);

  const existing = await PublishedArtifact.findOne({
    tier: body.tier,
    scopeId: body.scopeId,
    slug: body.slug,
    deletedAt: null,
  })
    .select('ownerId ownerOnly publishedAs sha256Index versions manifest')
    .lean<{
      ownerId: string;
      ownerOnly?: boolean;
      publishedAs?: PublishedAs | null;
      sha256Index?: string;
      versions?: Array<{ sha256Index: string; indexBytes?: number }>;
      manifest?: ArtifactFile[];
    } | null>();
  if (existing && createOnly) throw slugTaken();
  // For an existing page the right to manage it is asked first, so an author who lost it is refused for that
  // rather than for the shape of the request.
  const assertShape = () => assertOfficialShape({ ...body, visibility: viz.visibility });
  if (!existing) assertShape();
  await assertMayWriteAddress(existing, body, user);
  if (viz.visibility !== 'private' || body.gatedToGroupId) assertNotOwnerOnly(existing);
  if (existing) assertShape();
  if (viz.visibility === 'public')
    await assertPublicationPublicLink({ ...body, ownerId: existing?.ownerId ?? user.id, credential });

  // Early answer for a stale base; finalize checks again against the record it overwrites.
  if ((baseSha256Index !== undefined || keep.length > 0) && existing?.sha256Index !== baseSha256Index) {
    throw baseVersionMismatch();
  }
  for (const k of keep) {
    const current = existing?.manifest?.find(f => f.path === k.path);
    if (!current || current.sha256 !== k.sha256) throw keepMismatch(k.path);
    totalBytes += current.size;
  }
  if (fileSources) {
    for (const src of sources) {
      const resolved = await fileSources.resolve(src.fileId);
      assertFileFits(src.path, resolved.size, resolved.mimeType);
      totalBytes += resolved.size;
    }
  }
  if (totalBytes > PUBLISH_LIMITS.maxBundleBytes) {
    throw new BadRequestError('Bundle exceeds total size limit', {
      errorCode: PUBLISH_BUNDLE_ERROR_CODES.bundleTooLarge,
    });
  }

  // Cumulative per-owner storage quota (bytes only; no page-count cap), checked before issuing
  // presigned URLs so no S3 PUTs are wasted. A bundle publish targets a fixed {tier,scopeId,slug}:
  // an existing row there is an in-place overwrite, so it is excluded from usage (a missing one
  // makes the exclusion a no-op). The page's earlier versions stay archived through the overwrite
  // and are added back; whether the current version is archived too depends on the new bytes,
  // which finalize checks.
  const quota = await checkPublishQuota({
    ownerId: user.id,
    orgScopeId: body.tier === 'organization' ? body.scopeId : null,
    publishedAs: body.publishedAs,
    isAdmin: user.isAdmin,
    incoming: {
      bytes: totalBytes,
      fileCount: allPaths.length,
      archivedBytes: archivedVersionBytes(existing?.versions, existing?.sha256Index),
    },
    replacing: { tier: body.tier, scopeId: body.scopeId, slug: body.slug },
  });
  if (!quota.ok) {
    throw new HTTPError(quota.status, quota.error, { errorCode: quota.code, details: quota.details });
  }

  // The daily publish allowance is counted here, once per bundle publish: finalize only promotes
  // the draft this issues. Throws a 429 when used up. If the draft then cannot be issued, no draft
  // id reaches the caller, so the action is handed back.
  const action = await consumePublishAction(user);
  const refundAndRethrow = async (err: unknown): Promise<never> => {
    await action.refund();
    throw err;
  };

  const draftId = crypto.randomUUID();
  const draftPrefix = `drafts/${draftId}/`;
  const expiresAt = new Date(Date.now() + PRESIGNED_URL_EXPIRY_SECONDS * 1000).toISOString();

  const draftTags = normalizePublishTags(body.tags ?? []);
  const draftManifest = {
    draftId,
    createdAt: new Date().toISOString(),
    createdBy: user.id,
    tier: body.tier,
    scopeId: body.scopeId,
    slug: body.slug,
    publishedAs: body.publishedAs,
    title: body.title,
    description: body.description,
    shareImageUrl: body.shareImageUrl ? (parseShareImageUrl(body.shareImageUrl) ?? undefined) : undefined,
    // Carried on the draft so finalize writes them with the artifact. Normalize FIRST and only carry
    // a non-empty result, so neither `[]` nor `['  ']` travels as "clear the tags"; finalize guards
    // the same way.
    tags: draftTags.length ? draftTags : undefined,
    visibility: viz.visibility,
    gatedToGroupId: body.gatedToGroupId,
    // Absent means "keep the current policy" on a republish; finalize writes 'none' on a first publish.
    commentPolicy: body.commentPolicy,
    // Finalize applies the host/open-public rules once the final visibility is settled.
    embedOrigins: body.embedOrigins,
    source: body.source ?? { kind: 'bundle' as const },
    files: body.files,
    keep: keep.length ? keep : undefined,
    baseSha256Index,
    ...(createOnly ? { createOnly: true } : {}),
    fileSources: sources.length ? sources : undefined,
    // Handed back if finalize is frozen for the owner's confirmation and never runs (exposureCeiling.ts).
    allowanceActionId: action.actionId,
  };

  const storage = getPublishedArtifactsStorage();
  await storage
    .upload(Buffer.from(JSON.stringify(draftManifest)), `${draftPrefix}_manifest.json`, {
      ContentType: 'application/json',
    })
    .catch(refundAndRethrow);

  // Hosted -> presigned S3 PUT; self-host -> same-origin proxy URL plus a token header (draftUploadUrl.ts).
  const uploadUrls: UploadUrlResponse['uploadUrls'] = await Promise.all(
    body.files.map(async file => {
      const target = await mintDraftUploadUrl({
        storage,
        key: `${draftPrefix}${file.path}`,
        draftId,
        path: file.path,
        mimeType: file.mimeType,
        size: file.size,
        expiresIn: PRESIGNED_URL_EXPIRY_SECONDS,
      });
      return { path: file.path, ...target, expiresAt };
    })
  ).catch(refundAndRethrow);

  logger.info(
    `[PUBLISH] upload-url draft=${draftId} ${body.tier}/${body.scopeId}/${body.slug} files=${allPaths.length} user=${user.id}`
  );

  return { draftId, uploadUrls };
}

const DraftManifestSchema = z.object({
  draftId: z.string(),
  createdAt: z.string(),
  createdBy: z.string(),
  tier: z.enum(['user', 'project', 'organization']),
  scopeId: z.string(),
  slug: z.string(),
  publishedAs: PublishedAsSchema.optional(),
  title: z.string(),
  description: z.string().optional(),
  shareImageUrl: z.string().optional(),
  tags: z.array(z.string()).optional(),
  visibility: z.enum(['private', 'project', 'organization', 'public']),
  gatedToGroupId: z.string().optional(),
  commentPolicy: z.enum(['none', 'open', 'restricted']).optional(),
  embedOrigins: z.array(z.string()).optional(),
  source: z.object({
    kind: z.enum(['bundle', 'reply', 'fabfile']),
    artifactId: z.string().optional(),
    sessionId: z.string().optional(),
    messageId: z.string().optional(),
    fabFileId: z.string().optional(),
    // Raw artifact content uploaded as index.html; rendered server-side at finalize. `react`
    // transpiles to an inert bundle; every other type is wrapped by renderArtifactIndexHtml.
    // Absent means the bytes are already the final page.
    artifactType: ArtifactTypeSchema.optional(),
    // With artifactType 'react': index.html is a JSON { entry, files } upload of a multi-file app.
    reactSiblings: z.array(z.string()).optional(),
  }),
  files: z.array(z.object({ path: z.string(), size: z.number(), mimeType: z.string() })),
  // Optional so drafts written before incremental republish still parse.
  keep: z.array(z.object({ path: z.string(), sha256: z.string() })).optional(),
  baseSha256Index: z.string().optional(),
  createOnly: z.boolean().optional(),
  fileSources: z.array(z.object({ path: z.string(), fileId: z.string() })).optional(),
  allowanceActionId: z.string().optional(),
});
type DraftManifest = z.infer<typeof DraftManifestSchema>;

/** Must match the lock revise and restore share, see restorePublishedVersion.ts. */
const LOCK_TTL_MS = 180_000;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface FinalizeBundleInput {
  user: BundlePublisher;
  logger: PublishLogger;
  draftId: string;
  /** Needed to finalize a draft with `fileSources`; the v1 finalize route passes it. */
  resolveFileSource?: PublishFileSourceResolver;
  /** Judged per request: the draft never records how it was created. */
  credential?: PublicationCredential;
}

export interface FinalizeBundleResult extends PublishResult {
  /** False when an existing page was overwritten. Not part of any API response. */
  firstPublish: boolean;
}

/** Promotes a draft to its canonical key, upserts the PublishedArtifact record, and returns the page identity. */
export async function finalizeBundle(input: FinalizeBundleInput): Promise<FinalizeBundleResult> {
  const { user, logger, draftId, resolveFileSource, credential } = input;
  if (!UUID_V4.test(draftId)) {
    throw new BadRequestError('Invalid draftId format', { errorCode: PUBLISH_BUNDLE_ERROR_CODES.invalidDraftId });
  }

  const draftPrefix = `drafts/${draftId}/`;
  const storage = getPublishedArtifactsStorage();

  // 1. Read draft manifest
  const draftNotFound = () =>
    new NotFoundError('Draft not found or expired', { errorCode: PUBLISH_BUNDLE_ERROR_CODES.draftNotFound });
  let manifest: DraftManifest;
  try {
    const buf = await storage.download(`${draftPrefix}_manifest.json`);
    const m = DraftManifestSchema.safeParse(JSON.parse(buf.toString('utf-8')));
    if (!m.success) throw draftNotFound();
    manifest = { ...m.data, scopeId: officialScopeId(m.data) };
  } catch {
    throw draftNotFound();
  }

  // 2. Re-check permission (defense in depth)
  if (manifest.createdBy !== user.id && !user.isAdmin) {
    throw new ForbiddenError('You did not create this draft', { errorCode: PUBLISH_BUNDLE_ERROR_CODES.draftNotOwned });
  }
  if (await anyTemporarySession([manifest.source.sessionId])) {
    throw new ForbiddenError(`${TEMPORARY_SESSION_REFUSAL} published.`, {
      errorCode: PUBLISH_BUNDLE_ERROR_CODES.draftFromTemporarySession,
    });
  }
  if (manifest.publishedAs !== 'organization') await assertScope(user, manifest.tier, manifest.scopeId);
  // Again here: the page may have been converted since the upload.
  manifest = await resolveBundleTarget(manifest, user.id, manifest.createOnly);
  assertOfficialShape(manifest);
  const viz = resolveVisibility(manifest.tier, manifest.visibility);
  if (!viz.ok || viz.visibility !== manifest.visibility) {
    throw new BadRequestError('Draft visibility is no longer valid for this scope', {
      errorCode: PUBLISH_BUNDLE_ERROR_CODES.draftVisibilityInvalid,
    });
  }

  // 3. Previous version (overwrite-in-place forensics). Read before the files so a stale base fails first.
  const previous = await PublishedArtifact.findOne({
    tier: manifest.tier,
    scopeId: manifest.scopeId,
    slug: manifest.slug,
    deletedAt: null,
  })
    .select(
      'publicId publishedAt ownerId ownerOnly publishedAs lastPublishedBy size sha256Index indexObjectPath versions accessGate visibility organizationId shareTokens source.artifactId v1ArtifactId manifest commentPolicy embedOrigins gatedToGroupId agentUpdatePermission listedInExplore'
    )
    .lean<{
      publicId: string;
      publishedAt: Date;
      ownerId: string;
      ownerOnly?: boolean;
      publishedAs?: PublishedAs | null;
      lastPublishedBy?: string;
      size: { totalBytes: number; fileCount: number };
      sha256Index?: string;
      indexObjectPath?: string | null;
      versions?: Array<{ sha256Index: string; indexBytes?: number }>;
      accessGate?: unknown;
      visibility?: string;
      organizationId?: string | null;
      shareTokens?: PublishedArtifactShareToken[];
      source?: { artifactId?: string };
      v1ArtifactId?: string;
      manifest?: ArtifactFile[];
      commentPolicy?: string;
      embedOrigins?: string[];
      gatedToGroupId?: string;
      agentUpdatePermission?: { visibility: string } | null;
      listedInExplore?: boolean;
    } | null>();

  // Asked after the lookup too, so a conversion that finished between the two cannot leave its old address looking
  // free.
  if (!previous && (await findPostByFormerAddress(manifest))) throw addressReserved();
  // Checked again here: another publish may have taken the address since the upload.
  if (previous && manifest.createOnly) throw slugTaken();
  await assertMayWriteAddress(previous, manifest, user);
  if (manifest.visibility !== 'private' || manifest.gatedToGroupId) assertNotOwnerOnly(previous);
  // Checked against the page's owner, who keeps it when an admin republishes (ownerId below). A page
  // with live share links is publicly reachable whatever its visibility, so it is checked too.
  if (manifest.visibility === 'public' || (previous?.shareTokens?.length && liveShareTokens(previous).length > 0))
    await assertPublicationPublicLink({ ...manifest, ownerId: previous?.ownerId ?? user.id, credential });
  const previousOrganization = previous?.visibility === 'organization' ? (previous.organizationId ?? null) : null;
  const audience = await organizationAudience({
    tier: manifest.tier,
    visibility: viz.visibility,
    ownerId: previous?.ownerId ?? user.id,
    current: previousOrganization,
  });
  if (!audience.ok) throw new BadRequestError(audience.error, { errorCode: audience.code });

  const teamListing = await teamListingAfterChange({
    before: previous && { tier: manifest.tier, visibility: previous.visibility },
    after: manifest,
    ownerId: previous?.ownerId ?? user.id,
    actor: user,
  });

  // 3a. The prior canonical index.html, archived at step 6 before this overwrite so its bytes
  // survive in version history (served later via ?v={sha}). Read here because what it archives
  // counts toward the quota below, and a kept index.html is carried over from it. Best-effort:
  // nothing to archive on a first promote / missing prior.
  const canonicalPrefix = buildPublishS3KeyPrefix(manifest.tier, manifest.scopeId, manifest.slug);
  const priorIndex = previous?.sha256Index
    ? await downloadPublishedIndex({ ...previous, storageKeyPrefix: canonicalPrefix }, storage).catch(() => null)
    : null;

  if (
    (manifest.baseSha256Index !== undefined || manifest.keep?.length) &&
    previous?.sha256Index !== manifest.baseSha256Index
  ) {
    throw baseVersionMismatch();
  }

  // 4. Collect every file: uploaded to the draft, copied from a stored file, or kept from the current version
  const filesWithMeta: ArtifactFile[] = [];
  const violations: ValidationViolation[] = [];
  const bufferCache = new Map<string, Buffer>();

  for (const declared of manifest.files) {
    try {
      const buf = await storage.download(`${draftPrefix}${declared.path}`);
      if (buf.length > PUBLISH_LIMITS.maxFileBytes) {
        violations.push({
          type: 'size_exceeded',
          message: `File ${declared.path} (${buf.length}B) exceeds per-file limit`,
          file: declared.path,
        });
        continue;
      }
      filesWithMeta.push({
        path: declared.path,
        size: buf.length,
        mimeType: declared.mimeType,
        sha256: createHash('sha256').update(buf).digest('hex'),
      });
      bufferCache.set(declared.path, buf);
    } catch {
      violations.push({
        type: 'invalid_asset_url',
        message: `Expected file missing from draft: ${declared.path}`,
        file: declared.path,
      });
    }
  }
  if (manifest.fileSources?.length && !resolveFileSource) {
    throw new BadRequestError('This draft copies stored files; finalize it through /api/v1/published-pages', {
      errorCode: PUBLISH_BUNDLE_ERROR_CODES.invalidDraftId,
    });
  }
  for (const src of manifest.fileSources ?? []) {
    // Re-resolved, not trusted from the draft: access or moderation may have changed since upload.
    const resolved = await resolveFileSource!(src.fileId);
    // The stored file's type or size may have changed since upload, so re-check before reading it.
    if (!isAllowedMime(resolved.mimeType)) {
      violations.push({
        type: 'invalid_mime_type',
        message: `Disallowed MIME type for ${src.path}: ${resolved.mimeType}`,
        file: src.path,
      });
      continue;
    }
    if (resolved.size > PUBLISH_LIMITS.maxFileBytes) {
      violations.push({
        type: 'size_exceeded',
        message: `File ${src.path} (${resolved.size}B) exceeds per-file limit`,
        file: src.path,
      });
      continue;
    }
    // Only a missing object is a violation; other storage errors are rethrown so they stay retryable.
    const buf = await resolved.read().catch((err: unknown) => {
      if (isNoSuchKeyError(err)) return null;
      throw err;
    });
    if (!buf) {
      violations.push({ type: 'invalid_asset_url', message: `Stored file unreadable: ${src.path}`, file: src.path });
      continue;
    }
    if (buf.length > PUBLISH_LIMITS.maxFileBytes) {
      violations.push({
        type: 'size_exceeded',
        message: `File ${src.path} (${buf.length}B) exceeds per-file limit`,
        file: src.path,
      });
      continue;
    }
    filesWithMeta.push({
      path: src.path,
      size: buf.length,
      mimeType: resolved.mimeType,
      sha256: createHash('sha256').update(buf).digest('hex'),
    });
    bufferCache.set(src.path, buf);
  }
  // Kept files are re-read from the canonical prefix and re-hashed, so the promote below rewrites
  // exactly the bytes the caller named. The base check alone cannot prove that: it pins index.html only.
  // A missing object is a keep mismatch (422); any other storage error is rethrown so it stays retryable.
  const readKept = async (path: string): Promise<Buffer | null> => {
    try {
      if (path !== 'index.html') return await storage.download(`${canonicalPrefix}${path}`);
      return priorIndex ?? (await downloadPublishedIndex({ ...previous!, storageKeyPrefix: canonicalPrefix }, storage));
    } catch (err) {
      if (isNoSuchKeyError(err)) return null;
      throw err;
    }
  };
  for (const k of manifest.keep ?? []) {
    const current = previous?.manifest?.find(f => f.path === k.path);
    const buf = current ? await readKept(k.path) : null;
    if (!current || !buf || createHash('sha256').update(buf).digest('hex') !== k.sha256) throw keepMismatch(k.path);
    filesWithMeta.push({ path: k.path, size: buf.length, mimeType: current.mimeType, sha256: k.sha256 });
    bufferCache.set(k.path, buf);
  }
  if (violations.length > 0) throw validationFailed(violations);

  // 4a. Above the key's exposure ceiling this is frozen on the exact bytes collected above, for the owner to confirm.
  await enforceExposureCeiling({
    credential,
    userId: user.id,
    operation: 'finalize',
    publicId: previous?.publicId ?? null,
    // A live share link keeps a republished page reachable by anyone holding it, whatever its visibility.
    to: () => (previous && liveShareTokens(previous).length > 0 ? 'public' : manifest.visibility),
    summary: { title: manifest.title, from: previous?.visibility as PublishVisibility | undefined },
    organizations: { from: previousOrganization, to: audience.organizationId },
    frozen: {
      params: { draftId },
      visibility: manifest.visibility,
      ...(audience.organizationId ? { organizationId: audience.organizationId } : {}),
      files: filesWithMeta.map(f => ({ path: f.path, sha256: f.sha256 })),
      previousSha256Index: previous?.sha256Index ?? null,
      previousVisibility: previous?.visibility ?? null,
      ...(previousOrganization ? { previousOrganizationId: previousOrganization } : {}),
    },
    allowanceActionId: manifest.allowanceActionId,
    page: previous ? { ...previous, visibility: previous.visibility ?? 'private' } : undefined,
    // Raw origins against the stored normalized list: a spelling difference reads as new, which only confirms.
    // A raised stored visibility counts too: a live share link already reads as `public` in `to`, so the
    // audience comparison alone cannot see it, and the raise outlives the link. So does a move to another
    // organization, which keeps the `organization` label.
    widensOtherwise:
      !!previous &&
      (VISIBILITY_ORDER.indexOf(manifest.visibility) >
        VISIBILITY_ORDER.indexOf((previous.visibility ?? 'private') as PublishVisibility) ||
        opensComments(previous.commentPolicy, manifest.commentPolicy ?? previous.commentPolicy) ||
        (manifest.embedOrigins ?? []).some(origin => !(previous.embedOrigins ?? []).includes(origin)) ||
        (manifest.gatedToGroupId !== undefined && manifest.gatedToGroupId !== previous.gatedToGroupId) ||
        (audience.organizationId !== null && audience.organizationId !== previousOrganization)),
  });

  // 5. Locate index.html (required)
  const indexEntry = filesWithMeta.find(f => f.path === 'index.html');
  if (!indexEntry) {
    throw validationFailed([{ type: 'missing_index', message: 'Bundle must contain an index.html at root' }]);
  }

  // 5a. React artifacts upload raw JSX as index.html; transpile it into a self-contained inert
  // HTML bundle here so the size caps, validateBundle, and promote below all operate on the FINAL
  // served bytes. Rejectable input (unsupported dep / bad JSX / unresolvable import) becomes a
  // clean 422 violation rather than a broken published page.
  // A kept or copied index.html is already the final page, so only an uploaded one is rendered.
  const indexUploaded = manifest.files.some(f => f.path === 'index.html');
  if (indexUploaded && manifest.source.artifactType === 'react') {
    try {
      const uploaded = bufferCache.get('index.html')!.toString('utf-8');
      const siblings = manifest.source.reactSiblings;
      const { indexHtml: bundled } = await buildReactArtifactBundle(
        siblings
          ? { ...decodeReactUpload(uploaded, siblings), title: manifest.title }
          : { source: uploaded, title: manifest.title }
      );
      const buf = Buffer.from(bundled, 'utf-8');
      bufferCache.set('index.html', buf);
      indexEntry.size = buf.length;
      indexEntry.sha256 = createHash('sha256').update(buf).digest('hex');
    } catch (err) {
      if (err instanceof UnsupportedReactDependencyError || err instanceof ReactArtifactTranspileError) {
        throw validationFailed([{ type: 'forbidden_pattern', message: err.message, file: 'index.html' }]);
      }
      throw err;
    }
  } else if (indexUploaded && manifest.source.artifactType) {
    // Non-react artifact types signal "render this raw content server-side": wrap the uploaded
    // source into the canonical published page (bytes pinned in renderArtifactHtml.test.ts).
    const rendered = renderArtifactIndexHtml(
      manifest.source.artifactType,
      bufferCache.get('index.html')!.toString('utf-8'),
      manifest.title
    );
    const buf = Buffer.from(rendered, 'utf-8');
    bufferCache.set('index.html', buf);
    indexEntry.size = buf.length;
    indexEntry.sha256 = createHash('sha256').update(buf).digest('hex');
  }

  // 5b. Size caps (post-transpile, so a React bundle's FINAL size is what's enforced)
  const totalBytes = filesWithMeta.reduce((sum, f) => sum + f.size, 0);
  if (indexEntry.size > PUBLISH_LIMITS.maxFileBytes) {
    throw validationFailed([
      {
        type: 'size_exceeded',
        message: `index.html (${indexEntry.size}B) exceeds per-file limit`,
        file: 'index.html',
      },
    ]);
  }
  if (totalBytes > PUBLISH_LIMITS.maxBundleBytes) {
    throw validationFailed([{ type: 'size_exceeded', message: `Bundle total ${totalBytes}B exceeds cap` }]);
  }

  // 5c. Validate the (possibly transpiled) index.html
  const validation = validateBundle({
    indexHtml: bufferCache.get('index.html')!.toString('utf-8'),
    manifest: filesWithMeta.map(f => ({ path: f.path, mimeType: f.mimeType })),
  });
  if (!validation.valid) throw validationFailed(validation.violations);

  // 5d. Version history (deduped by content sha, `previous` null -> [new] only) and 5e, the cumulative
  // per-owner quota re-check (defense in depth - the draft may have been issued before other publishes
  // consumed the allowance). One call: the quota counts the archived versions as they stand after this publish.
  const now = new Date();
  const { versionsToPush, quota } = await planVersionedPublish({
    previous,
    priorIndex,
    incoming: {
      sha256: indexEntry.sha256,
      publishedBy: user.id,
      publishedAt: now,
      size: { totalBytes, fileCount: filesWithMeta.length },
      indexBytes: indexEntry.size,
    },
    quota: {
      ownerId: user.id,
      orgScopeId: manifest.tier === 'organization' ? manifest.scopeId : null,
      publishedAs: manifest.publishedAs,
      isAdmin: user.isAdmin,
      replacing: { tier: manifest.tier, scopeId: manifest.scopeId, slug: manifest.slug },
    },
  });
  if (!quota.ok) {
    throw new HTTPError(quota.status, quota.error, { errorCode: quota.code, details: quota.details });
  }

  // Validate the embed allowlist against the artifact's FINAL open-public state. A re-publish
  // PRESERVES the previous access gate (it is not in the $set below), so open-public means
  // visibility public AND no preserved gate - matching the PATCH path.
  const embed = validateEmbedOrigins(manifest.embedOrigins, {
    isOpenPublic: manifest.visibility === 'public' && !previous?.accessGate,
  });
  if (!embed.ok) {
    throw new BadRequestError(embed.error, { errorCode: embed.code });
  }

  // A based republish that loses the race lost to a newer version, not to another owner.
  const lostRace = () =>
    previous && (manifest.baseSha256Index !== undefined || manifest.keep?.length)
      ? baseVersionMismatch()
      : slugOwnedByOther('This slug was published by another request', ConflictError);

  // The uploads below replace the served files, so hold the lock that conversion, revise and restore share.
  const lockedAt = new Date();
  if (previous) {
    const locked = await PublishedArtifact.updateOne(
      {
        publicId: previous.publicId,
        deletedAt: null,
        publishedAs: previous.publishedAs ?? null,
        ...publishedContentSnapshotFilter(previous),
        $or: [{ revisingAt: null }, { revisingAt: { $lt: new Date(lockedAt.getTime() - LOCK_TTL_MS) } }],
      },
      { $set: { revisingAt: lockedAt } },
      { runValidators: true }
    );
    if (locked.matchedCount === 0) throw lostRace();
  }
  const releaseLock = async () => {
    if (!previous) return;
    await PublishedArtifact.updateOne(
      { publicId: previous.publicId, revisingAt: lockedAt },
      { $set: { revisingAt: null } },
      { runValidators: true }
    ).catch(() => undefined);
  };

  // 6. Promote draft -> canonical prefix, archiving the prior index.html read at 3a first. Best-effort.
  let archivedPrevious = false;
  if (previous?.sha256Index && priorIndex) {
    try {
      await storage.upload(priorIndex, `${canonicalPrefix}versions/${previous.sha256Index}.html`, {
        ContentType: 'text/html',
      });
      archivedPrevious = true;
    } catch (error) {
      logger.warn('[PUBLISH] Could not archive the prior page; retaining its payload', { error });
    }
  }
  try {
    for (const file of filesWithMeta) {
      await storage.upload(bufferCache.get(file.path)!, `${canonicalPrefix}${file.path}`, {
        ContentType: file.mimeType,
      });
    }
  } catch (error) {
    await releaseLock();
    throw error;
  }
  bufferCache.clear();

  // 7. Upsert record (versionsToPush from 5d)
  const publicId = previous?.publicId ?? uuidPublicId();
  const publishTags = normalizePublishTags(manifest.tags ?? []);
  const shareImageUrl = manifest.shareImageUrl ? parseShareImageUrl(manifest.shareImageUrl) : null;
  const ownerId = previous ? previous.ownerId : user.id;
  const update = {
    $set: {
      publicId,
      title: manifest.title,
      description: manifest.description,
      // Guarded on the NORMALIZED length, not the raw one: `[]` is truthy and `['  ']` normalizes to
      // `[]`, so a client that always sends the field would otherwise clear tags on every re-publish.
      // A publish can only ADD tags; clearing belongs to the PATCH path.
      ...(publishTags.length ? { tags: publishTags } : {}),
      // Same add-only rule as tags: a re-publish that omits it keeps the stored image; PATCH clears it.
      ...(shareImageUrl ? { shareImageUrl } : {}),
      visibility: manifest.visibility,
      organizationId: audience.organizationId,
      // Same de-arm as PATCH: a later public re-publish must not re-list the page on its own.
      ...(manifest.visibility !== 'public' && UNLISTED_FROM_EXPLORE),
      ...teamListing,
      gatedToGroupId: manifest.gatedToGroupId,
      // An omitted policy keeps the current one on a republish.
      ...(manifest.commentPolicy || !previous ? { commentPolicy: manifest.commentPolicy ?? 'none' } : {}),
      // Like accessGate, the embed allowlist is managed post-publish via PATCH. Only write a
      // NON-EMPTY validated list so a plain re-publish can only ADD grants, never clobber to [].
      ...(embed.value.length > 0 ? { embedOrigins: embed.value } : {}),
      ownerId,
      ...(manifest.publishedAs ? { publishedAs: manifest.publishedAs } : {}),
      lastPublishedBy: user.id,
      source: manifest.source,
      storageKeyPrefix: canonicalPrefix,
      size: { totalBytes, fileCount: filesWithMeta.length },
      sha256Index: indexEntry.sha256,
      manifest: filesWithMeta,
      publishedAt: now,
      previousVersionMeta: previous
        ? {
            publishedAt: previous.publishedAt,
            publishedBy: previous.lastPublishedBy ?? previous.ownerId,
            size: previous.size,
            sha256Index: previous.sha256Index ?? '',
          }
        : undefined,
    },
    // Append this version to the history (oldest -> newest), deduped by content sha and
    // backfilling the replaced version if not yet recorded. Bytes for the current entry live at
    // index.html; older entries at versions/{sha}.html.
    ...versionsPushUpdate(versionsToPush),
  };
  const scope = { tier: manifest.tier, scopeId: manifest.scopeId, slug: manifest.slug, deletedAt: null, ownerId };
  // Replacing a v1-published page with a different artifact must drop its one-page-per-artifact
  // marker, or the old artifact stays locked out of publishing elsewhere.
  const v1MarkerUnset =
    previous?.v1ArtifactId && previous.v1ArtifactId !== manifest.source.artifactId ? { v1ArtifactId: 1 } : {};
  // A first publish includes its newly allocated identity in the upsert filter, so it cannot
  // match a competing publisher's row. The unique live-slug index rejects that insert instead.
  // update-validators-off: moved verbatim from the finalize handler; publish-time validation is done above
  const saved = await PublishedArtifact.findOneAndUpdate(
    {
      ...scope,
      publicId,
      ...(previous
        ? {
            ...publishedContentSnapshotFilter(previous),
            publishedAs: previous.publishedAs ?? null,
            revisingAt: lockedAt,
          }
        : {}),
    },
    {
      ...update,
      ...(previous
        ? { $set: { ...update.$set, revisingAt: null }, $unset: { indexObjectPath: 1, ...v1MarkerUnset } }
        : {}),
    },
    { upsert: !previous, returnDocument: 'after' }
  ).catch(async (err: unknown) => {
    if (isDuplicateKeyError(err)) return null;
    await releaseLock();
    throw err;
  });
  if (!saved) {
    await releaseLock();
    throw lostRace();
  }

  await recordOfficialPostChange(previous ? 'updated' : 'published', saved, user.id);
  if (previous?.listedInExplore && manifest.visibility !== 'public') {
    await recordExploreListingChange({ publicId, change: 'removed', reason: 'not_public', userId: user.id });
  }

  if (previous && archivedPrevious) {
    await deleteRetiredPublishedIndex({ ...previous, storageKeyPrefix: canonicalPrefix }, storage, error =>
      logger.warn('[PUBLISH] Could not remove a retired page payload', { error })
    );
  }

  // 7b. The public `/p/...` page is CDN-cached, so purge it after an overwrite. Gated pages are
  // no-store, so skip unless the page is or WAS public (a downgrade must purge the public copy). Best-effort.
  if (saved.visibility === 'public' || previous?.visibility === 'public') {
    await invalidatePublishCdn(toCacheTarget(saved), logger);
  }

  // 7c. Owner-only thumbnail of the version just promoted. Best-effort and never throws: a failed
  // enqueue leaves the card on its generated cover.
  if (manifest.source.kind === 'bundle') {
    await enqueuePublishThumbnail({ publicId: saved.publicId, versionId: indexEntry.sha256 }, logger);
  }

  // 8. Best-effort draft cleanup. The manifest goes first and is awaited: a pending MCP finalize hold on this
  // draft refunds its allowance only while the manifest exists (executeMcpConfirmation `refundAllowance`).
  await storage.delete(`${draftPrefix}_manifest.json`).catch(() => undefined);
  void (async () => {
    try {
      for (const file of manifest.files) {
        await storage.delete(`${draftPrefix}${file.path}`).catch(() => undefined);
      }
    } catch {
      logger.warn(`[PUBLISH] finalize: draft cleanup failed for ${draftId}`);
    }
  })();

  const url = buildPublishUrlPath(manifest.tier, manifest.scopeId, manifest.slug);
  logger.info(
    `[PUBLISH] finalize draft=${draftId} -> ${url} (bytes=${totalBytes}, files=${filesWithMeta.length}, overwrote=${!!previous})`
  );

  return {
    publicId: saved.publicId,
    url,
    tier: manifest.tier,
    scopeId: manifest.scopeId,
    slug: manifest.slug,
    visibility: manifest.visibility,
    publishedAt: now.toISOString(),
    firstPublish: !previous,
  };
}
