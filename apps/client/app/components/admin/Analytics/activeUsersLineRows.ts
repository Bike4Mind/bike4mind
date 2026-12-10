type ActiveUsersDay = {
  day: string;
  partial: boolean;
  dau: number | null;
  wau: number | null;
  mau: number | null;
  apiDau: number | null;
  previousMau?: number | null;
};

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

/** Index of the last complete day before `end` that has a value for `key`, or -1. */
function lastValueBefore(days: readonly ActiveUsersDay[], end: number, key: PartialKey) {
  for (let index = end - 1; index >= 0; index--) {
    if (!days[index].partial && days[index][key] != null) return index;
  }
  return -1;
}

/**
 * Builds the Active users line rows. The partial day (today) gets its own dashed series, anchored on the
 * last complete day that has a value. That day is usually yesterday, but it is earlier when yesterday's
 * rollup has not been written yet, so the partial series must be drawn with connectNulls to bridge the gap.
 */
export function buildActiveUsersLineRows(days: readonly ActiveUsersDay[]): ActiveUsersLineRow[] {
  const partialIndex = days.findIndex(day => day.partial);
  const anchors = Object.fromEntries(
    PARTIAL_KEYS.map(key => [key, partialIndex === -1 ? -1 : lastValueBefore(days, partialIndex, key)])
  ) as Record<PartialKey, number>;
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

/** Complete days between the partial day's anchor and the partial day that have no MAU yet. */
export function pendingDaysBeforePartial(days: readonly ActiveUsersDay[]): string[] {
  const partialIndex = days.findIndex(day => day.partial);
  if (partialIndex === -1) return [];
  const anchor = lastValueBefore(days, partialIndex, 'mau');
  if (anchor === -1) return [];
  return days.slice(anchor + 1, partialIndex).map(day => day.day);
}
