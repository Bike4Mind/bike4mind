import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { api } from '@/app/contexts/ApiContext';
import type { ExploreResponse } from '@bike4mind/common';
import {
  DEFAULT_EXPLORE_PERIOD,
  DEFAULT_EXPLORE_TAB,
  type ExploreSearch,
} from '@client/app/components/explore/exploreSearch';

export const EXPLORE_PAGE_SIZE = 24;

/** Query string for GET /api/explore. Defaults are sent explicitly so the cache key and request agree. */
export function buildExploreParams(search: ExploreSearch, skip: number): URLSearchParams {
  const params = new URLSearchParams({
    tab: search.tab ?? DEFAULT_EXPLORE_TAB,
    period: search.period ?? DEFAULT_EXPLORE_PERIOD,
    limit: String(EXPLORE_PAGE_SIZE),
    skip: String(skip),
  });
  if (search.lens) params.set('lens', search.lens);
  if (search.tag) params.set('tag', search.tag);
  if (search.q) params.set('q', search.q);
  return params;
}

/** Explore's pages, one infinite query per filter. Only the first page carries the rail. */
export function useExplorePages(search: ExploreSearch) {
  const { tab, period, lens, tag, q } = search;
  return useInfiniteQuery({
    queryKey: ['explore', { tab, period, lens, tag, q }],
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      const response = await api.get<ExploreResponse>(`/api/explore?${buildExploreParams(search, pageParam)}`);
      return response.data;
    },
    getNextPageParam: lastPage => lastPage.nextSkip ?? undefined,
    placeholderData: keepPreviousData,
    // A failed page is retried only by the user ("Try again" / "Load more"), never in a loop.
    retry: false,
  });
}
