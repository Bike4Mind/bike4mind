/**
 * A UTC time-of-day window at minute precision, start inclusive and end exclusive. An end at or
 * before its start runs past midnight into the next UTC day.
 */
export type PricingWindow = {
  /** UTC weekdays the window starts on, 0 = Sunday as in Date.getUTCDay; absent means every day. */
  days?: readonly number[];
  /** 'HH:MM' UTC. */
  start: string;
  /** 'HH:MM' UTC. */
  end: string;
};

/**
 * A provider's time-of-day discount. ModelInfo.pricing holds the peak rates, so a path that ignores
 * the schedule over-bills rather than under-bills; outside every peak window each rate is
 * multiplied by `multiplier`. Providers do not say whether a request's start or finish decides its
 * period, so a request is billed at peak when either end falls in a peak window.
 */
export type OffPeakPricing = {
  /** Off-peak share of the peak rate, between 0 and 1 exclusive. */
  multiplier: number;
  peakWindows: readonly PricingWindow[];
};

const HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const EVERY_DAY: readonly number[] = [0, 1, 2, 3, 4, 5, 6];

const minuteOfDay = (hhmm: string): number | null => {
  const match = HH_MM.exec(hhmm);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};

const isWeekday = (day: number) => Number.isInteger(day) && day >= 0 && day <= 6;

/** A window as UTC minutes of the day and the weekdays it starts on, or null when it is malformed. */
export function parsePricingWindow(
  window: PricingWindow
): { start: number; end: number; days: readonly number[] } | null {
  if (!window || typeof window !== 'object') return null;
  const start = minuteOfDay(window.start);
  const end = minuteOfDay(window.end);
  if (start === null || end === null) return null;
  if (window.days === undefined) return { start, end, days: EVERY_DAY };
  if (!Array.isArray(window.days) || window.days.length === 0 || !window.days.every(isWeekday)) return null;
  return { start, end, days: window.days };
}

// A malformed window counts as covering every instant, so a bad schedule bills peak instead of free hours.
const inPeakWindow = (window: PricingWindow, at: Date): boolean => {
  const parsed = parsePricingWindow(window);
  if (!parsed) return true;
  const { start, end, days } = parsed;
  const day = at.getUTCDay();
  const minute = at.getUTCHours() * 60 + at.getUTCMinutes();
  if (start < end) return days.includes(day) && minute >= start && minute < end;
  return (days.includes(day) && minute >= start) || (days.includes((day + 6) % 7) && minute < end);
};

/**
 * The factor every rate of a scheduled model takes for a request spanning the instants `at`: its
 * multiplier when every instant is off-peak, else 1. No schedule, an out-of-range multiplier, an
 * empty window list, no instants or an invalid date also give 1.
 */
export function offPeakMultiplierAt(schedule: OffPeakPricing | undefined, at: Date | readonly Date[]): number {
  if (!schedule) return 1;
  const { multiplier, peakWindows } = schedule;
  if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier >= 1) return 1;
  if (!Array.isArray(peakWindows) || peakWindows.length === 0) return 1;
  const instants = at instanceof Date ? [at] : at;
  if (instants.length === 0 || instants.some(instant => !Number.isFinite(instant.getTime()))) return 1;
  return instants.some(instant => peakWindows.some(window => inPeakWindow(window, instant))) ? 1 : multiplier;
}
