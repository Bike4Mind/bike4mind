import { useCallback } from 'react';
import { toast } from 'sonner';
import { VOICE_FREE_DAILY_LIMIT_ERROR_CODE, VOICE_FREE_PAUSED_ERROR_CODE } from '@bike4mind/common';
import { useBillingView } from '@client/app/components/subscription/BillingDeepLinkModals';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';

const UPGRADE_ERROR_CODES: readonly string[] = [VOICE_FREE_PAUSED_ERROR_CODE, VOICE_FREE_DAILY_LIMIT_ERROR_CODE];

/**
 * Shows a voice call error as a toast. The free-tier refusals (UPGRADE_ERROR_CODES) also get an
 * Upgrade action that opens the billing plans view, as Studio/v2/StudioUpgradePrompt.tsx does, but
 * only where billing is on. Used by both call surfaces: ConversationalVoice/ConversationalVoiceButton.tsx
 * and ./composerCall.ts.
 */
export function useShowVoiceErrorToast(): (message: string, errorCode?: string | null) => void {
  const { openView } = useBillingView();
  const isBillingEnabled = !!useGetSettingsValue('enforceCredits');
  return useCallback(
    (message: string, errorCode?: string | null) => {
      if (errorCode && UPGRADE_ERROR_CODES.includes(errorCode) && isBillingEnabled) {
        toast.error(message, { action: { label: 'Upgrade', onClick: () => openView('plans') } });
        return;
      }
      toast.error(message);
    },
    [isBillingEnabled, openView]
  );
}
