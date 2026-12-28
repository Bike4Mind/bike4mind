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
  /** First UTC day with an Explore event; null before the first one. */
  recordingStarted: string | null;
  /** The range or its comparison reaches back before recording started. */
  reachesBeforeRecording: boolean;
  /** Anything recorded in the range, today included. */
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
  };
};
