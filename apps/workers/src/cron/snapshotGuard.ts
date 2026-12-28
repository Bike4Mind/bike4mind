/** A snapshot smaller than this share of the last good count is treated as truncated. */
const MIN_SNAPSHOT_SHARE = 0.5;

/** Why a fetched list must not replace the stored entries, or null when it is safe to apply. */
export function rejectSnapshot(size: number, previousCount: number | undefined): string | null {
  if (size === 0) return 'Empty snapshot';
  if (previousCount && size < previousCount * MIN_SNAPSHOT_SHARE)
    return `Snapshot of ${size} is under half the previous ${previousCount}`;
  return null;
}
