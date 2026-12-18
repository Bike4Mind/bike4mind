import type { WeeklySendSlot, WeeklySlotWeekday } from '@bike4mind/common';

export const WEEKDAY_LABELS: Record<WeeklySlotWeekday, string> = {
  monday: 'Monday',
  tuesday: 'Tuesday',
  wednesday: 'Wednesday',
  thursday: 'Thursday',
  friday: 'Friday',
  saturday: 'Saturday',
  sunday: 'Sunday',
};

export const browserTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

function zoneNamePart(timeZone: string, style: 'longGeneric' | 'longOffset' | 'short', at: Date): string {
  const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: style })
    .formatToParts(at)
    .find(p => p.type === 'timeZoneName');
  return part?.value ?? timeZone;
}

/** "9:00 AM" from "09:00". */
export function formatSlotTime(time: string): string {
  const [hour, minute] = time.split(':').map(Number);
  const suffix = hour < 12 ? 'AM' : 'PM';
  return `${hour % 12 === 0 ? 12 : hour % 12}:${String(minute).padStart(2, '0')} ${suffix}`;
}

/** "Pacific Time" */
export function browserZoneName(timeZone: string, at: Date = new Date()): string {
  return zoneNamePart(timeZone, 'longGeneric', at);
}

/** "Tuesdays at 9:00 AM, Central Time (America/Chicago)" */
export function describeSlot(slot: WeeklySendSlot, at: Date = new Date()): string {
  return `${WEEKDAY_LABELS[slot.weekday]}s at ${formatSlotTime(slot.time)}, ${zoneNamePart(slot.timeZone, 'longGeneric', at)} (${slot.timeZone})`;
}

/** "Tue, Dec 22, 2026, 9:00 AM CST" in `timeZone`. */
export function formatInZone(instant: Date, timeZone: string, { withYear = true } = {}): string {
  return instant.toLocaleString('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(withYear && { year: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

/** "11:30 AM" in the browser's zone. */
export function formatLocalClock(instant: Date): string {
  return instant.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/** "America/Chicago (UTC-06:00)" */
export function timeZoneOptionLabel(timeZone: string, at: Date = new Date()): string {
  const offset = zoneNamePart(timeZone, 'longOffset', at).replace(/^GMT$/, 'GMT+00:00').replace(/^GMT/, 'UTC');
  return `${timeZone} (${offset})`;
}

export function listTimeZones(): string[] {
  const zones = Intl.supportedValuesOf('timeZone');
  return zones.includes('UTC') ? zones : ['UTC', ...zones];
}

/** The `datetime-local` input value for an instant, in the browser's zone (the input has no zone). */
export function toDatetimeLocalValue(instant: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${instant.getFullYear()}-${pad(instant.getMonth() + 1)}-${pad(instant.getDate())}T${pad(instant.getHours())}:${pad(instant.getMinutes())}`;
}
