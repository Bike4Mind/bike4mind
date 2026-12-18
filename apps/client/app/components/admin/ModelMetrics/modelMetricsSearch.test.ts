import { describe, expect, it } from 'vitest';
import dayjs from 'dayjs';
import { resolvePeriod } from './modelMetricsSearch';

const now = dayjs('2026-11-09T15:30:00.000Z');

describe('resolvePeriod', () => {
  it('starts 24 hours back and leaves the end open so Refresh sees newer calls', () => {
    expect(resolvePeriod('24h', now)).toEqual({ dateFrom: '2026-11-08T15:30:00.000Z' });
  });

  it('spans 7 and 30 days', () => {
    expect(resolvePeriod('7d', now).dateFrom).toBe(now.subtract(24 * 7, 'hour').toISOString());
    expect(resolvePeriod('30d', now).dateFrom).toBe(now.subtract(24 * 30, 'hour').toISOString());
  });

  it('runs today from the start to the end of the day', () => {
    const { dateFrom, dateTo } = resolvePeriod('today', now);
    expect(dateFrom).toBe(now.startOf('day').toISOString());
    expect(dateTo).toBe(now.endOf('day').toISOString());
  });

  it('gives no bounds for an unset or unknown period', () => {
    expect(resolvePeriod('', now)).toEqual({});
    expect(resolvePeriod('bogus', now)).toEqual({});
  });
});
