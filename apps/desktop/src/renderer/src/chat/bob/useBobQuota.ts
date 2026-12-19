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

/** The selected account's runs left, read again whenever the payer changes. */
export function useBobQuota(api: Pick<BobApi, 'quota'>, payerId: string | undefined) {
  const [quota, setQuota] = useState<BobQuota | null>(null);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const latest = useRef(api);
  latest.current = api;

  useEffect(() => {
    let live = true;
    latest.current.quota().then(
      result => {
        if (!live) return;
        setQuota(result.ok ? result.quota : null);
        setQuotaError(result.ok ? null : result.error);
      },
      (error: unknown) => live && setQuotaError(messageOf(error))
    );
    return () => {
      live = false;
    };
  }, [payerId]);

  return { quota, quotaError };
}
