import { canAccessTavern } from '@bike4mind/common';
import { ForbiddenError } from '../utils/errors';
import { getRequestEntitlements, getUserEntitlements, type EntitlementRequest, type EntitlementUser } from './index';

const TAVERN_ENTITLEMENT_KEY = 'tavern:pro';

/**
 * Whether the user may use the Tavern: admins, developers, or holders of `tavern:pro` from any source (the
 * `tavern` tag, a plan, their organization). `canAccessTavern` answers the first two and the tag without a read.
 */
export async function userCanAccessTavern(user: EntitlementUser): Promise<boolean> {
  return canAccessTavern(user) || (await getUserEntitlements(user)).includes(TAVERN_ENTITLEMENT_KEY);
}

/** Throws a 403 unless the caller may use the Tavern. Async: an un-awaited call guards nothing. */
export async function assertTavernProductAccess(req: EntitlementRequest): Promise<void> {
  if (canAccessTavern(req.user)) return;
  if (req.user && (await getRequestEntitlements(req)).includes(TAVERN_ENTITLEMENT_KEY)) return;
  throw new ForbiddenError('Unauthorized. Tavern access required.');
}
