import { attachSpaceReach, spaceReachOf } from '@bike4mind/common';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { liveSpaceIdsForUser } from '../dataLakes/lakeSpaceMembership';

/**
 * Attaches the caller's live Space reach to `user` (pass `req.user` itself, not a copy) and returns
 * it. Reader routes call this to let Space shares count; nothing else should. Memoized on the user
 * object, so a request pays the lookup once. Org ids come from the account's own memberships, never
 * an org API key's widened reach, so a key reaches a Space share only through its account.
 */
export async function withSpaceReach<T extends { id: string }>(user: T): Promise<T> {
  if (spaceReachOf(user)) return user;
  const spaceIds = await liveSpaceIdsForUser(user.id);
  const organizationIds = spaceIds.length ? await organizationRepository.findMembershipOrgIds(user.id) : [];
  return attachSpaceReach(user, { spaceIds, organizationIds });
}
