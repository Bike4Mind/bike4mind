import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';
import type { ExploreUsage } from '@client/app/utils/analyticsExplore';
import type { AnalyticsOverviewQuery } from '@client/app/utils/analyticsOverview';

// Explore has no signups measure, so the Signups toggle would refetch identical numbers.
const exploreParamsOf = ({ range, from, to, compare, accounts }: AnalyticsOverviewQuery) => ({
  range,
  from,
  to,
  compare,
  accounts,
});

/** Computed live from the event log, so it loads and fails separately from the rollup-backed overview. */
export function useAnalyticsExplore(query: AnalyticsOverviewQuery, enabled = true) {
  const params = exploreParamsOf(query);
  return useQuery({
    queryKey: ['admin', 'analytics', 'explore', params] as const,
    queryFn: async () => (await api.get<ExploreUsage>('/api/admin/analytics/explore', { params })).data,
    enabled,
    staleTime: 5 * 60 * 1000,
    placeholderData: keepPreviousData,
  });
}
