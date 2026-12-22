import { afterEach, describe, expect, it, vi } from 'vitest';
import { dateGroupOf, groupByDate } from './dateGroups';

const now = new Date(2026, 11, 18, 9, 30);
const at = (year: number, month: number, day: number, hour = 12) => new Date(year, month, day, hour).toISOString();

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('dateGroupOf', () => {
  it('names the recent days by local calendar day', () => {
    expect(dateGroupOf(at(2026, 11, 18, 0), now, 'en-US')).toBe('Today');
    expect(dateGroupOf(at(2026, 11, 17, 23), now, 'en-US')).toBe('Yesterday');
    expect(dateGroupOf(at(2026, 11, 11), now, 'en-US')).toBe('Previous 7 Days');
    expect(dateGroupOf(at(2026, 11, 10), now, 'en-US')).toBe('Previous 30 Days');
    expect(dateGroupOf(at(2026, 10, 18), now, 'en-US')).toBe('Previous 30 Days');
  });

  it('falls back to the month, with the year only outside the current one', () => {
    expect(dateGroupOf(at(2026, 10, 2), now, 'en-US')).toBe('November');
    expect(dateGroupOf(at(2025, 11, 30), now, 'en-US')).toBe('December 2025');
  });

  it('builds one formatter per heading shape, however many dates it names', () => {
    const slow = vi.spyOn(Date.prototype, 'toLocaleDateString');
    const RealFormat = Intl.DateTimeFormat;
    const built = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (...args) {
      return new RealFormat(...args);
    });
    for (let day = 1; day <= 20; day++) dateGroupOf(at(2026, 5, day), now, 'en-GB');
    expect(slow).not.toHaveBeenCalled();
    expect(built).toHaveBeenCalledTimes(1);
  });

  it('names the month in the current time zone after the zone changes', () => {
    const iso = '2026-06-01T03:00:00.000Z';
    vi.stubEnv('TZ', 'Asia/Tokyo');
    expect(dateGroupOf(iso, now, 'en-US')).toBe('June');
    vi.stubEnv('TZ', 'America/Los_Angeles');
    expect(dateGroupOf(iso, now, 'en-US')).toBe('May');
  });

  it('puts a future or unparseable date under Today', () => {
    expect(dateGroupOf(at(2026, 11, 19), now, 'en-US')).toBe('Today');
    expect(dateGroupOf('not a date', now, 'en-US')).toBe('Today');
  });
});

describe('groupByDate', () => {
  it('keeps the order and starts a group at each new heading', () => {
    const rows = [at(2026, 11, 18), at(2026, 11, 18, 1), at(2026, 11, 17), at(2025, 0, 1)];
    expect(groupByDate(rows, row => row, now, 'en-US').map(group => [group.label, group.rows.length])).toEqual([
      ['Today', 2],
      ['Yesterday', 1],
      ['January 2025', 1],
    ]);
  });
});
