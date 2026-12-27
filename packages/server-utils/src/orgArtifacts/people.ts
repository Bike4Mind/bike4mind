import type { OrgArtifactPerson } from '@bike4mind/common';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';

export const UNKNOWN_PERSON = 'Someone';

/** Names only: every member may see who updated a copy, but not their contact details. */
export async function loadPeople(ids: readonly string[]): Promise<Map<string, OrgArtifactPerson>> {
  const users = ids.length > 0 ? await userRepository.findByIds([...new Set(ids)]) : [];
  return new Map(users.map(user => [String(user.id), { id: String(user.id), name: user.name || UNKNOWN_PERSON }]));
}
