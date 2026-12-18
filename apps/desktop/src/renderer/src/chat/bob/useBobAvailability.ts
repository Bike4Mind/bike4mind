import { useEffect, useRef, useState } from 'react';
import type { BobApi, BobAvailability } from '@shared/bob';

/**
 * Whether this server serves Bob to the signed-in account; null until main answers. Asked again
 * when the account changes. Main caches the probe, so this costs one request per account.
 */
export function useBobAvailability(
  api: Pick<BobApi, 'availability'> | undefined,
  accountKey: string
): BobAvailability | null {
  const latest = useRef(api);
  latest.current = api;
  const [state, setState] = useState<{ key: string; value: BobAvailability } | null>(null);
  useEffect(() => {
    const bob = latest.current;
    if (!bob) {
      setState({ key: accountKey, value: 'unavailable' });
      return;
    }
    let live = true;
    bob.availability().then(
      value =>
        live &&
        setState({
          key: accountKey,
          value: value === 'available' || value === 'signed-out' ? value : 'unavailable',
        }),
      () => live && setState({ key: accountKey, value: 'unavailable' })
    );
    return () => {
      live = false;
    };
  }, [accountKey]);
  return state?.key === accountKey ? state.value : null;
}
