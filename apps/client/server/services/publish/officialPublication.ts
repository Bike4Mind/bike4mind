import {
  SLUG_OWNED_BY_OTHER,
  type PublishedAs,
  type PublishScopeTier,
  type PublishVisibility,
} from '@bike4mind/common';
import { BadRequestError, ConflictError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { recordOrganizationAuditEventSafe } from '@bike4mind/server-utils/utils/organizationAudit';
import { isOfficialPost, mayPublishAsOrganization } from './publicationControl';

export const OFFICIAL_POST_ERROR_CODES = {
  requiresOrganization: 'official_requires_organization', // 400
  mustBePublic: 'official_must_be_public', // 400
  notPublisher: 'not_org_publisher', // 403
} as const;

export interface OfficialPublicationRequest {
  publishedAs?: PublishedAs | null;
  tier: PublishScopeTier;
  scopeId: string;
  visibility: PublishVisibility;
  gatedToGroupId?: string;
}

/**
 * The organization id as the database spells it. Lookups cast an id whatever its case, while a stored `scopeId`
 * is matched as a string (listing, slug, cache purge), so every entry point normalizes an official post's scope.
 */
export function officialScopeId(request: { publishedAs?: PublishedAs | null; scopeId: string }): string {
  return request.publishedAs === 'organization' ? request.scopeId.toLowerCase() : request.scopeId;
}

/** An official post is always organization tier and open-public. A no-op for a personal page. */
export function assertOfficialShape(request: OfficialPublicationRequest): void {
  if (request.publishedAs !== 'organization') return;
  if (request.tier !== 'organization') {
    throw new BadRequestError('An official post must be published into an organization', {
      errorCode: OFFICIAL_POST_ERROR_CODES.requiresOrganization,
    });
  }
  if (request.visibility !== 'public' || request.gatedToGroupId) throw officialMustBePublic();
}

export function officialMustBePublic(): BadRequestError {
  return new BadRequestError('An official post is always public. Unpublish it to take it down.', {
    errorCode: OFFICIAL_POST_ERROR_CODES.mustBePublic,
  });
}

/** The right to create an official post. Replaces the scope check, which follows the user's active org instead. */
export async function assertMayPublishAsOrganization(organizationId: string, userId: string): Promise<void> {
  if (await mayPublishAsOrganization(organizationId, userId)) return;
  throw new ForbiddenError('You can no longer publish as this organization. Ask the team owner.', {
    errorCode: OFFICIAL_POST_ERROR_CODES.notPublisher,
  });
}

/**
 * `publishedAs` is fixed when a page is created, so a republish can never move a page between a person and an org.
 * Uses the slug-owned code so a client that derived the slug retries with a unique one.
 */
export function assertSamePublisher(
  existing: { publishedAs?: PublishedAs | null },
  request: { publishedAs?: PublishedAs | null }
): void {
  const wasOfficial = isOfficialPost({ publishedAs: existing.publishedAs });
  if (wasOfficial === isOfficialPost({ publishedAs: request.publishedAs })) return;
  throw new ConflictError(
    wasOfficial
      ? 'This address holds an official post. Publish the new version as the organization.'
      : 'This address holds a personal page. Choose a different address for the official post.',
    { errorCode: SLUG_OWNED_BY_OTHER }
  );
}

/**
 * Record who changed an official post in the organization's own audit log. Call after the write has landed;
 * a failed audit write is logged and never undoes it. A no-op for a personal page.
 */
export async function recordOfficialPostChange(
  change: 'published' | 'updated' | 'unpublished' | 'converted',
  page: { publicId: string; scopeId: string; publishedAs?: PublishedAs | null },
  actorUserId: string
): Promise<void> {
  if (page.publishedAs !== 'organization') return;
  await recordOrganizationAuditEventSafe({
    organizationId: page.scopeId,
    actorUserId,
    action: `official_post.${change}`,
    targetId: page.publicId,
  });
}
