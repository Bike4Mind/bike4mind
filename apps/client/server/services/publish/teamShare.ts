import type { PublishScopeTier, PublishVisibility } from '@bike4mind/common';
import type { PublishUser } from './checkScopePermission';
import { organizationMemberIds } from './publicationControl';

/** What the team rule reads. Every key is required, so a projection that leaves one out fails to compile. */
export interface TeamSharedPage {
  ownerId: string;
  tier: PublishScopeTier;
  visibility: PublishVisibility;
  listedForTeam: boolean;
  teamOrganizationId: string | null;
}

/** The Mongo projection for the two fields the other gate projections do not already carry. */
export const TEAM_SHARE_FIELDS = 'listedForTeam teamOrganizationId';

/** Explicit values for a lean read, where a page that was never shown to a team has neither field. */
export const teamShareFields = (page: { listedForTeam?: boolean | null; teamOrganizationId?: string | null }) => ({
  listedForTeam: page.listedForTeam === true,
  teamOrganizationId: page.teamOrganizationId ?? null,
});

/**
 * May this viewer open a personal page past its access gate because its owner shows it to their team?
 * Membership is read now, for viewer and owner alike: a stored organization id can outlive a membership.
 * The viewer must be working in that organization, the rule Team pages open by.
 */
export async function teamShareAdmits(page: TeamSharedPage, viewer: PublishUser | undefined): Promise<boolean> {
  const teamId = page.teamOrganizationId;
  if (!viewer?.id || !teamId || !page.listedForTeam) return false;
  if (page.tier !== 'user' || page.visibility !== 'public') return false;
  if (String(viewer.organizationId ?? '') !== teamId) return false;
  const members = await organizationMemberIds(teamId);
  return members.includes(String(viewer.id)) && members.includes(String(page.ownerId));
}
