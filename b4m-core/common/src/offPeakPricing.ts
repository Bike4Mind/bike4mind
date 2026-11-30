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
 * multiplied by `multiplier`.
 */
export type OffPeakPricing = {
  /** Off-peak share of the peak rate, between 0 and 1 exclusive. */
  multiplier: number;
  peakWindows: readonly PricingWindow[];
};

const HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/;

const minuteOfDay = (hhmm: string): number | null => {
  const match = HH_MM.exec(hhmm);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};

const isWeekday = (day: number) => Number.isInteger(day) && day >= 0 && day <= 6;

// A malformed window counts as covering every instant, so a bad schedule bills peak instead of free hours.
const inPeakWindow = (window: PricingWindow, at: Date): boolean => {
  const start = minuteOfDay(window.start);
  const end = minuteOfDay(window.end);
  if (start === null || end === null || (window.days && !window.days.every(isWeekday))) return true;
  const day = at.getUTCDay();
  const minute = at.getUTCHours() * 60 + at.getUTCMinutes();
  const startsOn = (weekday: number) => !window.days || window.days.includes(weekday);
  if (start < end) return startsOn(day) && minute >= start && minute < end;
  return (startsOn(day) && minute >= start) || (startsOn((day + 6) % 7) && minute < end);
};

/**
 * The factor every rate of a scheduled model takes at `at`: its multiplier off-peak, else 1. No
 * schedule, an out-of-range multiplier or an empty window list also give 1.
 */
export function offPeakMultiplierAt(schedule: OffPeakPricing | undefined, at: Date): number {
  if (!schedule) return 1;
  const { multiplier, peakWindows } = schedule;
  if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier >= 1 || peakWindows.length === 0) return 1;
  return peakWindows.some(window => inPeakWindow(window, at)) ? 1 : multiplier;
}
