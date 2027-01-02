import {
  NOT_ORGANIZATION_MEMBER_CODE,
  resolveWorkingOrganization,
  type PublishScopeTier,
  type PublishVisibility,
} from '@bike4mind/common';
import { isOrganizationMember } from './publicationControl';

export type OrganizationAudienceResult =
  | { ok: true; organizationId: string | null }
  | { ok: false; error: string; code: 'invalid_override' | typeof NOT_ORGANIZATION_MEMBER_CODE };

/**
 * The organization to record on a page (PublishedArtifact.organizationId) at every write that sets its
 * visibility. Null unless an `organization`-visible user or project page: an organization-tier page is
 * shared with its own scopeId. A page already shared with an org keeps it while the owner is still a
 * member. Otherwise it is the `requested` org, then the one the owner is working in, and it fails rather
 * than guess when neither settles it. The owner must be a current member in every case.
 * checkVisibility and buildListVisibilityFilter read the recorded org.
 */
export async function organizationAudience(page: {
  tier: PublishScopeTier;
  visibility: PublishVisibility;
  ownerId: string;
  /** The org the page is shared with now, if it is already organization-visible. */
  current?: string | null;
  /** The org the person publishing picked. */
  requested?: string | null;
}): Promise<OrganizationAudienceResult> {
  if (page.visibility !== 'organization' || page.tier === 'organization') return { ok: true, organizationId: null };
  if (page.current && (await isOrganizationMember(page.current, page.ownerId))) {
    return { ok: true, organizationId: page.current };
  }
  const { User, organizationRepository } = await import('@bike4mind/database');
  const [owner, memberOrgIds] = await Promise.all([
    User.findById(page.ownerId).select('organizationId').lean<{ organizationId?: unknown } | null>(),
    organizationRepository.findMembershipOrgIds(page.ownerId),
  ]);
  const working = resolveWorkingOrganization({
    owningOrgId: page.requested,
    selectedOrgId: owner?.organizationId ? String(owner.organizationId) : null,
    memberOrgIds: owner ? memberOrgIds : [],
  });
  switch (working.status) {
    case 'resolved':
      return { ok: true, organizationId: working.organizationId };
    case 'not_member':
      return {
        ok: false,
        code: NOT_ORGANIZATION_MEMBER_CODE,
        error: 'The page owner does not belong to that organization',
      };
    case 'ask':
      return {
        ok: false,
        code: 'invalid_override',
        error: 'The page owner belongs to several organizations. Publish the page to one of them instead.',
      };
    case 'none':
      return {
        ok: false,
        code: 'invalid_override',
        error: 'Visibility "organization" needs the page owner to be a member of an organization',
      };
  }
}
