import { formatUtc } from '../shared';

/** A scan whose last run is older than this is marked stale. */
export const SCAN_STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

export function isScanStale(lastRunAt: string | Date | null | undefined, now: number): boolean {
  if (!lastRunAt) return false;
  const at = new Date(lastRunAt).getTime();
  return Number.isFinite(at) && now - at > SCAN_STALE_AFTER_MS;
}

/** Every absolute time in the scan panels, in the admin's exact-UTC format. */
export function formatScanTime(value: string | Date | null | undefined): string {
  if (!value) return 'Not recorded';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Not recorded' : formatUtc(date);
}
