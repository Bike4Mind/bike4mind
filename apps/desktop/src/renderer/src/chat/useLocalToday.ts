import { useEffect, useState } from 'react';

const MIDNIGHT_MARGIN_MS = 1000;

/** Milliseconds from `now` to the next local midnight. */
export function msUntilNextLocalMidnight(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime();
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/**
 * A `now` that moves on only when the local day does: at the next local midnight while the window
 * is open, and on window focus after a sleep that slept through one. Between those it keeps its
 * identity, so the date groups built from it are not rebuilt on every render.
 */
export function useLocalToday(): Date {
  const [today, setToday] = useState(() => new Date());

  useEffect(() => {
    let timer = 0;
    const refresh = () => {
      const now = new Date();
      if (localDayKey(now) !== localDayKey(today)) {
        setToday(now);
        return;
      }
      // A timer can fire a moment early; re-arm rather than miss the day change.
      window.clearTimeout(timer);
      timer = window.setTimeout(refresh, msUntilNextLocalMidnight(now) + MIDNIGHT_MARGIN_MS);
    };
    timer = window.setTimeout(refresh, msUntilNextLocalMidnight(today) + MIDNIGHT_MARGIN_MS);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [today]);

  return today;
}
