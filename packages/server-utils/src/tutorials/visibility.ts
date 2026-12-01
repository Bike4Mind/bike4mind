import { hasDeveloperUserTag, type CoreTutorialVisibility, type SettingKey } from '@bike4mind/common';
import { isFeatureEnabled } from '../middlewares/featureFlag';
import { userHasEntitlement, type EntitlementUser } from '../entitlements/index';

/**
 * Whether the user may see a core tutorial. Admins and developers see everything, as the client gate does;
 * the developer bypass lives here because `userHasEntitlement` bypasses for admins only.
 */
export async function coreTutorialVisibleTo(
  user: EntitlementUser,
  visibility: CoreTutorialVisibility
): Promise<boolean> {
  if ('public' in visibility) return true;
  if (user.isAdmin || hasDeveloperUserTag(user.tags)) return true;
  return userHasEntitlement(user, visibility.entitlement);
}

export async function filterCoreTutorialsVisibleTo<T extends { visibility: CoreTutorialVisibility }>(
  user: EntitlementUser,
  tutorials: readonly T[]
): Promise<T[]> {
  const visible = await Promise.all(tutorials.map(t => coreTutorialVisibleTo(user, t.visibility)));
  return tutorials.filter((_, i) => visible[i]);
}

/** Whether every product surface a tutorial requires is switched on. Admins get no bypass: the surface is off for them too. */
export async function coreTutorialAvailable(requires: readonly SettingKey[] | undefined): Promise<boolean> {
  if (!requires?.length) return true;
  return (await Promise.all(requires.map(key => isFeatureEnabled(key)))).every(Boolean);
}
