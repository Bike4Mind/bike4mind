import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';
import type { AnalyticsByCountry, AnalyticsByCountryQuery } from '@client/app/utils/analyticsByCountry';

export const analyticsByCountryQueryKey = (query: AnalyticsByCountryQuery) =>
  ['admin', 'analytics', 'by-country', query] as const;

/** Reads nightly rollup rows only, so it can stay fresh for 5 minutes like the overview. */
export function useAnalyticsByCountry(query: AnalyticsByCountryQuery, enabled = true) {
  return useQuery({
    queryKey: analyticsByCountryQueryKey(query),
    queryFn: async () => (await api.get<AnalyticsByCountry>('/api/admin/analytics/by-country', { params: query })).data,
    enabled,
    staleTime: 5 * 60 * 1000,
    placeholderData: keepPreviousData,
  });
}
