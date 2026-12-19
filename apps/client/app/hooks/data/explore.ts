import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import { toast } from 'sonner';
import { api } from '@/app/contexts/ApiContext';
import type { ExploreItem, ExploreReactionCounts, ExploreReactionType, ExploreResponse } from '@bike4mind/common';
import {
  DEFAULT_EXPLORE_PERIOD,
  DEFAULT_EXPLORE_TAB,
  type ExploreSearch,
} from '@client/app/components/explore/exploreSearch';

export const EXPLORE_PAGE_SIZE = 24;
const EXPLORE_KEY = 'explore';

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
    queryKey: [EXPLORE_KEY, { tab, period, lens, tag, q }],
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

export type ToggleReactionInput = { publicId: string; type: ExploreReactionType; on: boolean };
type ReactionState = { reactionCounts: ExploreReactionCounts; myReactions: ExploreReactionType[] };
type ExplorePages = InfiniteData<ExploreResponse>;

export const REACTION_FAILED_MESSAGE = "Couldn't save your reaction. Try again.";

function toggled(item: ExploreItem, type: ExploreReactionType, on: boolean): ReactionState {
  const had = item.myReactions.includes(type);
  if (had === on) return item;
  const delta = on ? 1 : -1;
  return {
    reactionCounts: { ...item.reactionCounts, [type]: Math.max(0, item.reactionCounts[type] + delta) },
    myReactions: on ? [...item.myReactions, type] : item.myReactions.filter(mine => mine !== type),
  };
}

function patchItem(pages: ExplorePages | undefined, publicId: string, patch: (item: ExploreItem) => ReactionState) {
  if (!pages) return pages;
  return {
    ...pages,
    pages: pages.pages.map(page => ({
      ...page,
      items: page.items.map(item => (item.publicId === publicId ? { ...item, ...patch(item) } : item)),
    })),
  };
}

/**
 * Give (`on`) or take back a reaction. Every cached Explore list shows it at once; a failure restores
 * them and says so. The server's answer replaces the guess, without a refetch that would reorder the list.
 */
export function useToggleReaction() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ publicId, type, on }: ToggleReactionInput) => {
      const path = `/api/publish/artifacts/${encodeURIComponent(publicId)}/reactions/${type}`;
      const response = on ? await api.put<ReactionState>(path) : await api.delete<ReactionState>(path);
      return response.data;
    },
    onMutate: async ({ publicId, type, on }) => {
      await queryClient.cancelQueries({ queryKey: [EXPLORE_KEY] });
      const snapshot = queryClient.getQueriesData<ExplorePages>({ queryKey: [EXPLORE_KEY] });
      queryClient.setQueriesData<ExplorePages>({ queryKey: [EXPLORE_KEY] }, pages =>
        patchItem(pages, publicId, item => toggled(item, type, on))
      );
      return { snapshot };
    },
    onError: (_error, _input, context) => {
      context?.snapshot.forEach(([key, pages]) => queryClient.setQueryData(key, pages));
      toast.error(REACTION_FAILED_MESSAGE);
    },
    onSuccess: (state, { publicId }) => {
      queryClient.setQueriesData<ExplorePages>({ queryKey: [EXPLORE_KEY] }, pages =>
        patchItem(pages, publicId, () => ({ reactionCounts: state.reactionCounts, myReactions: state.myReactions }))
      );
    },
  });
}
