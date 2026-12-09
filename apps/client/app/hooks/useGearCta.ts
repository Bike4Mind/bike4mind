import { useNavigate, useRouterState } from '@tanstack/react-router';
import { api } from '@client/app/contexts/ApiContext';
import { useFileBrowser } from '@client/app/components/Files/Browser';
import { openInNewTab } from '@client/app/utils/externalLinks';
import { useAdminSettingsCache } from '@client/app/hooks/useAdminSettingsCache';
import { useUserSettings } from '@client/app/contexts/UserSettingsContext';
import { useAdvancedAISettings } from '@client/app/components/Session/AISettings/useAdvancedAISettingsStore';
import useDataLakeMode from '@client/app/hooks/useDataLakeMode';
import type { GearStatus } from '@client/app/hooks/useGearsStatus';
import type { GearOpenFeature } from '@client/lib/gears/presentation';

/** Runs a gear's ctaAction - see lib/gears/presentation.ts for the grammar. */
export function useGearCta(onStamped?: () => void) {
  const navigate = useNavigate();
  const { setOpen: setFileBrowserOpen } = useFileBrowser();
  const { isFeatureEnabled } = useAdminSettingsCache();
  const { settings: userSettings } = useUserSettings();
  const pathname = useRouterState({ select: s => s.location.pathname });

  return (gear: Pick<GearStatus, 'ctaAction'>) => {
    const [action, stampDirective] = gear.ctaAction.split('#');
    const stampKey = stampDirective?.startsWith('stamp:') ? stampDirective.slice('stamp:'.length) : null;
    const claimStamp = () => {
      if (!stampKey) return;
      void api
        .post('/api/gears/stamp', { key: stampKey })
        .then(() => onStamped?.())
        .catch(() => undefined);
    };

    if (action === 'files') {
      setFileBrowserOpen(true);
      claimStamp();
      return;
    }
    if (action.startsWith('external:')) {
      openInNewTab(action.slice('external:'.length));
      claimStamp();
      return;
    }
    if (action.startsWith('open:')) {
      // Store-only, so it works from any route and a new chat; the surfaces mount on /new.
      const openers: Record<GearOpenFeature, () => boolean> = {
        datalakes: () => {
          if (isFeatureEnabled('EnableDataLakes')) useDataLakeMode.getState().setEnabled(true);
          return true;
        },
        research: () => {
          if (userSettings.experimentalFeatures?.enableResearchMode === true) {
            useAdvancedAISettings.getState().openModal('research-mode');
          }
          return true;
        },
        // Session pages already mount the settings modal (SessionToolbar), so switch models in place.
        models: () => {
          useAdvancedAISettings.getState().openModal('ai-settings');
          return !pathname.startsWith('/notebooks/');
        },
      };
      const feature = action.slice('open:'.length);
      const goToNew = Object.hasOwn(openers, feature) ? openers[feature as GearOpenFeature]() : true;
      claimStamp();
      if (goToNew) void navigate({ to: '/new' });
      return;
    }
    if (action.startsWith('navigate:')) {
      const target = action.slice('navigate:'.length);
      const [pathname, query] = target.split('?');
      const search = query ? Object.fromEntries(new URLSearchParams(query).entries()) : undefined;
      claimStamp();
      // Admin-authored paths aren't in TanStack's static route union.
      void navigate({ to: pathname, search } as never);
    }
  };
}
