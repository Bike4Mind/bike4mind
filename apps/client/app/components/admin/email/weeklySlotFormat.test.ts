import { describe, it, expect } from 'vitest';
import {
  describeSlot,
  formatInZone,
  formatSlotTime,
  timeZoneOptionLabel,
  toDatetimeLocalValue,
} from './weeklySlotFormat';

describe('weeklySlotFormat', () => {
  it('formats a 24-hour slot time on a 12-hour clock', () => {
    expect(formatSlotTime('00:05')).toBe('12:05 AM');
    expect(formatSlotTime('09:00')).toBe('9:00 AM');
    expect(formatSlotTime('12:30')).toBe('12:30 PM');
    expect(formatSlotTime('23:45')).toBe('11:45 PM');
  });

  it('describes a slot with its zone name and IANA id', () => {
    expect(
      describeSlot({ weekday: 'tuesday', time: '09:00', timeZone: 'America/Chicago' }, new Date('2026-12-18T00:00:00Z'))
    ).toBe('Tuesdays at 9:00 AM, Central Time (America/Chicago)');
  });

  it('formats an instant in the given zone', () => {
    expect(formatInZone(new Date('2026-12-22T15:00:00Z'), 'America/Chicago')).toBe('Tue, Dec 22, 2026, 9:00 AM CST');
    expect(formatInZone(new Date('2026-12-22T15:00:00Z'), 'America/Chicago', { withYear: false })).toBe(
      'Tue, Dec 22, 9:00 AM CST'
    );
  });

  it('labels a time zone option with its UTC offset', () => {
    const winter = new Date('2026-12-18T00:00:00Z');
    expect(timeZoneOptionLabel('America/Chicago', winter)).toBe('America/Chicago (UTC-06:00)');
    expect(timeZoneOptionLabel('UTC', winter)).toBe('UTC (UTC+00:00)');
  });

  it('builds a datetime-local value in local time, not UTC', () => {
    const local = new Date(2026, 11, 22, 7, 5);
    expect(toDatetimeLocalValue(local)).toBe('2026-12-22T07:05');
  });
});
