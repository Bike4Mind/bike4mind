import { useCallback } from 'react';
import { useNavigate } from '@tanstack/react-router';
import type { RetrievabilityLabeledDataLake } from '@bike4mind/common';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import { isBuiltInLake } from '@client/app/components/datalake/lakeVisibility';

/**
 * Configure for a lake in the workspace panel. A host's `onConfigureLake` wins. Otherwise a built-in
 * lake opens the manager (it has no lake page) and any other lake opens its page, on the settings
 * sheet when the caller manages it and `openSettings` is not false.
 */
export function useConfigureLake(
  onConfigureLake?: (lake: RetrievabilityLabeledDataLake) => void,
  { openSettings = true }: { openSettings?: boolean } = {}
) {
  const navigate = useNavigate();
  const openManager = useDataLakeWizardStore(s => s.openManager);
  const closeManager = useDataLakeWizardStore(s => s.closeManager);
  return useCallback(
    (lake: RetrievabilityLabeledDataLake) => {
      if (onConfigureLake) return onConfigureLake(lake);
      if (isBuiltInLake(lake)) return openManager('mine', lake.id);
      closeManager();
      void navigate({
        to: '/lakes/$lakeId',
        params: { lakeId: lake.id },
        search: openSettings && lake.canManage ? { settings: 'settings' } : undefined,
      });
    },
    [onConfigureLake, openSettings, navigate, openManager, closeManager]
  );
}
