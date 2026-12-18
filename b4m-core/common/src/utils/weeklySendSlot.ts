import { z } from 'zod';

// The admin Email Marketing weekly send slot (setting `emailCampaignWeeklySlot`). It only prefills a
// campaign's send time; nothing is ever sent from it on its own.

export const WEEKLY_SLOT_WEEKDAYS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;
export type WeeklySlotWeekday = (typeof WEEKLY_SLOT_WEEKDAYS)[number];

/** A prefilled send time is at least this far ahead, so it is still in the future when the admin confirms. */
export const WEEKLY_SLOT_MIN_LEAD_MINUTES = 10;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export const WeeklySendSlotSchema = z.object({
  weekday: z.enum(WEEKLY_SLOT_WEEKDAYS),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected a 24-hour time such as 09:00'),
  timeZone: z.string().min(1).refine(isValidTimeZone, 'Unknown time zone'),
});
export type WeeklySendSlot = z.infer<typeof WeeklySendSlotSchema>;

type CivilDate = { year: number; month: number; day: number };
type ZonedParts = CivilDate & { hour: number; minute: number };

function assertTimeZone(timeZone: string): void {
  if (!isValidTimeZone(timeZone)) {
    throw new RangeError(`Unknown time zone: ${timeZone}`);
  }
}

const partsFormatters = new Map<string, Intl.DateTimeFormat>();

function zonedParts(instant: number, timeZone: string): ZonedParts {
  let formatter = partsFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    partsFormatters.set(timeZone, formatter);
  }
  const values: Record<string, number> = {};
  for (const part of formatter.formatToParts(new Date(instant))) {
    if (part.type !== 'literal') values[part.type] = Number(part.value);
  }
  return { year: values.year, month: values.month, day: values.day, hour: values.hour, minute: values.minute };
}

/** Minutes the zone is ahead of UTC at `instant` (America/Chicago in winter: -360). */
function offsetMinutes(instant: number, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return Math.round((wallAsUtc - Math.floor(instant / MINUTE_MS) * MINUTE_MS) / MINUTE_MS);
}

/**
 * The instant a wall-clock time happens in `timeZone`. Same choice as Temporal's 'compatible'
 * disambiguation: an ambiguous time (fall-back overlap) takes the earlier instant, and a time inside a
 * spring-forward gap moves forward by the gap's length (02:30 -> 03:30).
 */
function wallClockToInstant(date: CivilDate, hour: number, minute: number, timeZone: string): number {
  const wallAsUtc = Date.UTC(date.year, date.month - 1, date.day, hour, minute);
  // DST changes are months apart, so the offsets a day either side are the only two in play.
  const offsetBefore = offsetMinutes(wallAsUtc - DAY_MS, timeZone);
  const offsetAfter = offsetMinutes(wallAsUtc + DAY_MS, timeZone);
  const matches = [offsetBefore, offsetAfter]
    .map(offset => wallAsUtc - offset * MINUTE_MS)
    .filter(candidate => {
      const p = zonedParts(candidate, timeZone);
      return p.day === date.day && p.hour === hour && p.minute === minute;
    });
  if (matches.length > 0) return Math.min(...matches);
  return wallAsUtc - offsetBefore * MINUTE_MS;
}

function addDays(date: CivilDate, days: number): CivilDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day) + days * DAY_MS);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

/** 0 = Monday ... 6 = Sunday. */
function weekdayIndex(date: CivilDate): number {
  return (new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay() + 6) % 7;
}

function slotClock(slot: WeeklySendSlot): { hour: number; minute: number; weekday: number } {
  const [hour, minute] = slot.time.split(':').map(Number);
  return { hour, minute, weekday: WEEKLY_SLOT_WEEKDAYS.indexOf(slot.weekday) };
}

/**
 * The first slot time at least `minLeadMinutes` after `after`: later today when the slot is still
 * ahead, otherwise the same weekday next week. Throws on an unknown time zone.
 */
export function nextSlotOccurrence(
  slot: WeeklySendSlot,
  after: Date,
  minLeadMinutes = WEEKLY_SLOT_MIN_LEAD_MINUTES
): Date {
  assertTimeZone(slot.timeZone);
  const { hour, minute, weekday } = slotClock(slot);
  const threshold = after.getTime() + minLeadMinutes * MINUTE_MS;
  const start = zonedParts(threshold, slot.timeZone);
  const firstDay = addDays(start, (weekday - weekdayIndex(start) + 7) % 7);
  for (let week = 0; week < 3; week++) {
    const candidate = wallClockToInstant(addDays(firstDay, week * 7), hour, minute, slot.timeZone);
    if (candidate >= threshold) return new Date(candidate);
  }
  throw new Error('No weekly slot occurrence found');
}

/** The slot's time in the Monday-to-Sunday week (in the slot's zone) that holds `instant`. */
export function slotOccurrenceInWeekOf(slot: WeeklySendSlot, instant: Date): Date {
  assertTimeZone(slot.timeZone);
  const { hour, minute, weekday } = slotClock(slot);
  const day = zonedParts(instant.getTime(), slot.timeZone);
  const slotDay = addDays(day, weekday - weekdayIndex(day));
  return new Date(wallClockToInstant(slotDay, hour, minute, slot.timeZone));
}

/**
 * Where a scheduled campaign goes when the slot changes: the new slot in the campaign's own week, or
 * the next occurrence when that is in the past or too close to now.
 */
export function rescheduleToSlot(slot: WeeklySendSlot, currentSendAt: Date, now: Date): Date {
  const sameWeek = slotOccurrenceInWeekOf(slot, currentSendAt);
  if (sameWeek.getTime() >= now.getTime() + WEEKLY_SLOT_MIN_LEAD_MINUTES * MINUTE_MS) return sameWeek;
  return nextSlotOccurrence(slot, now);
}

/** Whether `instant` falls on the slot's weekday and time in the slot's zone. */
export function isOnSlot(slot: WeeklySendSlot, instant: Date): boolean {
  assertTimeZone(slot.timeZone);
  const { hour, minute, weekday } = slotClock(slot);
  const p = zonedParts(instant.getTime(), slot.timeZone);
  return weekdayIndex(p) === weekday && p.hour === hour && p.minute === minute;
}
