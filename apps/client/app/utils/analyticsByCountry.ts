import { z } from 'zod';
import {
  ANALYTICS_COMPARE,
  ANALYTICS_DEFAULTS,
  ANALYTICS_RANGES,
  ANALYTICS_SIGNUPS,
  type AnalyticsOverview,
  type AnalyticsSignupsMode,
} from './analyticsOverview';

/**
 * Admin Analytics "By country": query and response shared by the route
 * (pages/api/admin/analytics/by-country.ts), its server module (server/analytics/analyticsByCountry.ts)
 * and the page. Counts come from the `byCountry` field of the nightly analytics_daily rows, over the
 * same external accounts as the Active users and New signups tiles, so they sum to those tiles. Paying
 * customers count paying subscriptions by their payer's country (the subscriber, or an org's owner).
 */
export const ANALYTICS_COUNTRY_MEASURES = ['active', 'signups', 'paying'] as const;
export type AnalyticsCountryMeasure = (typeof ANALYTICS_COUNTRY_MEASURES)[number];

/** Must match ANALYTICS_UNKNOWN_COUNTRY in packages/database AnalyticsDailyModel.ts. */
export const UNKNOWN_COUNTRY = 'unknown';

const dayString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Dates must be YYYY-MM-DD.');

export const analyticsByCountryQuerySchema = z
  .object({
    range: z.enum(ANALYTICS_RANGES).default(ANALYTICS_DEFAULTS.range),
    from: dayString.optional(),
    to: dayString.optional(),
    compare: z.enum(ANALYTICS_COMPARE).default(ANALYTICS_DEFAULTS.compare),
    signups: z.enum(ANALYTICS_SIGNUPS).default(ANALYTICS_DEFAULTS.signups),
    measure: z.enum(ANALYTICS_COUNTRY_MEASURES).default('active'),
  })
  .refine(query => query.range !== 'custom' || (query.from && query.to), {
    message: 'A custom range needs both a start and an end date.',
    path: ['from'],
  });
export type AnalyticsByCountryQuery = z.infer<typeof analyticsByCountryQuerySchema>;

export type CountryRow = {
  /** ISO 3166-1 alpha-2, or UNKNOWN_COUNTRY. */
  country: string;
  value: number;
  /** The previous period; null when compare is off or its rollup rows are missing. */
  previous: number | null;
  /** Percent of the total, 0 to 100; null when the total is zero. */
  share: number | null;
};

export type AnalyticsByCountry = {
  window: AnalyticsOverview['window'];
  measure: AnalyticsCountryMeasure;
  signupsMode: AnalyticsSignupsMode;
  /**
   * Active users: the day whose 28-day MAU is split, the same day the Active users (MAU) tile reads.
   * Paying customers: the last day in the range with a paying snapshot. Null for new signups.
   */
  asOfDay: string | null;
  /** Sum over every country including Unknown; null when the range has no country counts yet. */
  total: number | null;
  previousTotal: number | null;
  /** Known countries with a count in either period, largest first. */
  countries: CountryRow[];
  /** Always present, even at zero. */
  unknown: CountryRow;
  /** Share of the total with a known country, 0 to 1; null when the total is zero or missing. */
  knownShare: number | null;
  /** Complete days in the range whose rollup row has no country counts (rolled up before they existed). */
  missingDays: string[];
  lastUpdated: string | null;
};
