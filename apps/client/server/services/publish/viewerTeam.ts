import type { IUserDocument } from '@bike4mind/common';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';

export type TeamViewer = Pick<IUserDocument, 'id' | 'groups'> & { organizationId?: unknown };

/**
 * The organization whose Team pages Explore shows this viewer, or null. It is the current organization
 * stored on their account, which is what checkVisibility opens a Team page by, and only while they are a
 * member of it: the stored id can outlive a membership. Platform admins get no exception. Pass the
 * request's signed-in user, never an id a client sent.
 */
export async function viewerTeamId(viewer: TeamViewer): Promise<string | null> {
  if (!viewer.organizationId) return null;
  const organizationId = String(viewer.organizationId);
  const organization = await organizationRepository.shareable.findAccessibleById(
    // The lookup reads only these two; the repository interface types a full document.
    { id: String(viewer.id), groups: viewer.groups ?? [] } as unknown as IUserDocument,
    organizationId
  );
  return organization ? organizationId : null;
}
