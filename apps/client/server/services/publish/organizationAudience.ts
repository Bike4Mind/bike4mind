import type { PublishScopeTier, PublishVisibility } from '@bike4mind/common';
import { isOrganizationMember } from './publicationControl';

export type OrganizationAudienceResult =
  { ok: true; organizationId: string | null } | { ok: false; error: string; code: 'invalid_override' };

/**
 * The organization to record on a page (PublishedArtifact.organizationId) at every write that sets its
 * visibility. Null unless an `organization`-visible user or project page: an organization-tier page is
 * shared with its own scopeId. A page already shared with an org keeps it while the owner is still a
 * member, so a change of the owner's active org does not move it; otherwise it is the owner's active
 * org. Fails when the owner is in no organization, since the page would then be shared with nobody.
 * checkVisibility and buildListVisibilityFilter read the recorded org.
 */
export async function organizationAudience(page: {
  tier: PublishScopeTier;
  visibility: PublishVisibility;
  ownerId: string;
  /** The org the page is shared with now, if it is already organization-visible. */
  current?: string | null;
}): Promise<OrganizationAudienceResult> {
  if (page.visibility !== 'organization' || page.tier === 'organization') return { ok: true, organizationId: null };
  if (page.current && (await isOrganizationMember(page.current, page.ownerId))) {
    return { ok: true, organizationId: page.current };
  }
  const { User } = await import('@bike4mind/database');
  const owner = await User.findById(page.ownerId).select('organizationId').lean<{ organizationId?: unknown } | null>();
  const orgId = owner?.organizationId ? String(owner.organizationId) : '';
  if (orgId && (await isOrganizationMember(orgId, page.ownerId))) return { ok: true, organizationId: orgId };
  return {
    ok: false,
    code: 'invalid_override',
    error: 'Visibility "organization" needs the page owner to be a member of an organization',
  };
}
