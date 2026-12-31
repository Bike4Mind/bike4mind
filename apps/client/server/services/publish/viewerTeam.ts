import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';

/**
 * The organizations whose Team pages Explore shows this viewer: every one they currently belong to, which is
 * what checkVisibility opens a Team page by. Platform admins get no exception. Pass the request's signed-in
 * user, never an id a client sent.
 */
export async function viewerTeamIds(viewer: { id: string }): Promise<string[]> {
  return organizationRepository.findMembershipOrgIds(String(viewer.id));
}
