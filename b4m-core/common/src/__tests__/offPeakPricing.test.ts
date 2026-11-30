import { describe, expect, it } from 'vitest';
import { offPeakMultiplierAt, type OffPeakPricing } from '../offPeakPricing';

const utc = (iso: string) => new Date(`${iso}Z`);

// The shape DeepSeek publishes: peak on weekdays only, two windows, half price otherwise.
const weekdayPeaks: OffPeakPricing = {
  multiplier: 0.5,
  peakWindows: [
    { days: [1, 2, 3, 4, 5], start: '01:00', end: '04:00' },
    { days: [1, 2, 3, 4, 5], start: '06:00', end: '10:00' },
  ],
};

describe('offPeakMultiplierAt', () => {
  it('uses dates on the weekdays the cases name', () => {
    expect(utc('2026-11-30T00:00:00').getUTCDay()).toBe(1);
    expect(utc('2026-12-04T00:00:00').getUTCDay()).toBe(5);
    expect(utc('2026-12-05T00:00:00').getUTCDay()).toBe(6);
    expect(utc('2026-12-06T00:00:00').getUTCDay()).toBe(0);
  });

  it('is 1 for a model with no schedule', () => {
    expect(offPeakMultiplierAt(undefined, utc('2026-11-30T12:00:00'))).toBe(1);
  });

  it.each([
    ['2026-11-30T00:59:59.999', 0.5],
    ['2026-11-30T01:00:00.000', 1],
    ['2026-11-30T03:59:59.999', 1],
    ['2026-11-30T04:00:00.000', 0.5],
    ['2026-11-30T05:59:59.999', 0.5],
    ['2026-11-30T06:00:00.000', 1],
    ['2026-11-30T09:59:59.999', 1],
    ['2026-11-30T10:00:00.000', 0.5],
    ['2026-11-30T23:59:59.999', 0.5],
  ])('applies weekday peak window boundaries, start inclusive and end exclusive (%s)', (iso, expected) => {
    expect(offPeakMultiplierAt(weekdayPeaks, utc(iso))).toBe(expected);
  });

  it('keeps weekends off-peak inside the weekday peak hours', () => {
    expect(offPeakMultiplierAt(weekdayPeaks, utc('2026-12-05T02:00:00'))).toBe(0.5);
    expect(offPeakMultiplierAt(weekdayPeaks, utc('2026-12-06T07:00:00'))).toBe(0.5);
    expect(offPeakMultiplierAt(weekdayPeaks, utc('2026-12-04T07:00:00'))).toBe(1);
  });

  it('runs a window whose end is before its start past midnight UTC', () => {
    const lateEvening: OffPeakPricing = { multiplier: 0.25, peakWindows: [{ start: '16:30', end: '00:30' }] };

    expect(offPeakMultiplierAt(lateEvening, utc('2026-11-30T16:29:59'))).toBe(0.25);
    expect(offPeakMultiplierAt(lateEvening, utc('2026-11-30T16:30:00'))).toBe(1);
    expect(offPeakMultiplierAt(lateEvening, utc('2026-11-30T23:59:59'))).toBe(1);
    expect(offPeakMultiplierAt(lateEvening, utc('2026-12-01T00:00:00'))).toBe(1);
    expect(offPeakMultiplierAt(lateEvening, utc('2026-12-01T00:29:59'))).toBe(1);
    expect(offPeakMultiplierAt(lateEvening, utc('2026-12-01T00:30:00'))).toBe(0.25);
  });

  it('gives the after-midnight part of a crossing window to the day it started on', () => {
    // Friday 22:00 to Saturday 02:00, and no other night.
    const fridayNight: OffPeakPricing = { multiplier: 0.5, peakWindows: [{ days: [5], start: '22:00', end: '02:00' }] };

    expect(offPeakMultiplierAt(fridayNight, utc('2026-12-04T21:59:59'))).toBe(0.5);
    expect(offPeakMultiplierAt(fridayNight, utc('2026-12-04T22:00:00'))).toBe(1);
    expect(offPeakMultiplierAt(fridayNight, utc('2026-12-05T01:59:59'))).toBe(1);
    expect(offPeakMultiplierAt(fridayNight, utc('2026-12-05T02:00:00'))).toBe(0.5);
    expect(offPeakMultiplierAt(fridayNight, utc('2026-12-05T22:00:00'))).toBe(0.5);
    expect(offPeakMultiplierAt(fridayNight, utc('2026-12-04T01:00:00'))).toBe(0.5);
  });

  it('treats a window ending at midnight as running to the end of its day', () => {
    const evening: OffPeakPricing = { multiplier: 0.5, peakWindows: [{ start: '22:00', end: '00:00' }] };

    expect(offPeakMultiplierAt(evening, utc('2026-11-30T23:59:59'))).toBe(1);
    expect(offPeakMultiplierAt(evening, utc('2026-12-01T00:00:00'))).toBe(0.5);
  });

  it.each([
    ['a minute past 59', { multiplier: 0.5, peakWindows: [{ start: '01:00', end: '04:60' }] }],
    ['an hour past 23', { multiplier: 0.5, peakWindows: [{ start: '24:00', end: '04:00' }] }],
    ['an unpadded hour', { multiplier: 0.5, peakWindows: [{ start: '1:00', end: '04:00' }] }],
    ['a weekday out of range', { multiplier: 0.5, peakWindows: [{ days: [7], start: '01:00', end: '04:00' }] }],
    ['an empty weekday list', { multiplier: 0.5, peakWindows: [{ days: [], start: '01:00', end: '04:00' }] }],
    [
      'a weekday list that is not an array',
      { multiplier: 0.5, peakWindows: [{ days: '1-5', start: '01:00', end: '04:00' }] },
    ],
    ['a null window', { multiplier: 0.5, peakWindows: [null] }],
    ['peak windows that are not an array', { multiplier: 0.5, peakWindows: 'weekdays' }],
    ['no peak windows', { multiplier: 0.5, peakWindows: [] }],
    ['a zero multiplier', { ...weekdayPeaks, multiplier: 0 }],
    ['a multiplier of 1', { ...weekdayPeaks, multiplier: 1 }],
    ['a surcharge multiplier', { ...weekdayPeaks, multiplier: 1.5 }],
    ['a NaN multiplier', { ...weekdayPeaks, multiplier: Number.NaN }],
  ])('bills peak around the clock on a malformed schedule (%s)', (_label, schedule) => {
    // Saturday noon is off-peak under every well-formed schedule above.
    expect(offPeakMultiplierAt(schedule as unknown as OffPeakPricing, utc('2026-12-05T12:00:00'))).toBe(1);
  });

  it('bills peak at an invalid date', () => {
    expect(offPeakMultiplierAt(weekdayPeaks, new Date(Number.NaN))).toBe(1);
  });

  it('bills a request at peak when either end of it falls in a peak window', () => {
    const offPeakStart = utc('2026-11-30T00:59:00');
    const peakFinish = utc('2026-11-30T01:00:00');
    const offPeakFinish = utc('2026-11-30T04:00:00');

    expect(offPeakMultiplierAt(weekdayPeaks, [offPeakStart, peakFinish])).toBe(1);
    expect(offPeakMultiplierAt(weekdayPeaks, [utc('2026-11-30T03:59:00'), offPeakFinish])).toBe(1);
    expect(offPeakMultiplierAt(weekdayPeaks, [offPeakFinish, utc('2026-11-30T05:59:00')])).toBe(0.5);
    expect(offPeakMultiplierAt(weekdayPeaks, [])).toBe(1);
    expect(offPeakMultiplierAt(weekdayPeaks, [offPeakStart, new Date(Number.NaN)])).toBe(1);
  });
});
