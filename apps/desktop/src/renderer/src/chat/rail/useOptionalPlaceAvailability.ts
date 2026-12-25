import { useEffect, useRef, useState } from 'react';

/** Must match BobAvailability and TownAvailability in @shared. */
export type OptionalPlaceAvailability = 'available' | 'unavailable' | 'signed-out';

/**
 * Whether this server serves an optional place (Bob, Town) to the signed-in account; null until
 * main answers. Asked again when the account changes. Main caches the probe, so this costs one
 * request per account.
 */
export function useOptionalPlaceAvailability(
  api: { availability(): Promise<OptionalPlaceAvailability> } | undefined,
  accountKey: string
): OptionalPlaceAvailability | null {
  const latest = useRef(api);
  latest.current = api;
  const [state, setState] = useState<{ key: string; value: OptionalPlaceAvailability } | null>(null);
  useEffect(() => {
    const current = latest.current;
    if (!current) {
      setState({ key: accountKey, value: 'unavailable' });
      return;
    }
    let live = true;
    current.availability().then(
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
