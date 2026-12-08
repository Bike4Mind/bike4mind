import type { CompletionSource } from '../analytics';

export interface FacetResults {
  privacySubjectIds?: string[];
  last24h?: Array<{ _id: string; count: number }>;
  thisWeek?: Array<{ _id: string; count: number }>;
  lastWeek?: Array<{ _id: string; count: number }>;
  thisMonth?: Array<{ _id: string; count: number }>;
  lastMonth?: Array<{ _id: string; count: number }>;
  allUsers?: Array<{ count: number }>;
  internalUsers?: Array<{ count: number }>;
  weeklyActiveUsers?: Array<{ count: number }>;
  topUsers?: Array<{
    _id: string;
    email: string | null;
    interactions: number;
    /** Daily leaderboard only: ledger spend in the window, magnitude (usage is stored negative). */
    creditsSpent?: number;
    /** Daily leaderboard only: the account was created within 7 days of the window end. */
    isNew?: boolean;
    rankChange?: 'up' | 'down' | 'new' | 'same';
    lastWeekRank?: number | 'new' | '>#20';
  }>;
  topModels?: Array<{
    modelName: string;
    count: number;
    rankChange?: 'up' | 'down' | 'new' | 'same';
    lastWeekRank?: number | 'new' | '>#10';
  }>;
  topOrganizations?: Array<{
    name: string;
    events: number;
    rankChange?: 'up' | 'down' | 'new' | 'same';
    lastWeekRank?: number | 'new' | '>#10';
  }>;
  peakDay?: {
    date: string;
    totalEvents: number;
  };
  peakTime?: {
    hour: number;
    avgEvents: number;
  };
  lastWeekPeakDay?: {
    date: string;
    totalEvents: number;
  };
  lastWeekPeakTime?: {
    hour: number;
    avgEvents: number;
  };
  /**
   * Counter-log events grouped by `metadata.source` (web/cli/desktop/mcp/api/agent/system)
   * for the current period. Drives the "Usage by Source" line in the daily/
   * weekly report. Empty when no events carry `metadata.source` yet (pre-
   * instrumentation history).
   */
  usageBySource?: Array<{ _id: CompletionSource; count: number }>;
  hasData?: boolean;
}
