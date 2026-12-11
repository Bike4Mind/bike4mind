import { isInternalActor, parseInternalStaffDomains } from '@bike4mind/common';
import { userRepository } from '@bike4mind/database';

/**
 * The ids among `userIds` that belong to internal accounts (staff, Internal-flagged, test and
 * service accounts). An id with no matching user is not internal: it is unknown, so a pattern that
 * contains it stays flagged.
 */
export async function findInternalActorIds(userIds: readonly string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const staffDomains = parseInternalStaffDomains(process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS);
  const rows = await userRepository.findInternalActorFields([...userIds]);
  return new Set(rows.filter(row => isInternalActor(row, staffDomains)).map(row => row.id));
}

/** True when every account is internal. An empty list is not: there is nothing to skip. */
export function consistsOnlyOfInternalActors(userIds: readonly string[], internalIds: ReadonlySet<string>): boolean {
  return userIds.length > 0 && userIds.every(id => internalIds.has(id));
}
