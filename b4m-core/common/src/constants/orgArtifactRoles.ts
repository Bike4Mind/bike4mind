import { isOrgMember } from './organization';
import { organizationMemberRole, type OrgRoleSubject } from './orgRoles';

/** Roles on an artifact an organization owns, lowest first. */
export const ORG_ARTIFACT_ROLES = ['view', 'edit', 'manage'] as const;
export type OrgArtifactRole = (typeof ORG_ARTIFACT_ROLES)[number];

/** What everyone in the organization gets; null is "No access". Managing is always granted by name. */
export const ORG_ARTIFACT_EVERYONE_ROLES = ['view', 'edit'] as const satisfies readonly OrgArtifactRole[];
export type OrgArtifactEveryoneRole = (typeof ORG_ARTIFACT_EVERYONE_ROLES)[number];

export type OrgArtifactRoleInput = {
  /** `isAccountActive`: not suspended, banned, disputed or pending deletion. */
  user: { id: string; isAccountActive: boolean };
  /** The owning organization as stored now, never the one the caller has selected. */
  organization:
    | (Omit<OrgRoleSubject, 'users'> & {
        id: string;
        users?: ReadonlyArray<{ userId: string; permissions?: readonly string[] | null }> | null;
        personal?: boolean | null;
        deletedAt?: Date | string | null;
      })
    | null;
  artifact: { organizationId: string; everyoneRole?: OrgArtifactEveryoneRole | null; deletedAt?: Date | string | null };
  /** The caller's own role row on this artifact. */
  memberRole?: OrgArtifactRole | null;
};

const highestRole = (roles: ReadonlyArray<OrgArtifactRole | null | undefined>): OrgArtifactRole | null =>
  roles.reduce<OrgArtifactRole | null>((best, role) => {
    if (!role) return best;
    if (!best) return role;
    return ORG_ARTIFACT_ROLES.indexOf(role) > ORG_ARTIFACT_ROLES.indexOf(best) ? role : best;
  }, null);

/**
 * The one decision on what a person may do with an organization's artifact; null means no access, and
 * callers answer that as "not found". There is deliberately no platform-admin arm: `isOrgMember` is asked
 * by id alone, and `hasOrgPermission` must not be combined with this.
 *
 * A deleted artifact resolves only for managers, who can restore it.
 */
export function resolveOrgArtifactRole({
  user,
  organization,
  artifact,
  memberRole,
}: OrgArtifactRoleInput): OrgArtifactRole | null {
  if (!user.isAccountActive) return null;
  if (!organization || organization.deletedAt || organization.personal) return null;
  if (organization.id !== artifact.organizationId) return null;

  if (!isOrgMember({ id: user.id }, organization)) return null;

  const teamRole = organizationMemberRole(organization, user.id);
  const role =
    teamRole === 'owner' || teamRole === 'manager' ? 'manage' : highestRole([memberRole, artifact.everyoneRole]);
  if (artifact.deletedAt && role !== 'manage') return null;
  return role;
}

/** Whether `role` includes everything `required` allows. */
export const orgArtifactRoleAtLeast = (role: OrgArtifactRole | null, required: OrgArtifactRole): boolean =>
  role !== null && ORG_ARTIFACT_ROLES.indexOf(role) >= ORG_ARTIFACT_ROLES.indexOf(required);
