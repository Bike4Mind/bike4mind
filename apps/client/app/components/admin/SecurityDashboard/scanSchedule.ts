/** A weekly slot in UTC; `weekday` follows Date#getUTCDay, so 0 is Sunday. */
export type WeeklyUtcSchedule = { weekday: number; hour: number; minute: number };

/** The Prowler audit runs on this slot, Mondays at 03:43 UTC, from outside this app. */
export const PROWLER_SCHEDULE: WeeklyUtcSchedule = { weekday: 1, hour: 3, minute: 43 };

/** The website scan runs on this slot, Sundays at 02:00 UTC; keep it equal to the cron in .github/workflows/website-owasp-zap.yml. */
export const ZAP_SCHEDULE: WeeklyUtcSchedule = { weekday: 0, hour: 2, minute: 0 };

const DAY_MS = 24 * 60 * 60 * 1000;

/** The first occurrence of the slot after `now`; at the slot's own instant it is the following week's. */
export function nextWeeklyRun(schedule: WeeklyUtcSchedule, now: Date): Date {
  const todaySlot = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), schedule.hour, schedule.minute);
  const daysAhead = (schedule.weekday - now.getUTCDay() + 7) % 7;
  const next = todaySlot + daysAhead * DAY_MS;
  return new Date(next > now.getTime() ? next : next + 7 * DAY_MS);
}
