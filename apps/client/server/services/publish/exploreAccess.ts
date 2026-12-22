import { isFeatureEnabled, requireFeature } from '@bike4mind/server-utils/middlewares/featureFlag';

/**
 * Whether Explore is open to this user. The EnableExplore admin setting opens it to everyone;
 * while it is off, platform admins still get it so they can list pages before launch.
 * Mirrors useExploreEnabled's `available` on the client.
 */
export async function isExploreOpenTo(user: { isAdmin?: boolean } | null | undefined): Promise<boolean> {
  if (user?.isAdmin) return true;
  return isFeatureEnabled('EnableExplore');
}

/** Route gate: 403 FEATURE_DISABLED unless Explore is open to the signed-in caller. */
export const requireExploreAccess = () =>
  requireFeature(req => isExploreOpenTo((req as { user?: { isAdmin?: boolean } }).user), 'feature flag EnableExplore');
