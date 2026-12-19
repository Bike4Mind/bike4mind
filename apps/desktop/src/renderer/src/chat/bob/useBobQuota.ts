import { useEffect, useRef, useState } from 'react';
import type { BobApi, BobQuota } from '@shared/bob';

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });

export function quotaLine(quota: BobQuota): string {
  if (quota.left > 0) return `${quota.left} of ${quota.limit} reads left today.`;
  const next = quota.nextSlotAt ? new Date(quota.nextSlotAt) : null;
  return next && !Number.isNaN(next.getTime())
    ? `No reads left today. The next one frees up at ${timeFormat.format(next)}.`
    : 'No reads left today.';
}

type ScopedQuota = {
  payerId: string | undefined;
  customReaders: boolean;
  quota: BobQuota | null;
  quotaError: string | null;
};

/** The selected account's runs left, priced for the selected readers. */
export function useBobQuota(api: Pick<BobApi, 'quota'>, payerId: string | undefined, customReaders = false) {
  const [state, setState] = useState<ScopedQuota | null>(null);
  const latest = useRef(api);
  latest.current = api;

  useEffect(() => {
    let live = true;
    const pending = customReaders ? latest.current.quota({ customReaders: true }) : latest.current.quota();
    pending.then(
      result => {
        if (!live) return;
        setState({
          payerId,
          customReaders,
          quota: result.ok ? result.quota : null,
          quotaError: result.ok ? null : result.error,
        });
      },
      (error: unknown) => live && setState({ payerId, customReaders, quota: null, quotaError: messageOf(error) })
    );
    return () => {
      live = false;
    };
  }, [payerId, customReaders]);

  const current = state?.payerId === payerId && state?.customReaders === customReaders ? state : null;
  return { quota: current?.quota, quotaError: current?.quotaError };
}
