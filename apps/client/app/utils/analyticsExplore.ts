import { analyticsOverviewQuerySchema, type AnalyticsAccounts, type AnalyticsStat } from './analyticsOverview';

/**
 * The admin Analytics Explore section: query and response shared by the route
 * (pages/api/admin/analytics/explore.ts), its server module (server/analytics/exploreUsage.ts)
 * and the page (components/admin/Analytics). Null always means "not recorded or too soon to say", never zero.
 */
export const exploreUsageQuerySchema = analyticsOverviewQuerySchema;

export type ExploreUsageWeek = {
  /** The Monday the week starts on. */
  start: string;
  /** People who opened someone else's page that week; null for a week before recording started. */
  people: number | null;
  /** The current week, still filling up. */
  partial: boolean;
};

export type ExploreUsage = {
  accounts: AnalyticsAccounts;
  /** First UTC day with a signed-in Explore event; null before the first one. */
  recordingStarted: string | null;
  /** The range or its comparison reaches back before recording started. */
  reachesBeforeRecording: boolean;
  /** Anything recorded in the range, signed in or out, today included. */
  hasActivity: boolean;
  weeks: ExploreUsageWeek[];
  signedIn: {
    visitors: AnalyticsStat;
    openers: AnalyticsStat;
    /** Percent, 0 to 100. `hasFullWeeks`: the period holds two full weeks in a row, so a null is only a lack of visitors. */
    cameBack: AnalyticsStat & { hasFullWeeks: boolean };
    pagesAdded: AnalyticsStat & { owners: number };
    pagesRemoved: AnalyticsStat & { owners: number };
    /** Percent, 0 to 100. */
    openedWithin7Days: AnalyticsStat & { tooNew: number };
    /** Percent, 0 to 100. */
    emptySearches: AnalyticsStat;
    /** "Ready to share?" suggestions. `shown` and `reviewed` are people; the others are answers. */
    suggestions: Record<'shown' | 'reviewed' | 'published' | 'dismissed', AnalyticsStat>;
  };
  /** Sums of daily totals: visits, not people, so the Accounts filter does not apply. */
  signedOut: {
    /** Signed-out visitors may browse Explore right now. */
    open: boolean;
    /** Anything counted in the range, today included. */
    hasTotals: boolean;
    /** First UTC day with a total; null before the first one. */
    recordingStarted: string | null;
    /** As for the signed-in events, against this start. */
    reachesBeforeRecording: boolean;
    visits: AnalyticsStat;
    pageOpens: AnalyticsStat;
    signUpClicks: AnalyticsStat;
  };
};
