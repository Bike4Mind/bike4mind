import { describe, expect, it } from 'vitest';
import { formatScanTime, isScanStale, SCAN_STALE_AFTER_MS } from './scanTimes';

const NOW = Date.parse('2026-11-02T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe('isScanStale', () => {
  it('sets the threshold at 30 days', () => {
    expect(SCAN_STALE_AFTER_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it('is true only for a last run older than the threshold', () => {
    expect(isScanStale(ago(SCAN_STALE_AFTER_MS + 1), NOW)).toBe(true);
    expect(isScanStale(ago(SCAN_STALE_AFTER_MS), NOW)).toBe(false);
    expect(isScanStale(ago(SCAN_STALE_AFTER_MS - 1), NOW)).toBe(false);
    expect(isScanStale(new Date(NOW - 2 * SCAN_STALE_AFTER_MS), NOW)).toBe(true);
  });

  it('is false for a scan that never ran or a time that cannot be read', () => {
    expect(isScanStale(null, NOW)).toBe(false);
    expect(isScanStale(undefined, NOW)).toBe(false);
    expect(isScanStale('not a date', NOW)).toBe(false);
  });
});

describe('formatScanTime', () => {
  it('writes every time in the exact UTC format', () => {
    expect(formatScanTime('2026-03-14T09:12:00.000Z')).toBe('14 Mar 2026, 09:12 UTC');
    expect(formatScanTime(new Date('2026-11-02T21:05:00.000Z'))).toBe('2 Nov 2026, 21:05 UTC');
  });

  it('says so when no time was recorded or it cannot be read', () => {
    expect(formatScanTime(null)).toBe('Not recorded');
    expect(formatScanTime(undefined)).toBe('Not recorded');
    expect(formatScanTime('not a date')).toBe('Not recorded');
  });
});
