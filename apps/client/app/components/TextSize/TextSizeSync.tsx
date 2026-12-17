import { useEffect, useState } from 'react';
import { useUserSettings } from '@client/app/contexts/UserSettingsContext';
import { applyTextSize } from '@client/app/utils/textSize';

/**
 * Applies the account's `textSize` preference to the whole UI. Until the user is hydrated the
 * pre-paint script's cached size stays in place (textSizeBootstrapScript in utils/textSize.ts),
 * so a signed-in user never sees a jump to 100% and back.
 */
export function TextSizeSync() {
  const { settings, isHydrated } = useUserSettings();
  const { textSize } = settings;

  // This effect runs before the provider's, so in the render that hydrates the user `settings` still
  // holds the defaults. Waiting one render lets the account's size land first.
  const [isReady, setIsReady] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (isHydrated) setIsReady(true);
  }, [isHydrated]);

  useEffect(() => {
    if (isReady) applyTextSize(textSize);
  }, [isReady, textSize]);

  return null;
}
