import { useCallback } from 'react';
import { toast } from 'sonner';
import { useBillingView } from '@client/app/components/subscription/BillingDeepLinkModals';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import { VOICE_FREE_PAUSED_MESSAGE } from './voiceStartError';

/**
 * Shows a voice call error as a toast. The free-tier pause (voice_free_paused) also gets an Upgrade
 * action that opens the billing plans view, as Studio/v2/StudioUpgradePrompt.tsx does, but only
 * where billing is on. Used by both call surfaces: ConversationalVoice/ConversationalVoiceButton.tsx
 * and ./composerCall.ts.
 */
export function useShowVoiceErrorToast(): (message: string) => void {
  const { openView } = useBillingView();
  const isBillingEnabled = !!useGetSettingsValue('enforceCredits');
  return useCallback(
    (message: string) => {
      if (message === VOICE_FREE_PAUSED_MESSAGE && isBillingEnabled) {
        toast.error(message, { action: { label: 'Upgrade', onClick: () => openView('plans') } });
        return;
      }
      toast.error(message);
    },
    [isBillingEnabled, openView]
  );
}
