import { useCallback } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { adminTabLinkSearch } from '@client/app/components/admin/adminTabSlugs';
import { useOptiNavigation } from './useOptiNavigation';
import { useFileBrowser } from '@client/app/components/Files/Browser';
import { premiumRoutes } from '@client/app/premium-generated/premiumRoutes.generated';
import type { NavigationIntent } from '@bike4mind/common';

// Builds without the premium workspace overlay (open core) have no /opti route; an
// Opti action intent must no-op there instead of navigating to a dead route.
const optiRouteExists = premiumRoutes.some(route => route.path.startsWith('/opti'));

/**
 * Hook that dispatches navigation based on a NavigationIntent's navigationType.
 * - route  -> Tanstack Router navigate
 * - tab    -> navigate to /admin; URL sync selects the tab after navigation is allowed
 * - action -> Opti family selection via Zustand pub/sub
 */
export function useNavigationExecutor() {
  const navigate = useNavigate();
  const requestFamily = useOptiNavigation(state => state.requestFamily);
  const hostHandlesFamilyInPlace = useOptiNavigation(state => state.hostHandlesFamilyInPlace);
  const setFileBrowserOpen = useFileBrowser(state => state.setOpen);

  const execute = useCallback(
    (intent: NavigationIntent) => {
      switch (intent.navigationType) {
        case 'route': {
          // Static targets may carry a query (`/profile?tab=api-keys`); the router needs it as `search`.
          const queryAt = intent.target.indexOf('?');
          if (queryAt === -1) {
            navigate({ to: intent.target });
          } else {
            const search = Object.fromEntries(new URLSearchParams(intent.target.slice(queryAt + 1)));
            navigate({ to: intent.target.slice(0, queryAt), search });
          }
          break;
        }

        case 'tab': {
          // Navigate first so the settings leave-page guard can preserve unsaved drafts.
          const tabIndex = parseInt(intent.target, 10);
          // Carry the slug so an already-mounted admin page doesn't lose ?tab= to a bare /admin
          navigate({ to: '/admin', search: adminTabLinkSearch(tabIndex) });
          break;
        }

        case 'action': {
          // File browser: open the global modal
          if (intent.target === 'file_browser') {
            setFileBrowserOpen(true);
            break;
          }
          // Opti family action: dispatch via Zustand store, then navigate to /opti
          // Support composite targets: "scheduling.solvers" -> family + subTab
          if (!optiRouteExists) break;
          // userInitiated marks this as a click rather than the replayed side effect, so
          // the surface honours it instead of dropping it the way it drops a replay.
          const dotIdx = intent.target.indexOf('.');
          if (dotIdx !== -1) {
            requestFamily(intent.target.slice(0, dotIdx), intent.target.slice(dotIdx + 1), { userInitiated: true });
          } else {
            requestFamily(intent.target, undefined, { userInitiated: true });
          }
          // A host showing the console in its own pane is already on screen and owns
          // its own way back, so the request above is the whole navigation.
          if (hostHandlesFamilyInPlace) break;
          // Name the target view in the search params rather than leaving the route to
          // its default, which would render the wrong view for a frame before the
          // consumer switches. The updater form is required: router-core passes a plain
          // search object straight through, replacing every other param on the way in.
          // @ts-expect-error - /opti is a premium route, not in static route tree
          navigate({ to: '/opti', search: prev => ({ ...prev, mode: 'optimize' }) });
          break;
        }
      }
    },
    [navigate, requestFamily, setFileBrowserOpen, hostHandlesFamilyInPlace]
  );

  return execute;
}
