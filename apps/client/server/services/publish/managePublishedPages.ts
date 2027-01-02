import { recordExploreListingChange } from '@bike4mind/server-utils/services/publish/exploreListingLog';
import { ownerBoundAgentUpdatePermission } from './ownerBoundAgentUpdatePermission';
import bcrypt from 'bcryptjs';
import {
  VISIBILITY_ORDER,
  normalizePublishTags,
  parseShareImageUrl,
  type ExploreAudience,
  type PublishVisibility,
} from '@bike4mind/common';
import { PublishedArtifact, liveShareTokenMatch, liveShareTokens } from '@bike4mind/database';
import { UNLISTED_FROM_EXPLORE } from '@bike4mind/database/models/content/exploreListedFilter';
import { registrableDomain } from '@bike4mind/utils/registrableDomain';
import { deletePublishThumbnails } from '@bike4mind/server-utils/utils/publishThumbnails';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  type HTTPError,
} from '@bike4mind/server-utils/utils/errors';
import type { assertOutboundActionAllowed } from '@server/auth/assertOutboundActionAllowed';
// The barrel, not the sibling files: the legacy route tests mock it and must keep covering this code.
import {
  loadLivePublisher,
  invalidatePublishCdn,
  restrictDuplicatePublications,
  resolveVisibility,
  toCacheTarget,
  validateEmbedOrigins,
  type PublishUser,
} from '@server/services/publish';
import { assertPublicationPublicLink, type PublicationCredential } from './organizationPolicy';
import { organizationAudience } from './organizationAudience';
import {
  isOfficialPost,
  mayManagePublication,
  mayUnpublishPublication,
  ownerLivePublicationsFilter,
  type ControlledPublication,
  organizationMemberIds,
} from './publicationControl';
import { OFFICIAL_POST_ERROR_CODES, officialMustBePublic, recordOfficialPostChange } from './officialPublication';
import { assertNotOwnerOnly, PAGE_OWNER_ONLY_ERROR_CODE } from './ownerOnlyPage';
import { consumePublishAction } from './publishRateLimit';
import { isExploreOpenTo, isExplorePublicOpen } from './exploreAccess';
import { isTeamPage, isTeamShareable, teamListingAfterChange } from './teamListing';
import { enforceExposureCeiling, opensComments, pageAudience } from './exposureCeiling';
import type { PublishedPageRecord } from './listPublishedPages';

/**
 * List, read, update and delete published pages. Transport-free: each function returns the internal
 * document shape (or throws a typed HTTP error carrying `additionalInfo.errorCode`), and each door
 * maps the result and the errors to its own wire format.
 */

type ManageLogger = NonNullable<Parameters<typeof invalidatePublishCdn>[1]>;
type OutboundRequest = Parameters<typeof assertOutboundActionAllowed>[1];
type ManageUser = PublishUser & NonNullable<Parameters<typeof assertOutboundActionAllowed>[0]>;

export type ManagePublishedPageErrorCode =
  | 'authentication_required'
  | 'forbidden'
  | 'not_found'
  | 'invalid_override'
  | 'invalid_domain'
  | 'gate_requires_enforcing_surface'
  | 'embed_origin_invalid'
  | 'embed_origin_self'
  | 'embed_origin_limit'
  | 'embed_requires_open_public'
  | 'page_changed'
  | typeof OFFICIAL_POST_ERROR_CODES.mustBePublic
  | typeof PAGE_OWNER_ONLY_ERROR_CODE
  | 'feature_disabled';

const MANAGE_ERROR_CODES: ReadonlySet<string> = new Set<ManagePublishedPageErrorCode>([
  'authentication_required',
  'forbidden',
  'not_found',
  'invalid_override',
  'invalid_domain',
  'gate_requires_enforcing_surface',
  'embed_origin_invalid',
  'embed_origin_self',
  'embed_origin_limit',
  'embed_requires_open_public',
  'page_changed',
  OFFICIAL_POST_ERROR_CODES.mustBePublic,
  PAGE_OWNER_ONLY_ERROR_CODE,
  'feature_disabled',
]);

