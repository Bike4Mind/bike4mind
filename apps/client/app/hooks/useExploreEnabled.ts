import { useAdminSettingsCache } from '@client/app/hooks/useAdminSettingsCache';
import { useUser } from '@client/app/contexts/UserContext';

/**
 * The EnableExplore platform switch. `enabled` is the setting itself and decides the side nav and
 * command palette entries. `available` also lets platform admins use the /explore page, the
 * "Show in Explore" switch and the library chip while the setting is off, so they can list pages
 * before launch. `publicOpen` means signed-out visitors can browse it too (EnableExplorePublic). All
 * read false until settings load, so nothing flashes in; `ready` lets the /explore page wait instead of
 * showing not-found. The server applies the same rule (exploreAccess.ts).
 */
export function useExploreEnabled(): { ready: boolean; enabled: boolean; available: boolean; publicOpen: boolean } {
  const { isLoading, authedSettingsLoaded, error, isFeatureEnabled } = useAdminSettingsCache();
  const isAdmin = useUser(state => !!state.currentUser?.isAdmin);
  const ready = !isLoading && (authedSettingsLoaded || !!error);
  const enabled = ready && isFeatureEnabled('EnableExplore');
  return {
    ready,
    enabled,
    available: enabled || (ready && isAdmin),
    publicOpen: enabled && isFeatureEnabled('EnableExplorePublic'),
  };
}
