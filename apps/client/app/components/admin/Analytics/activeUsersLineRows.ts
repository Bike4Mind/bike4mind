import type { ActiveUsersDay as FullActiveUsersDay } from '@client/app/utils/analyticsOverview';

type ActiveUsersDay = Pick<FullActiveUsersDay, 'day' | 'partial' | 'dau' | 'wau' | 'mau' | 'apiDau' | 'previousMau'>;

/** When the nightly analytics rollup runs; must stay in sync with the AnalyticsRollup schedule in infra/analyticsRollup.ts. */
export const ANALYTICS_ROLLUP_UTC_TIME = '04:00 UTC';

// Only yesterday can legitimately be pending (between midnight and the rollup). A longer gap means the rollup
// is failing, and is left as a gap rather than bridged.
const MAX_PENDING_DAYS = 1;

const PARTIAL_KEYS = ['dau', 'wau', 'mau'] as const;
type PartialKey = (typeof PARTIAL_KEYS)[number];

export type ActiveUsersLineRow = {
  day: string;
  dau: number | null;
  wau: number | null;
  mau: number | null;
  apiDau: number | null;
  dauPartial: number | null;
  wauPartial: number | null;
  mauPartial: number | null;
  previousMau: number | null;
};

/**
 * Index of the day the partial series for `key` starts from: the last complete day with a value, at most
 * MAX_PENDING_DAYS before the partial day. -1 when there is none, or when the partial day has no value itself.
 */
function partialAnchor(days: readonly ActiveUsersDay[], partialIndex: number, key: PartialKey) {
  if (partialIndex === -1 || days[partialIndex][key] == null) return -1;
  for (let index = partialIndex - 1; index >= Math.max(0, partialIndex - 1 - MAX_PENDING_DAYS); index--) {
    if (!days[index].partial && days[index][key] != null) return index;
  }
  return -1;
}

/**
 * Builds the Active users line rows. The partial day (today) gets its own dashed series, anchored on the
 * last complete day that has a value. That day is usually yesterday, but it is the day before when yesterday's
 * rollup has not been written yet, so the partial series must be drawn with connectNulls to bridge the gap.
 */
export function buildActiveUsersLineRows(days: readonly ActiveUsersDay[]): ActiveUsersLineRow[] {
  const partialIndex = days.findIndex(day => day.partial);
  const anchors = Object.fromEntries(PARTIAL_KEYS.map(key => [key, partialAnchor(days, partialIndex, key)])) as Record<
    PartialKey,
    number
  >;
  const partialValue = (day: ActiveUsersDay, index: number, key: PartialKey) =>
    day.partial || index === anchors[key] ? day[key] : null;

  return days.map((day, index) => ({
    day: day.day,
    dau: day.partial ? null : day.dau,
    wau: day.partial ? null : day.wau,
    mau: day.partial ? null : day.mau,
    apiDau: day.apiDau,
    dauPartial: partialValue(day, index, 'dau'),
    wauPartial: partialValue(day, index, 'wau'),
    mauPartial: partialValue(day, index, 'mau'),
    previousMau: day.previousMau ?? null,
  }));
}

/**
 * Complete days the partial series bridges because they have no MAU yet. Keyed off MAU alone because the server
 * returns dau, wau and mau for a day all-or-none.
 */
export function pendingDaysBeforePartial(days: readonly ActiveUsersDay[]): string[] {
  const partialIndex = days.findIndex(day => day.partial);
  const anchor = partialAnchor(days, partialIndex, 'mau');
  if (anchor === -1) return [];
  return days.slice(anchor + 1, partialIndex).map(day => day.day);
}