/** True for an error thrown by this module; other errors (policy, trust gate) pass through untouched. */
export function isManagePublishedPageError(error: unknown): error is HTTPError {
  if (!(error instanceof Error) || !('statusCode' in error)) return false;
  const info = (error as HTTPError).additionalInfo;
  // The embed validator's code is passed through as `legacyCode`, so an unlisted validator code still maps.
  return (
    (typeof info?.errorCode === 'string' && MANAGE_ERROR_CODES.has(info.errorCode)) || 'legacyCode' in (info ?? {})
  );
}

/** The body the `/api/publish/artifacts` routes have always returned for these errors. */
export function toLegacyErrorBody(error: HTTPError): { error: string; code?: string } {
  const legacyCode = error.additionalInfo?.legacyCode;
  return { error: error.message, ...(typeof legacyCode === 'string' && { code: legacyCode }) };
}

function fail(
  Error_: typeof BadRequestError | typeof ForbiddenError | typeof NotFoundError | typeof UnauthorizedError,
  errorCode: ManagePublishedPageErrorCode,
  message: string,
  legacyCode?: string
): never {
  throw new Error_(message, { errorCode, ...(legacyCode && { legacyCode }) });
}

export function canManage(artifact: ControlledPublication, user: { id: string; isAdmin?: boolean }): Promise<boolean> {
  return mayManagePublication(artifact, user);
}

export {
  listPublishedPages,
  LIST_DEFAULT_LIMIT,
  LIST_MAX_LIMIT,
  type ListPublishedPagesInput,
  type ListPublishedPagesResult,
  type PublishedPageRecord,
} from './listPublishedPages';

// ---------- get ----------

export interface GetPublishedPageInput {
  /** Absent for an anonymous viewer of a public page. */
  user?: PublishUser;
  publicId: string;
}

export interface GetPublishedPageResult {
  /**
   * For a manager, the management document (secrets and content snapshots removed). For any other
   * viewer, the same stripped document: the door must narrow it to its public display fields.
   */
  artifact: PublishedPageRecord;
  isManager: boolean;
}

export async function getPublishedPage(input: GetPublishedPageInput): Promise<GetPublishedPageResult> {
  const { user, publicId } = input;
  // .lean() bypasses the schema's toJSON strip, so the share-token capability, the thumbnail record
  // (owner-only, signed link on the owner list) and content snapshots are projected out here.
  const artifact = await PublishedArtifact.findOne({ publicId, deletedAt: null })
    .select('-shareTokens.token -thumbnail -accessGate.passphraseHash -citables -renderedBody')
    .lean<(PublishedPageRecord & ControlledPublication & { visibility: string }) | null>();
  if (!artifact) fail(NotFoundError, 'not_found', 'Artifact not found');
  const isManager = !!user && (await canManage(artifact, user));
  if (artifact.visibility !== 'public') {
    if (!user) fail(UnauthorizedError, 'authentication_required', 'Authentication required');
    if (!isManager) fail(ForbiddenError, 'forbidden', 'Not authorized to view this artifact');
  }
  // A gated public page must not leak display metadata to a non-manager who knows the id: the same
  // 404 as a private page. The same plain 404 for a deleted, banned or suspended owner.
  if (artifact.visibility === 'public' && artifact.accessGate && !isManager) {
    fail(NotFoundError, 'not_found', 'Artifact not found');
  }
  if (!isManager && !(await loadLivePublisher(artifact))) {
    fail(NotFoundError, 'not_found', 'Artifact not found');
  }
  if (!isManager) return { artifact, isManager };
  const managed: PublishedPageRecord = { ...artifact };
  if ('agentUpdatePermission' in managed) {
    managed.agentUpdatePermission = ownerBoundAgentUpdatePermission(artifact);
  }
  delete managed.citables;
  delete managed.renderedBody;
  if (managed.accessGate && typeof managed.accessGate === 'object') {
    const gate = { ...managed.accessGate } as Record<string, unknown>;
    delete gate.passphraseHash;
    managed.accessGate = gate;
  }
  return { artifact: managed, isManager };
}

// ---------- update ----------

/** A passphrase arrives in plain text from a request, or already hashed when a confirmed action is replayed. */
export type PublishedPageAccessGatePatch =
  | { kind: 'passphrase'; passphrase: string }
  | { kind: 'passphrase'; passphraseHash: string }
  | { kind: 'domain'; allowedDomains: string[] }
  | null;

