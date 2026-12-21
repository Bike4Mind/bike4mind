import dayjs from './dayjsConfig';
import { isValidIanaTimeZone } from './ianaTimeZone';

/** Zone a campaign bonus is read in when it carries none (rows saved before zones existed). */
export const DEFAULT_CAMPAIGN_TIME_ZONE = 'America/Chicago';

const WALL_TIME_FORMAT = 'YYYY-MM-DDTHH:mm';
const WALL_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

type DateInput = Date | string | number;

/**
 * True for an IANA zone name in its usual casing. Intl accepts `utc`, `us/central` or `america/chicago`,
 * but a stored value should match a picker option, so a name with a lowercase-initial segment (no IANA
 * name has one) or one differing from Intl's resolved name only by case is rejected.
 */
export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== 'string' || !isValidIanaTimeZone(timeZone)) return false;
  if (timeZone.split('/').some(segment => !/^[A-Z]/.test(segment))) return false;
  const resolved = new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;
  return resolved.toLowerCase() !== timeZone.toLowerCase() || resolved === timeZone;
}

/**
 * `YYYY-MM-DDTHH:mm` read as a wall-clock time in `timeZone`, as an ISO instant. Empty input is
 * undefined. A time inside a spring-forward gap moves forward by the gap (02:30 -> 03:30); a time
 * repeated by a fall-back resolves to its later, standard-time occurrence. Resolved from the offsets a day
 * either side, since `dayjs.tz` picks between the two occurrences by the zone's offset on the current date.
 */
export function zonedWallTimeToIso(value: string, timeZone: string): string | undefined {
  if (!value || !WALL_TIME_PATTERN.test(value)) return undefined;
  const [year, month, day, hour, minute] = value.split(/[-T:]/).map(Number);
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  const offsetMs = (at: number) => dayjs(at).tz(timeZone).utcOffset() * MINUTE_MS;
  const candidates = [offsetMs(wallAsUtc - DAY_MS), offsetMs(wallAsUtc + DAY_MS)].map(offset => ({
    at: wallAsUtc - offset,
    offset,
  }));
  const exact = candidates.filter(c => offsetMs(c.at) === c.offset).map(c => c.at);
  // One exact match is the normal case; none is a spring-forward gap and two a fall-back repeat, both of
  // which take the later instant.
  const at = new Set(exact).size === 1 ? exact[0] : Math.max(...candidates.map(c => c.at));
  return new Date(at).toISOString();
}

/** The wall-clock time an instant shows in `timeZone`, as `YYYY-MM-DDTHH:mm` (a datetime-local value). */
export function isoToZonedWallTime(date: DateInput, timeZone: string): string {
  return dayjs(date).tz(timeZone).format(WALL_TIME_FORMAT);
}

function partsOf(date: DateInput, timeZone: string, options: Intl.DateTimeFormatOptions): Record<string, string> {
  const parts: Record<string, string> = {};
  for (const part of new Intl.DateTimeFormat('en-US', { ...options, timeZone }).formatToParts(new Date(date))) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return parts;
}

/** `Monday, December 21, 2026, 12:00 PM CT`, built from parts because Intl's own join inserts ` at `. */
export function formatCampaignDeadline(date: DateInput, timeZone: string): string {
  const p = partsOf(date, timeZone, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'shortGeneric',
  });
  return `${p.weekday}, ${p.month} ${p.day}, ${p.year}, ${p.hour}:${p.minute} ${p.dayPeriod} ${p.timeZoneName}`;
}

/** `Sat, Jan 2, 11:59 PM CT`. */
export function formatCampaignShort(date: DateInput, timeZone: string): string {
  const p = partsOf(date, timeZone, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'shortGeneric',
  });
  return `${p.weekday}, ${p.month} ${p.day}, ${p.hour}:${p.minute} ${p.dayPeriod} ${p.timeZoneName}`;
}

/** `Sat Dec 26, 1:59 PM your time (GMT+8)`: the same instant on the viewer's own clock. */
export function formatLocalEquivalent(date: DateInput, localTimeZone: string): string {
  const p = partsOf(date, localTimeZone, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'shortOffset',
  });
  return `${p.weekday} ${p.month} ${p.day}, ${p.hour}:${p.minute} ${p.dayPeriod} your time (${p.timeZoneName})`;
}

/** True when both zones have the same UTC offset at that instant, so aliases and same-offset zones count as equal. */
export function sameOffsetAt(date: DateInput, a: string, b: string): boolean {
  return dayjs(date).tz(a).utcOffset() === dayjs(date).tz(b).utcOffset();
}

/** The runtime's own zone (the admin's browser on the client). */
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
