import { useCallback, useEffect, useState } from 'react';
import { ipcErrorDetail } from './ipcErrorDetail';

export const PRODUCT_MARKETING_LABEL = 'Product marketing (experimental)';

export const PRODUCT_MARKETING_DESCRIPTION =
  'Off by default. When on, Desktop makes draft posts for projects you opted in, while it is open. Nothing is posted anywhere. Using it on two machines duplicates drafts.';

/**
 * Whether the product marketing experiment is on. Main owns the value and pushes the whole marketing
 * state on every change, so the switch follows what main says rather than the click.
 */
export function useMarketingExperiment(): [enabled: boolean, toggle: () => void, error: string | null] {
  const [enabled, setEnabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    // A push is newer than the initial reply, which may still be in flight (as in useMarketing).
    let pushed = false;
    void window.b4m.marketing
      .state()
      .then(state => live && !pushed && setEnabled(state.experimentEnabled))
      .catch((failure: unknown) => live && setError(`Could not load this setting. ${ipcErrorDetail(failure)}`));
    const off = window.b4m.marketing.onState(state => {
      pushed = true;
      if (live) setEnabled(state.experimentEnabled);
    });
    return () => {
      live = false;
      off();
    };
  }, []);
  const toggle = useCallback(() => {
    setError(null);
    void window.b4m.marketing
      .setExperimentEnabled({ enabled: !enabled })
      .then(state => setEnabled(state.experimentEnabled))
      .catch((failure: unknown) => setError(`Could not change this setting. ${ipcErrorDetail(failure)}`));
  }, [enabled]);
  return [enabled, toggle, error];
}
