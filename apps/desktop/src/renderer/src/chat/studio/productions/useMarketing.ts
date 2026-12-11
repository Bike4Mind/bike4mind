import { useCallback, useEffect, useState } from 'react';
import type { MarketingApi, MarketingState } from '@shared/marketing';
import { ipcErrorDetail } from '../../ipcErrorDetail';

type MarketingMethod = Exclude<keyof MarketingApi, 'onState'>;

export type MarketingActResult<T> = { ok: true; value: T } | { ok: false; message: string };

/** The calls that answer with the whole state, which then replaces what the hook holds. */
const STATE_METHODS: ReadonlySet<MarketingMethod> = new Set([
  'state',
  'setExperimentEnabled',
  'setProductEnabled',
  'approveCommands',
]);

const isMarketingState = (value: unknown): value is MarketingState =>
  typeof value === 'object' && value !== null && 'products' in value && 'experimentEnabled' in value;

/**
 * The marketing state main pushes, plus `act` to call one of its methods. A call never throws: a
 * refusal or a rejected invoke comes back as `{ ok: false, message }` with the IPC prefix stripped,
 * and so does a MarketingResult main answers with `ok: false`.
 */
export function useMarketing(api: MarketingApi) {
  const [state, setState] = useState<MarketingState | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    // A push is newer than any reply to the initial read that is still in flight.
    let pushed = false;
    setError(null);
    void api
      .state()
      .then(next => live && !pushed && setState(next))
      .catch((failure: unknown) => live && setError(`Could not load Products. ${ipcErrorDetail(failure)}`));
    const off = api.onState(next => {
      if (!live) return;
      pushed = true;
      setState(next);
    });
    return () => {
      live = false;
      off();
    };
  }, [api]);

  const act = useCallback(
    async <K extends MarketingMethod>(
      method: K,
      ...args: Parameters<MarketingApi[K]>
    ): Promise<MarketingActResult<Awaited<ReturnType<MarketingApi[K]>>>> => {
      try {
        const call = api[method] as (...request: Parameters<MarketingApi[K]>) => ReturnType<MarketingApi[K]>;
        const value = await call(...args);
        if (STATE_METHODS.has(method) && isMarketingState(value)) setState(value);
        if (typeof value === 'object' && value !== null && 'ok' in value && value.ok === false) {
          const message = 'message' in value && typeof value.message === 'string' ? value.message : 'It did not work.';
          return { ok: false, message };
        }
        return { ok: true, value };
      } catch (failure) {
        return { ok: false, message: ipcErrorDetail(failure) };
      }
    },
    [api]
  );

  return { state, error, act };
}

export type MarketingAct = ReturnType<typeof useMarketing>['act'];