export interface PublishedPagePatch {
  title?: string;
  description?: string;
  /** Link-card image; `null` clears it, falling back to the deploy default image. */
  shareImageUrl?: string | null;
  /** Full replace: `[]` clears every tag. */
  tags?: string[];
  visibility?: PublishVisibility;
  commentPolicy?: 'none' | 'open' | 'restricted';
  discoverable?: boolean;
  /** Only the owner may turn it on; cleared whenever the page is not public and ungated. */
  listedInExplore?: boolean;
  /** Who Explore shows the listed page to. Only the owner may choose `everyone`; listing without it means `members`. */
  exploreAudience?: ExploreAudience;
  /** Shown to a team in Explore: a Team page's own, or for a public personal page the one the owner is working
   *  in, whose members then skip the access gate. Only the owner may turn it on. */
  listedForTeam?: boolean;
  /** `null` clears the gate. */
  accessGate?: PublishedPageAccessGatePatch;
  /** Raw strings, normalized and validated here. `[]` clears the allowlist. */
  embedOrigins?: string[];
}

export interface UpdatePublishedPageInput {
  user: ManageUser;
  logger: ManageLogger;
  publicId: string;
  patch: PublishedPagePatch;
  /** The request the user came from, so the trust gate can share its subscription read. */
  request?: OutboundRequest;
  credential?: PublicationCredential;
}

