const DAY_MS = 24 * 60 * 60 * 1000;

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * The heading a dated row sits under, as in the chat list: Today, Yesterday, Previous 7 Days,
 * Previous 30 Days, then the month (`November`, or `December 2025` outside the current year).
 * Counted in local calendar days. An unparseable date falls under Today.
 */
export function dateGroupOf(iso: string, now: Date = new Date(), locale?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Today';
  // Rounded, so a daylight-saving day of 23 or 25 hours still counts as one.
  const daysAgo = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  if (daysAgo <= 0) return 'Today';
  if (daysAgo === 1) return 'Yesterday';
  if (daysAgo <= 7) return 'Previous 7 Days';
  if (daysAgo <= 30) return 'Previous 30 Days';
  if (date.getFullYear() === now.getFullYear()) return date.toLocaleDateString(locale, { month: 'long' });
  return date.toLocaleDateString(locale, { month: 'long', year: 'numeric' });
}

/** Consecutive rows under one heading; the input order is kept. */
export function groupByDate<T>(
  rows: readonly T[],
  dateOf: (row: T) => string,
  now: Date = new Date(),
  locale?: string
): { label: string; rows: T[] }[] {
  const groups: { label: string; rows: T[] }[] = [];
  for (const row of rows) {
    const label = dateGroupOf(dateOf(row), now, locale);
    const last = groups.at(-1);
    if (last?.label === label) last.rows.push(row);
    else groups.push({ label, rows: [row] });
  }
  return groups;
}
