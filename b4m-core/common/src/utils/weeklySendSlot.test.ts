import { describe, expect, it } from 'vitest';
import {
  isOnSlot,
  nextSlotOccurrence,
  rescheduleToSlot,
  slotOccurrenceInWeekOf,
  WeeklySendSlotSchema,
  type WeeklySendSlot,
} from './weeklySendSlot';

const chicagoTuesday9: WeeklySendSlot = { weekday: 'tuesday', time: '09:00', timeZone: 'America/Chicago' };
const iso = (date: Date) => date.toISOString();

describe('nextSlotOccurrence', () => {
  it('returns later today when the slot is still ahead', () => {
    // Tue 2026-12-15 08:00 CST
    const now = new Date('2026-12-15T14:00:00Z');
    expect(iso(nextSlotOccurrence(chicagoTuesday9, now))).toBe('2026-12-15T15:00:00.000Z');
  });

  it('rolls to next week once today has passed', () => {
    // Tue 2026-12-15 10:00 CST
    const now = new Date('2026-12-15T16:00:00Z');
    expect(iso(nextSlotOccurrence(chicagoTuesday9, now))).toBe('2026-12-22T15:00:00.000Z');
  });

  it('rolls to next week when the slot is closer than the minimum lead', () => {
    // Tue 2026-12-15 08:55 CST: 5 minutes before the slot
    const now = new Date('2026-12-15T14:55:00Z');
    expect(iso(nextSlotOccurrence(chicagoTuesday9, now))).toBe('2026-12-22T15:00:00.000Z');
    expect(iso(nextSlotOccurrence(chicagoTuesday9, now, 0))).toBe('2026-12-15T15:00:00.000Z');
  });

  it('keeps the wall-clock time across the spring-forward change', () => {
    // DST starts Sun 2026-03-08. Mon 2026-03-02 noon CST -> next Tuesday slot is 2026-03-03 (CST),
    // then the following one is 2026-03-10 (CDT, UTC-5).
    expect(iso(nextSlotOccurrence(chicagoTuesday9, new Date('2026-03-02T18:00:00Z')))).toBe('2026-03-03T15:00:00.000Z');
    expect(iso(nextSlotOccurrence(chicagoTuesday9, new Date('2026-03-04T18:00:00Z')))).toBe('2026-03-10T14:00:00.000Z');
  });

  it('moves a time inside the spring-forward gap forward by the gap', () => {
    const slot: WeeklySendSlot = { weekday: 'sunday', time: '02:30', timeZone: 'America/Chicago' };
    // 02:30 does not exist on 2026-03-08; it lands at 03:30 CDT (08:30Z).
    expect(iso(nextSlotOccurrence(slot, new Date('2026-03-07T12:00:00Z')))).toBe('2026-03-08T08:30:00.000Z');
  });

  it('takes the earlier instant of an ambiguous fall-back time', () => {
    const slot: WeeklySendSlot = { weekday: 'sunday', time: '01:30', timeZone: 'America/Chicago' };
    // 01:30 happens twice on 2026-11-01; the first is 01:30 CDT (06:30Z).
    expect(iso(nextSlotOccurrence(slot, new Date('2026-10-31T12:00:00Z')))).toBe('2026-11-01T06:30:00.000Z');
  });

  it('handles a zone ahead of UTC whose slot falls on the previous UTC day', () => {
    const slot: WeeklySendSlot = { weekday: 'monday', time: '08:00', timeZone: 'Asia/Tokyo' };
    // Sat 2026-12-19 noon UTC -> Mon 2026-12-21 08:00 JST = Sun 2026-12-20 23:00Z
    expect(iso(nextSlotOccurrence(slot, new Date('2026-12-19T12:00:00Z')))).toBe('2026-12-20T23:00:00.000Z');
  });

  it('throws on an unknown time zone', () => {
    expect(() =>
      nextSlotOccurrence({ ...chicagoTuesday9, timeZone: 'Mars/Olympus_Mons' }, new Date('2026-12-15T00:00:00Z'))
    ).toThrow(/Unknown time zone/);
  });
});

describe('slotOccurrenceInWeekOf and rescheduleToSlot', () => {
  const wednesday1030: WeeklySendSlot = { weekday: 'wednesday', time: '10:30', timeZone: 'America/Chicago' };

  it('keeps a campaign in its own Monday-to-Sunday week', () => {
    // Tue 2026-12-22 09:00 CST -> Wed 2026-12-23 10:30 CST
    expect(iso(slotOccurrenceInWeekOf(wednesday1030, new Date('2026-12-22T15:00:00Z')))).toBe(
      '2026-12-23T16:30:00.000Z'
    );
    // A Sunday campaign moving to a Monday slot goes back to that week's Monday.
    const monday: WeeklySendSlot = { ...wednesday1030, weekday: 'monday' };
    expect(iso(slotOccurrenceInWeekOf(monday, new Date('2026-12-27T15:00:00Z')))).toBe('2026-12-21T16:30:00.000Z');
  });

  it('uses the next occurrence when the same-week time is already past', () => {
    const monday: WeeklySendSlot = { ...wednesday1030, weekday: 'monday' };
    const now = new Date('2026-12-22T12:00:00Z');
    expect(iso(rescheduleToSlot(monday, new Date('2026-12-24T15:00:00Z'), now))).toBe('2026-12-28T16:30:00.000Z');
    expect(iso(rescheduleToSlot(wednesday1030, new Date('2026-12-22T15:00:00Z'), now))).toBe(
      '2026-12-23T16:30:00.000Z'
    );
  });
});

describe('isOnSlot', () => {
  it('matches weekday and time in the slot zone only', () => {
    expect(isOnSlot(chicagoTuesday9, new Date('2026-12-22T15:00:00Z'))).toBe(true);
    expect(isOnSlot(chicagoTuesday9, new Date('2026-12-22T15:30:00Z'))).toBe(false);
    expect(isOnSlot(chicagoTuesday9, new Date('2026-12-23T15:00:00Z'))).toBe(false);
  });
});

describe('WeeklySendSlotSchema', () => {
  it('accepts a valid slot and rejects bad time and zone', () => {
    expect(WeeklySendSlotSchema.safeParse(chicagoTuesday9).success).toBe(true);
    expect(WeeklySendSlotSchema.safeParse({ ...chicagoTuesday9, time: '9:00' }).success).toBe(false);
    expect(WeeklySendSlotSchema.safeParse({ ...chicagoTuesday9, time: '24:00' }).success).toBe(false);
    expect(WeeklySendSlotSchema.safeParse({ ...chicagoTuesday9, timeZone: 'Not/AZone' }).success).toBe(false);
  });
});