export async function updatePublishedPage(input: UpdatePublishedPageInput): Promise<PublishedPageRecord> {
  const { user, logger, publicId, request, credential } = input;
  const artifact = await PublishedArtifact.findOne({ publicId, deletedAt: null });
  if (!artifact) fail(NotFoundError, 'not_found', 'Artifact not found');
  if (!(await canManage(artifact, user))) fail(ForbiddenError, 'forbidden', 'Not authorized to update this artifact');
  // The listing and embed flags need no check of their own: they only take effect on a public or Team page.
  const changesGate = input.patch.accessGate !== undefined && !!(input.patch.accessGate || artifact.accessGate);
  if ((input.patch.visibility ?? 'private') !== 'private' || changesGate) assertNotOwnerOnly(artifact);
  if (isOfficialPost(artifact) && ((input.patch.visibility ?? 'public') !== 'public' || input.patch.accessGate)) {
    throw officialMustBePublic();
  }
  // An Explore card carries the owner's name and avatar, so only the signed-in owner can list a page;
  // a manager, an admin or the owner's API key can only unlist it.
  const wasListed = !!artifact.listedInExplore;
  const turnsOnExplore = !!input.patch.listedInExplore && !artifact.listedInExplore;
  const showsToEveryone = input.patch.exploreAudience === 'everyone' && artifact.exploreAudience !== 'everyone';
  const widensExplore = turnsOnExplore || showsToEveryone;
  if (widensExplore && isOfficialPost(artifact)) {
    fail(ForbiddenError, 'forbidden', 'An official post cannot be listed under its author in Explore');
  }
  if (widensExplore && (artifact.ownerId !== String(user.id) || credential)) {
    fail(ForbiddenError, 'forbidden', 'Only the signed-in page owner can show it in Explore');
  }
  // Unlisting stays open while Explore is switched off, so an owner can still take a page out.
  if (turnsOnExplore && !(await isExploreOpenTo(user))) {
    fail(ForbiddenError, 'feature_disabled', 'Explore is turned off on this server');
  }
  if (showsToEveryone && !(await isExplorePublicOpen())) {
    fail(ForbiddenError, 'feature_disabled', 'Explore is not open to signed-out visitors on this server');
  }
  if (showsToEveryone && !(input.patch.listedInExplore ?? artifact.listedInExplore)) {
    fail(ConflictError, 'page_changed', 'This page is not shown in Explore');
  }
  if (input.patch.listedForTeam && !artifact.listedForTeam) {
    if (artifact.ownerId !== String(user.id) || credential) {
      fail(ForbiddenError, 'forbidden', 'Only the signed-in page owner can show it to the team in Explore');
    }
    if (!(await isExploreOpenTo(user))) {
      fail(ForbiddenError, 'feature_disabled', 'Explore is turned off on this server');
    }
  }
  // Hashed first, so a patch frozen for confirmation never stores the passphrase itself.
  const gatePatch = input.patch.accessGate;
  const patch: PublishedPagePatch =
    gatePatch?.kind === 'passphrase' && 'passphrase' in gatePatch
      ? {
          ...input.patch,
          accessGate: { kind: 'passphrase', passphraseHash: await bcrypt.hash(gatePatch.passphrase, 10) },
        }
      : input.patch;

  // All three are rendered into the cached share page (header, title, link preview, markdown export).
  const shareImageUrl =
    patch.shareImageUrl === undefined
      ? undefined
      : patch.shareImageUrl === null
        ? null
        : parseShareImageUrl(patch.shareImageUrl);
  const displayChanged =
    (patch.title !== undefined && patch.title !== artifact.title) ||
    (patch.description !== undefined && patch.description !== (artifact.description ?? '')) ||
    (shareImageUrl !== undefined && (shareImageUrl ?? undefined) !== (artifact.shareImageUrl ?? undefined));
  if (patch.title !== undefined) artifact.title = patch.title;
  if (patch.description !== undefined) artifact.description = patch.description;
  if (shareImageUrl !== undefined) artifact.shareImageUrl = shareImageUrl ?? undefined;
  // Normalized at the write site so one label cannot end up stored two ways across write paths.
  if (patch.tags !== undefined) artifact.tags = normalizePublishTags(patch.tags);
  // "Open public" = cacheable, anonymous, ungated: adding a gate to a public artifact leaves
  // `visibility` alone but must still purge the CDN, so the gate is part of the comparison.
  const wasPublic = artifact.visibility === 'public';
  const wasOpenPublic = wasPublic && !artifact.accessGate;
  const before = {
    visibility: artifact.visibility as PublishVisibility,
    commentPolicy: artifact.commentPolicy ?? 'none',
    accessGate:
      artifact.accessGate?.kind === 'domain'
        ? [...(artifact.accessGate.allowedDomains ?? [])]
        : (artifact.accessGate?.kind ?? null),
    discoverable: !!artifact.discoverable,
    embedOrigins: [...(artifact.embedOrigins ?? [])],
    shareLinked: liveShareTokens(artifact).length > 0,
  };
  // The org the page is shared with now; frozen with the destination below, so an approval names both.
  const organizationBefore = before.visibility === 'organization' ? (artifact.organizationId ?? null) : null;
  const gateKindBefore = artifact.accessGate?.kind ?? null;
  const domainsBefore = artifact.accessGate?.kind === 'domain' ? [...(artifact.accessGate.allowedDomains ?? [])] : [];
  const embedOriginsBefore = [...(artifact.embedOrigins ?? [])];
  if (patch.visibility !== undefined) {
    // Same scope-tier policy as publish, so PATCH can't set a tier-invalid visibility.
    const viz = resolveVisibility(artifact.tier, patch.visibility);
    if (!viz.ok) fail(BadRequestError, 'invalid_override', viz.error, viz.code);
    const audience = await organizationAudience({
      tier: artifact.tier,
      visibility: patch.visibility,
      ownerId: artifact.ownerId,
      current: artifact.visibility === 'organization' ? artifact.organizationId : null,
    });
    if (!audience.ok) fail(BadRequestError, 'invalid_override', audience.error, audience.code);
    artifact.visibility = patch.visibility;
    artifact.organizationId = audience.organizationId;
    if (artifact.visibility === 'public') {
      await assertPublicationPublicLink({
        tier: artifact.tier,
        scopeId: artifact.scopeId,
        source: artifact.source ?? undefined,
        ownerId: artifact.ownerId,
        credential,
      });
    }
  }
  if (patch.accessGate !== undefined) {
    if (patch.accessGate === null) {
      artifact.accessGate = null;
    } else if (patch.accessGate.kind === 'passphrase') {
      artifact.accessGate = {
        kind: 'passphrase',
        passphraseHash:
          'passphraseHash' in patch.accessGate
            ? patch.accessGate.passphraseHash
            : await bcrypt.hash(patch.accessGate.passphrase, 10),
      };
    } else {
      // Each entry must be a real registrable domain (rejects a bare suffix like co.uk), but is
      // STORED AS ENTERED: reducing `acme.onmicrosoft.com` to `onmicrosoft.com` would admit every
      // other tenant. Matching is exact-or-subdomain against the stored entry.
      const entries = patch.accessGate.allowedDomains.map(d => d.trim().toLowerCase());
      if (entries.some(d => registrableDomain(d, { allowPrivateDomains: true }) === null)) {
        fail(
          BadRequestError,
          'invalid_domain',
          'Each allowed domain must be a registrable domain (e.g. acme.com or a specific subdomain), not a public suffix like co.uk',
          'INVALID_DOMAIN'
        );
      }
      artifact.accessGate = { kind: 'domain', allowedDomains: [...new Set(entries)] };
    }
  }
  // A gate is only meaningful where something enforces it: `visibility: 'public'`, or a live share
  // link (checkShareGrant applies the same gate at any visibility). A private artifact with no live
  // link would never apply it, so fail loud. Scoped to requests that touch the gate or visibility so
  // a stored inconsistency does not hold a title rename hostage. liveShareTokens reads the array and
  // folds in a pre-backfill scalar-only link.
  const touchesGateSurface = patch.accessGate !== undefined || patch.visibility !== undefined;
  if (
    touchesGateSurface &&
    artifact.accessGate &&
    artifact.visibility !== 'public' &&
    liveShareTokens(artifact).length === 0
  ) {
    fail(
      BadRequestError,
      'gate_requires_enforcing_surface',
      'An access gate requires visibility "public" or an active share link - clear the gate, set visibility to public, or create a share link first',
      'GATE_REQUIRES_ENFORCING_SURFACE'
    );
  }
  // The serve route renders the comment widget only for a policy other than 'none' (absent === 'none').
  const commentPolicyChanged =
    patch.commentPolicy !== undefined && patch.commentPolicy !== (artifact.commentPolicy ?? 'none');
  if (patch.commentPolicy !== undefined) artifact.commentPolicy = patch.commentPolicy;
  const discoverableBefore = !!artifact.discoverable;
  if (patch.discoverable !== undefined) artifact.discoverable = patch.discoverable;
  if (patch.listedInExplore !== undefined) artifact.listedInExplore = patch.listedInExplore;

  // Embed origins are validated against the FINAL open-public state, so a gate plus an embed grant
  // in one PATCH is rejected as a pair rather than by apply order.
  const isOpenPublicNow = artifact.visibility === 'public' && !artifact.accessGate;

  // Both listings are inert outside open-public, and widening again later would silently re-arm
  // a choice nobody made in that context, so leaving open-public clears them.
  if (!isOpenPublicNow && artifact.discoverable) artifact.discoverable = false;
  if (!isOpenPublicNow || patch.listedInExplore === false) {
    Object.assign(artifact, UNLISTED_FROM_EXPLORE);
    // Written even when already unlisted, so it also undoes a listing saved since this page was loaded.
    artifact.markModified('listedInExplore');
    artifact.markModified('exploreAudience');
  } else if (patch.exploreAudience) {
    if (artifact.listedInExplore) artifact.exploreAudience = patch.exploreAudience;
  } else if (turnsOnExplore) {
    // A client that does not say who it is for, such as a tab opened before the choice existed.
    artifact.exploreAudience = 'members';
  }

  const teamListing = await teamListingAfterChange({
    before: { tier: artifact.tier, visibility: before.visibility },
    after: artifact,
    ownerId: artifact.ownerId,
    actor: user,
  });
  const teamShareable = isTeamShareable(artifact);
  if (patch.listedForTeam && !isTeamPage(artifact) && !teamShareable) {
    fail(
      BadRequestError,
      'invalid_override',
      artifact.tier === 'user'
        ? 'Make the page public, with or without a passphrase, to show it to your team in Explore'
        : 'Share the page with your team to show it to them in Explore'
    );
  }
  const listsForTeam = patch.listedForTeam ?? teamListing.listedForTeam;
  const turnsOnTeamListing = !!listsForTeam && !artifact.listedForTeam;
  if (listsForTeam !== undefined) {
    if (turnsOnTeamListing && teamShareable) {
      // From the signed-in account, never the request.
      const teamId = user.organizationId ? String(user.organizationId) : null;
      if (!teamId || !(await organizationMemberIds(teamId)).includes(String(user.id))) {
        fail(ForbiddenError, 'forbidden', 'Switch to the team you want to show this page to first');
      }
      artifact.teamOrganizationId = teamId;
    }
    artifact.listedForTeam = listsForTeam;
    // As above: also undoes a listing saved since this page was loaded.
    if (!listsForTeam) {
      artifact.markModified('listedForTeam');
      artifact.teamOrganizationId = undefined;
    }
  }

  // Compared against the pre-PATCH value so an implicit de-arm counts: the flag changes the cached
  // X-Robots-Tag header and the robots <meta>.
  const discoverableChanged = !!artifact.discoverable !== discoverableBefore;
  let embedOriginsChanged = false;
  if (patch.embedOrigins !== undefined) {
    const check = validateEmbedOrigins(patch.embedOrigins, { isOpenPublic: isOpenPublicNow });
    if (!check.ok)
      fail(BadRequestError, check.code.toLowerCase() as ManagePublishedPageErrorCode, check.error, check.code);
    const before = [...(artifact.embedOrigins ?? [])].sort();
    const after = [...check.value].sort();
    embedOriginsChanged = before.join('\n') !== after.join('\n');
    // Absent when empty so the field stays off the document.
    artifact.embedOrigins = check.value.length > 0 ? check.value : undefined;
  }
  // Checked on the resulting state so a restricted owner can narrow a page but not widen it. A gate
  // change counts wherever the gate is still served: public, or via a live share link. Any
  // gate-kind change counts as loosening, even domain to passphrase, to stay conservative.
  const gateKindAfter = artifact.accessGate?.kind ?? null;
  const gateLoosened =
    patch.accessGate !== undefined &&
    gateKindBefore !== null &&
    (artifact.visibility === 'public' || liveShareTokens(artifact).length > 0) &&
    (gateKindAfter !== gateKindBefore ||
      (gateKindAfter === 'domain' &&
        (artifact.accessGate?.allowedDomains ?? []).some(domain => !domainsBefore.includes(domain))));
  const widensExposure =
    (artifact.visibility === 'public' && !wasPublic) ||
    gateLoosened ||
    (!!artifact.discoverable && !discoverableBefore) ||
    (widensExplore && isOpenPublicNow) ||
    (artifact.embedOrigins ?? []).some(origin => !embedOriginsBefore.includes(origin));
  // Moving an organization-visible page to another organization changes who sees it under the same label.
  const organizationChanged =
    artifact.visibility === 'organization' && (artifact.organizationId ?? null) !== organizationBefore;
  // Wider than the outbound trust gate above: any step up the visibility ladder, a new organization, and
  // opening comments.
  const widensAudience =
    widensExposure ||
    organizationChanged ||
    VISIBILITY_ORDER.indexOf(artifact.visibility as PublishVisibility) > VISIBILITY_ORDER.indexOf(before.visibility) ||
    opensComments(before.commentPolicy, artifact.commentPolicy);
  await enforceExposureCeiling({
    credential,
    userId: String(user.id),
    operation: 'updateSettings',
    publicId,
    // Every widening above either moves visibility or only takes effect where the page is publicly reachable.
    to: widensAudience ? () => pageAudience(artifact) : undefined,
    summary: { title: artifact.title, from: before.visibility },
    organizations: { from: organizationBefore, to: artifact.organizationId ?? null },
    frozen: {
      params: { patch },
      before: { ...before, ...(organizationBefore ? { organizationId: organizationBefore } : {}) },
      ...(artifact.organizationId ? { organizationId: artifact.organizationId } : {}),
    },
  });
  if (widensExposure) {
    // Loaded on demand: the trust gate's import chain (subscriptions, api keys) is only needed on a widening edit.
    const { assertOutboundActionAllowed: assertAllowed } = await import('@server/auth/assertOutboundActionAllowed');
    await assertAllowed(user, request);
  }
  // One widening PATCH is one publish action, however many of the flags above it flips.
  const action = widensExposure ? await consumePublishAction(user) : undefined;
  // A page converted since it was loaded is an official post now, which other rules apply to.
  const samePublisher = { publishedAs: artifact.publishedAs ?? null };
  artifact.$where = samePublisher;
  if (widensExplore && isOpenPublicNow) {
    // Save only onto the state checked above: the page may have been narrowed, gated or handed to
    // another owner since it was loaded.
    artifact.$where = {
      ...samePublisher,
      ownerId: artifact.ownerId,
      visibility: before.visibility,
      ...(turnsOnExplore ? {} : { listedInExplore: true }),
      ...(gateKindBefore ? { 'accessGate.kind': gateKindBefore } : { accessGate: null }),
    };
  }
  if (turnsOnTeamListing) {
    // The same for a team listing, which only the page's owner may start. The gate too: the owner was told
    // whether members would skip one.
    artifact.$where = {
      ...artifact.$where,
      ownerId: artifact.ownerId,
      visibility: before.visibility,
      ...(gateKindBefore ? { 'accessGate.kind': gateKindBefore } : { accessGate: null }),
    };
  }
  try {
    await artifact.save();
  } catch (err) {
    await action?.refund();
    if (err instanceof Error && err.name === 'DocumentNotFoundError') {
      fail(ConflictError, 'page_changed', 'This page changed while it was being updated. Please try again.');
    }
    throw err;
  }

  await recordOfficialPostChange('updated', artifact, String(user.id));
  if (wasListed !== !!artifact.listedInExplore) {
    const chosenBy = artifact.ownerId === String(user.id) ? 'owner' : 'manager';
    await recordExploreListingChange({
      publicId,
      change: wasListed ? 'removed' : 'added',
      reason: isOpenPublicNow ? chosenBy : 'not_public',
      userId: String(user.id),
    });
  }

  // Any change to the CACHED public response must purge the CDN or the stale copy serves until its
  // TTL: (a) leaving open-public, (b) the embed allowlist (frame-ancestors CSP) while open-public,
  // (c) discoverability (robots header and meta), (d) title, description or card image, (e) comment policy (the
  // widget is cached markup). Awaited: a Lambda can freeze before a dangling promise sends.
  if (
    (wasOpenPublic && !isOpenPublicNow) ||
    (isOpenPublicNow && (embedOriginsChanged || discoverableChanged || displayChanged || commentPolicyChanged))
  ) {
    await invalidatePublishCdn(toCacheTarget(artifact), logger);
  }
  // A copy published before one-record-per-owner+source may still be serving; a downgrade must
  // reach it too (restrictDuplicatePublications only narrows).
  if (patch.visibility !== undefined) {
    await restrictDuplicatePublications(artifact, logger);
  }
  const json: PublishedPageRecord & { accessGate?: { passphraseHash?: string | null } | null } = {
    ...artifact.toJSON(),
  };
  // Defense in depth: the hash is select:false, but this doc was loaded in the write path.
  if (json.accessGate && 'passphraseHash' in json.accessGate) delete json.accessGate.passphraseHash;
  // The stored thumbnail record never leaves the server.
  delete json.thumbnail;
  return json;
}

