import { useAdminSettingsCache } from '@client/app/hooks/useAdminSettingsCache';

/**
 * The EnableExplore platform switch. `enabled` reads false until settings load, so entry points
 * stay hidden rather than flash in; `ready` lets the /explore page wait instead of showing not-found.
 * The server enforces the same switch on the Explore API and on listing a page.
 */
export function useExploreEnabled(): { ready: boolean; enabled: boolean } {
  const { isLoading, authedSettingsLoaded, error, isFeatureEnabled } = useAdminSettingsCache();
  const ready = !isLoading && (authedSettingsLoaded || !!error);
  return { ready, enabled: ready && isFeatureEnabled('EnableExplore') };
}
