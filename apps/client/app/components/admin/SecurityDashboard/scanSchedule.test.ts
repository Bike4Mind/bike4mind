import { describe, expect, it } from 'vitest';
import { nextWeeklyRun, PROWLER_SCHEDULE, ZAP_SCHEDULE } from './scanSchedule';

const next = (now: string) => nextWeeklyRun(PROWLER_SCHEDULE, new Date(now)).toISOString();

describe('PROWLER_SCHEDULE', () => {
  it('is Monday at 03:43 UTC', () => {
    expect(PROWLER_SCHEDULE).toEqual({ weekday: 1, hour: 3, minute: 43 });
  });
});

describe('ZAP_SCHEDULE', () => {
  it('is Sunday at 02:00 UTC', () => {
    expect(ZAP_SCHEDULE).toEqual({ weekday: 0, hour: 2, minute: 0 });
  });
});

describe('nextWeeklyRun', () => {
  it('returns the slot of the same day just before it', () => {
    expect(next('2026-11-02T03:42:59.999Z')).toBe('2026-11-02T03:43:00.000Z');
  });

  it('moves to the following week at the slot instant and just after it', () => {
    expect(next('2026-11-02T03:43:00.000Z')).toBe('2026-11-09T03:43:00.000Z');
    expect(next('2026-11-02T03:43:00.001Z')).toBe('2026-11-09T03:43:00.000Z');
  });

  it('counts forward to Monday from every other weekday', () => {
    expect(next('2026-11-03T00:00:00.000Z')).toBe('2026-11-09T03:43:00.000Z');
    expect(next('2026-11-04T12:00:00.000Z')).toBe('2026-11-09T03:43:00.000Z');
    expect(next('2026-11-08T23:59:59.999Z')).toBe('2026-11-09T03:43:00.000Z');
  });

  it('crosses a month and a year boundary', () => {
    expect(next('2026-12-29T10:00:00.000Z')).toBe('2027-01-04T03:43:00.000Z');
    expect(next('2026-11-30T03:43:00.000Z')).toBe('2026-12-07T03:43:00.000Z');
  });

  it('follows a different slot', () => {
    expect(nextWeeklyRun({ weekday: 0, hour: 2, minute: 0 }, new Date('2026-11-02T12:00:00.000Z')).toISOString()).toBe(
      '2026-11-08T02:00:00.000Z'
    );
  });
});
