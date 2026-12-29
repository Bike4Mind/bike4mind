import {
  organizationMemberRole,
  orgMemberHasPermission,
  type IOrganizationDocument,
  type OrgArtifactAccessResponse,
  type OrgArtifactPerson,
  type OrgArtifactRole,
} from '@bike4mind/common';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';

export const UNKNOWN_PERSON = 'Someone';

/** Names only: every member may see who updated a copy, but not their contact details. */
export async function loadPeople(ids: readonly string[]): Promise<Map<string, OrgArtifactPerson>> {
  const users = ids.length > 0 ? await userRepository.findByIds([...new Set(ids)]) : [];
  return new Map(users.map(user => [String(user.id), { id: String(user.id), name: user.name || UNKNOWN_PERSON }]));
}

/** Every current member with their own role, for the access settings of something the organization owns. */
export async function listMembersWithAccess(
  organization: IOrganizationDocument,
  roles: readonly { userId: string; role: OrgArtifactRole }[]
): Promise<OrgArtifactAccessResponse['members']> {
  const roleByUser = new Map(roles.map(row => [row.userId, row.role]));
  const memberIds = [...new Set([organization.userId, ...organization.users.map(member => member.userId)])];
  const people = await loadPeople(memberIds);
  return memberIds.flatMap(memberId => {
    if (!organizationMemberRole(organization, memberId)) return [];
    return [
      {
        id: memberId,
        name: people.get(memberId)?.name ?? UNKNOWN_PERSON,
        role: roleByUser.get(memberId) ?? null,
        alwaysManages: orgMemberHasPermission(organization, memberId, 'manageContent'),
      },
    ];
  });
}