// ---------- standing agent permission ----------

export interface SetAgentUpdatePermissionInput {
  user: PublishUser;
  publicId: string;
  /** True grants at the page's current visibility (replacing an earlier grant); false revokes. */
  on: boolean;
}

/**
 * Grants or revokes the page's standing permission for agent updates (see `agentUpdatePermission` in
 * @bike4mind/common). Session only: the route that calls this is `jwtOnly`, and no PATCH accepts the field.
 */
export async function setAgentUpdatePermission(
  input: SetAgentUpdatePermissionInput
): Promise<{ visibility: PublishVisibility; grantedAt: Date } | null> {
  const { user, publicId, on } = input;
  const artifact = await PublishedArtifact.findOne({ publicId, deletedAt: null }).select(
    'publicId tier scopeId ownerId publishedAs visibility shareTokens'
  );
  if (!artifact) fail(NotFoundError, 'not_found', 'Artifact not found');
  if (!(await canManage(artifact, user))) fail(ForbiddenError, 'forbidden', 'Not authorized to update this artifact');
  // The grant waives confirmations only the owner can answer (executeMcpConfirmation), so only the owner
  // grants it. Revoking only narrows, so any manager may.
  if (on && String(artifact.ownerId) !== String(user.id)) {
    fail(ForbiddenError, 'forbidden', 'Only the page owner can allow agent updates');
  }
  const visibility = artifact.visibility as PublishVisibility;
  const grant = on ? { visibility, grantedBy: String(user.id), grantedAt: new Date() } : null;
  // A grant is pinned to what the owner saw: this visibility and, below public, whether a share link was
  // live. createShareLink clears a below-public grant when it opens a page's first live link (see shareLinks.ts).
  const pin = on
    ? {
        visibility,
        ...(pageAudience(artifact) !== 'public' && { shareTokens: { $not: { $elemMatch: liveShareTokenMatch() } } }),
      }
    : {};
  const updated = await PublishedArtifact.updateOne(
    { _id: artifact._id, deletedAt: null, ...pin },
    { $set: { agentUpdatePermission: grant } },
    { runValidators: true }
  );
  if (updated.matchedCount === 0) fail(NotFoundError, 'not_found', 'Artifact not found');
  return grant && { visibility: grant.visibility, grantedAt: grant.grantedAt };
}

