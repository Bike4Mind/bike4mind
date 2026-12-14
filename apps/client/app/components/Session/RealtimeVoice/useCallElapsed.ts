import { useEffect, useState } from 'react';
import { formatElapsed, type CallBarKind } from './callBarState';

/** How long the call has been connected. Ticks only while live, so a dropped call holds the time it lasted. */
export function useCallElapsed(kind: CallBarKind | null, connectedAt: number | null): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (kind !== 'live') return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [kind]);
  return connectedAt === null ? '' : formatElapsed(now - connectedAt);
}
