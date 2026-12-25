import { useEffect, useRef, useState } from 'react';
import type { BobAvailability } from '@shared/bob';
import type { TownAvailability } from '@shared/town';

type OptionalPlaceAvailability = BobAvailability | TownAvailability;

/** Ask again when the account changes or reachability returns after a transient failure. */
export function useOptionalPlaceAvailability(
  api: { availability(): Promise<OptionalPlaceAvailability> } | undefined,
  accountKey: string
): OptionalPlaceAvailability | null {
  const latestApi = useRef(api);
  latestApi.current = api;
  const [state, setState] = useState<{ key: string; value: OptionalPlaceAvailability } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const availability = state?.key === accountKey ? state.value : null;
  useEffect(() => {
    const currentApi = latestApi.current;
    if (!currentApi) {
      setState({ key: accountKey, value: 'unavailable' });
      return;
    }
    let live = true;
    const probe = async () => {
      let value: OptionalPlaceAvailability;
      try {
        const result = await currentApi.availability();
        value = result === 'available' || result === 'signed-out' || result === 'unreachable' ? result : 'unavailable';
      } catch {
        value = 'unavailable';
      }
      if (live) setState({ key: accountKey, value });
    };
    void probe();
    return () => {
      live = false;
    };
  }, [accountKey, attempt]);

  useEffect(() => {
    if (availability !== 'unreachable') return;
    const retry = () => setAttempt(current => current + 1);
    window.addEventListener('focus', retry);
    window.addEventListener('online', retry);
    return () => {
      window.removeEventListener('focus', retry);
      window.removeEventListener('online', retry);
    };
  }, [availability]);

  return availability;
}