// ---------- delete ----------

export interface DeletePublishedPageInput {
  user: PublishUser;
  logger: ManageLogger;
  publicId: string;
  credential?: PublicationCredential;
}

export async function deletePublishedPage(input: DeletePublishedPageInput): Promise<void> {
  const { user, logger, publicId, credential } = input;
  const artifact = await PublishedArtifact.findOne({ publicId, deletedAt: null });
  if (!artifact) fail(NotFoundError, 'not_found', 'Artifact not found');
  if (!(await mayUnpublishPublication(artifact, user))) {
    fail(ForbiddenError, 'forbidden', 'Not authorized to delete this artifact');
  }
  await enforceExposureCeiling({
    credential,
    userId: String(user.id),
    operation: 'unpublish',
    publicId,
    summary: { title: artifact.title, from: artifact.visibility as PublishVisibility },
    frozen: { params: {} },
  });
  const wasPublic = artifact.visibility === 'public';
  // A page converted since it was loaded is a post now: deleting it unguarded would skip the post's audit entry.
  artifact.$where = { publishedAs: artifact.publishedAs ?? null };
  await artifact.softDelete(String(user.id)).catch((err: unknown) => {
    if (err instanceof Error && err.name === 'DocumentNotFoundError') {
      fail(ConflictError, 'page_changed', 'This page changed while it was being updated. Please try again.');
    }
    throw err;
  });
  await recordOfficialPostChange('unpublished', artifact, String(user.id));
  if (artifact.listedInExplore) {
    await recordExploreListingChange({
      publicId,
      change: 'removed',
      reason: artifact.ownerId === String(user.id) ? 'owner' : 'manager',
      userId: String(user.id),
    });
  }
  // Best-effort and never blocks the delete: a deleted public page must stop serving from cache.
  if (wasPublic) void invalidatePublishCdn(toCacheTarget(artifact), logger);
  // softDelete dropped the owner-only thumbnail record; drop its objects too. Never throws.
  await deletePublishThumbnails([publicId], logger);
}

