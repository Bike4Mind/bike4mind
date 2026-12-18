import { AnalyticsDaily, type IAnalyticsDaily } from '@bike4mind/database';
import { shiftDay } from '@bike4mind/server-utils/analytics/analyticsRollup';
import {
  UNKNOWN_COUNTRY,
  type AnalyticsByCountry,
  type AnalyticsByCountryQuery,
  type CountryRow,
} from '@client/app/utils/analyticsByCountry';
import type { AnalyticsSignupsMode } from '@client/app/utils/analyticsOverview';
import { daysBetween, resolveOverviewWindow, type OverviewWindow } from './analyticsOverview';

const QUERY_DEADLINE_MS = 30_000;

export type ByCountryDailyRow = Pick<IAnalyticsDaily, 'day' | 'byCountry' | 'computedAt'>;

type Counts = Record<string, number>;

const signupCount = (entry: { legit: number; suspected: number }, mode: AnalyticsSignupsMode) =>
  mode === 'legit' ? entry.legit : entry.legit + entry.suspected;

const sumCounts = (counts: Counts) => Object.values(counts).reduce((total, value) => total + value, 0);

/** Signups by country summed over `days`, in the selected signups mode. */
function signupsOver(days: string[], byDay: Map<string, ByCountryDailyRow>, mode: AnalyticsSignupsMode) {
  const out: Counts = {};
  for (const day of days) {
    const signups = byDay.get(day)?.byCountry?.signups;
    if (!signups) continue;
    for (const [country, entry] of Object.entries(signups)) {
      out[country] = (out[country] ?? 0) + signupCount(entry, mode);
    }
  }
  return out;
}

function toRows(current: Counts, previous: Counts | null, total: number) {
  const share = (value: number) => (total > 0 ? (value / total) * 100 : null);
  const row = (country: string): CountryRow => ({
    country,
    value: current[country] ?? 0,
    previous: previous ? (previous[country] ?? 0) : null,
    share: share(current[country] ?? 0),
  });
  const known = new Set([...Object.keys(current), ...Object.keys(previous ?? {})]);
  known.delete(UNKNOWN_COUNTRY);
  const countries = [...known]
    .map(row)
    .filter(entry => entry.value > 0 || (entry.previous ?? 0) > 0)
    .sort((a, b) => b.value - a.value || (b.previous ?? 0) - (a.previous ?? 0) || a.country.localeCompare(b.country));
  return { countries, unknown: row(UNKNOWN_COUNTRY) };
}

/**
 * Pure: splits the range's rollup rows by country. Active users read the MAU split of the last complete
 * day with a rollup row, exactly the day the Active users (MAU) tile reads (buildOverview), so the total
 * equals that tile; new signups sum the complete days, like the New signups tile; paying customers read
 * the latest paying snapshot in the range, compared with the snapshot one range length earlier.
 */
export function buildByCountry({
  window,
  measure,
  signupsMode,
  rows,
}: {
  window: OverviewWindow;
  measure: AnalyticsByCountryQuery['measure'];
  signupsMode: AnalyticsSignupsMode;
  rows: ByCountryDailyRow[];
}): AnalyticsByCountry {
  const byDay = new Map(rows.map(row => [row.day, row]));
  const completeDays =
    window.completeDays > 0 ? daysBetween(window.from, shiftDay(window.from, window.completeDays - 1)) : [];
  const previousDays = window.previous ? daysBetween(window.previous.from, window.previous.to) : [];
  const countsOf = (day: string): Counts | undefined => {
    const byCountry = byDay.get(day)?.byCountry;
    if (measure === 'active') return byCountry?.mau;
    if (measure === 'paying') return byCountry?.paying;
    return undefined;
  };
  const hasCountries = (day: string) =>
    measure === 'signups' ? Boolean(byDay.get(day)?.byCountry?.signups) : Boolean(countsOf(day));

  let asOfDay: string | null = null;
  let current: Counts | null = null;
  let previous: Counts | null = null;
  if (measure === 'active') {
    asOfDay = [...completeDays].reverse().find(day => byDay.has(day)) ?? null;
    current = (asOfDay && byDay.get(asOfDay)?.byCountry?.mau) || null;
    previous =
      (window.previous && asOfDay && byDay.get(shiftDay(asOfDay, -window.completeDays))?.byCountry?.mau) || null;
  } else if (measure === 'paying') {
    // A paying snapshot is only taken for the day that just ended, so read the latest day that has one.
    asOfDay = [...completeDays].reverse().find(day => countsOf(day)) ?? null;
    current = (asOfDay && countsOf(asOfDay)) || null;
    previous = (window.previous && asOfDay && countsOf(shiftDay(asOfDay, -window.completeDays))) || null;
  } else {
    const present = completeDays.filter(day => byDay.has(day));
    current = present.length && present.every(hasCountries) ? signupsOver(present, byDay, signupsMode) : null;
    const previousPresent = previousDays.filter(day => byDay.has(day));
    previous =
      previousPresent.length && previousPresent.every(hasCountries)
        ? signupsOver(previousPresent, byDay, signupsMode)
        : null;
  }

  const total = current ? sumCounts(current) : null;
  const { countries, unknown } = toRows(current ?? {}, previous, total ?? 0);
  const computedTimes = completeDays
    .map(day => byDay.get(day)?.computedAt)
    .filter((at): at is Date => at instanceof Date || typeof at === 'string')
    .map(at => new Date(at).getTime());
  return {
    window,
    measure,
    signupsMode,
    asOfDay,
    total,
    previousTotal: previous ? sumCounts(previous) : null,
    countries: current ? countries : [],
    unknown,
    knownShare: total ? (total - unknown.value) / total : null,
    // One snapshot is the whole paying split, so days without one leave nothing out.
    missingDays: measure === 'paying' ? [] : completeDays.filter(day => byDay.has(day) && !hasCountries(day)),
    lastUpdated: computedTimes.length ? new Date(Math.max(...computedTimes)).toISOString() : null,
  };
}

export async function getAnalyticsByCountry(
  query: AnalyticsByCountryQuery,
  now = new Date()
): Promise<AnalyticsByCountry> {
  const window = resolveOverviewWindow({ ...query, accounts: 'external' }, now);
  const rows = await AnalyticsDaily.find({ day: { $gte: window.previous?.from ?? window.from, $lte: window.to } })
    .select('day byCountry computedAt')
    .maxTimeMS(QUERY_DEADLINE_MS)
    .lean<ByCountryDailyRow[]>();
  return buildByCountry({ window, measure: query.measure, signupsMode: query.signups, rows });
}
