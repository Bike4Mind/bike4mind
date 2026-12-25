import { useEffect, useState } from 'react';

/** How long the page stays loaded, paused and out of sight, after the user leaves for another place. */
export const TOWN_KEEP_MS = 5 * 60_000;

/** Whether the Town is mounted: while it is the place on screen, and for TOWN_KEEP_MS after. */
export function useTownMounted(active: boolean): boolean {
  const [kept, setKept] = useState(false);
  useEffect(() => {
    if (active) {
      setKept(true);
      return;
    }
    if (!kept) return;
    const timer = setTimeout(() => setKept(false), TOWN_KEEP_MS);
    return () => clearTimeout(timer);
  }, [active, kept]);
  return active || kept;
}