const UNPUBLISH_CONCURRENCY = 5;

export interface UnpublishArtifactPagesInput {
  user: PublishUser;
  logger: ManageLogger;
  /** The library artifact's `id` (uuid), as stored in a page's `source.artifactId`. */
  artifactId: string;
  credential?: PublicationCredential;
}

/**
 * Take down every live personal page the caller owns that was published from one library artifact. An official
 * post is the organization's and is unpublished on its own. Each page goes through deletePublishedPage, so the per-page permission, exposure ceiling, CDN purge and
 * thumbnail cleanup all still apply. Returns how many pages this call took down.
 */
export async function unpublishArtifactPages(input: UnpublishArtifactPagesInput): Promise<number> {
  const { user, logger, artifactId, credential } = input;
  const pages = await PublishedArtifact.find({
    ...(await ownerLivePublicationsFilter(String(user.id))),
    'source.artifactId': artifactId,
  })
    .select('publicId')
    .lean<Array<{ publicId: string }>>();
  // A ceilinged key confirms every unpublish, so it goes one page at a time to freeze one confirmation per call.
  const batchSize = credential?.exposureCeiling ? 1 : UNPUBLISH_CONCURRENCY;
  let unpublished = 0;
  for (let start = 0; start < pages.length; start += batchSize) {
    const batch = pages.slice(start, start + batchSize);
    const results = await Promise.allSettled(
      batch.map(({ publicId }) => deletePublishedPage({ user, logger, publicId, credential }))
    );
    // A page a concurrent request already took down is done, not a failure.
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected' && !isPageGone(result.reason)
    );
    unpublished += results.filter(result => result.status === 'fulfilled').length;
    if (failure) {
      logger.warn(`unpublishArtifactPages stopped: ${unpublished} of ${pages.length} pages taken down`);
      throw failure.reason;
    }
  }
  return unpublished;
}

const isPageGone = (error: unknown): boolean =>
  isManagePublishedPageError(error) && error.additionalInfo?.errorCode === 'not_found';
