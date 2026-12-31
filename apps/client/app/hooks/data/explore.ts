import { useCallback } from 'react';
import {
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import { api } from '@/app/contexts/ApiContext';
import {
  EXPLORE_AUDIENCE_CHANGED,
  type ExploreAddablePagesResponse,
  type ExploreAddPagesRequest,
} from '@bike4mind/common';
import type {
  ExploreItem,
  ExplorePublicPublisher,
  ExplorePublicResponse,
  ExplorePublisher,
  ExploreReactionCounts,
  ExploreReactionType,
  ExploreResponse,
} from '@bike4mind/common';
import { DEFAULT_EXPLORE_PERIOD, type ExploreListSearch } from '@client/app/components/explore/exploreSearch';

export const EXPLORE_PAGE_SIZE = 24;
/** How many of the team's pages the section on Discover asks for. */
export const EXPLORE_SHELF_SIZE = 4;
/** Today's top pages, on Discover's stage. */
export const EXPLORE_STAGE_SIZE = 4;
/** Enough to fill eight cards once the pages already on the stage are left out. */
const EXPLORE_POPULAR_FETCH_SIZE = 12;
const EXPLORE_KEY = 'explore';
const EXPLORE_PUBLIC_KEY = 'explore-public';
const ADDABLE_COUNT_KEY = ['explore-addable-count'];
const ADDABLE_PAGES_KEY = ['explore-addable-pages'];

/** Query string for GET /api/explore. Defaults are sent explicitly so the cache key and request agree. */
export function buildExploreParams(
  search: ExploreListSearch,
  skip: number,
  limit = EXPLORE_PAGE_SIZE
): URLSearchParams {
  const params = new URLSearchParams({
    tab: search.tab,
    period: search.period ?? DEFAULT_EXPLORE_PERIOD,
    limit: String(limit),
    skip: String(skip),
  });
  if (search.lens) params.set('lens', search.lens);
  if (search.tag) params.set('tag', search.tag);
  if (search.q) params.set('q', search.q);
  return params;
}

// The public list carries no account ids. An empty one offers no profile to open.
const publicPublisher = (publisher: ExplorePublicPublisher): ExplorePublisher => ({ ...publisher, id: '' });

/** The public list in the signed-in shape, so the same cards draw both. A visitor owns and reacted to nothing. */
export function fromPublicResponse({ items, nextSkip, rail }: ExplorePublicResponse): ExploreResponse {
  return {
    items: items.map(item => ({
      ...item,
      publisher: publicPublisher(item.publisher),
      myReactions: [],
      isOwn: false,
    })),
    nextSkip,
    rail: rail && {
      ...rail,
      creators: rail.creators.map(creator => ({ ...creator, publisher: publicPublisher(creator.publisher) })),
    },
  };
}

function hasErrorCode(error: unknown, status: number, code: string): boolean {
  if (!isAxiosError(error) || error.response?.status !== status) return false;
  return (error.response.data as { code?: unknown } | undefined)?.code === code;
}

/** The server answered that Explore is switched off for this caller, as opposed to failing. */
export function isExploreClosedError(error: unknown): boolean {
  return hasErrorCode(error, 403, 'FEATURE_DISABLED');
}

/** An add was refused because Explore now shows pages to other people than the dialog said. */
export function isAudienceChangedError(error: unknown): boolean {
  return hasErrorCode(error, 409, EXPLORE_AUDIENCE_CHANGED);
}

export type ExploreList = 'signed-in' | 'public';

async function fetchExplorePage(
  client: QueryClient,
  list: ExploreList,
  params: URLSearchParams
): Promise<ExploreResponse> {
  if (list === 'public') {
    return fromPublicResponse((await api.get<ExplorePublicResponse>(`/api/explore/public?${params}`)).data);
  }
  const { data } = await api.get<ExploreResponse>(`/api/explore?${params}`);
  if (data.addableCount !== undefined) client.setQueryData<number>(ADDABLE_COUNT_KEY, data.addableCount);
  return data;
}

/** Whether the server listed only organizations this browser knows the viewer belongs to. */
const isKnownTeamPage = (page: ExploreResponse, teamIds: readonly string[]): boolean =>
  !!page.teamIds?.length && page.teamIds.every(id => teamIds.includes(id));

/**
 * True when every page of a team list is for these organizations. The server reads them from the session, so
 * an answer can be for others, or none, while the browser still has an old account or an old list.
 */
export function isTeamAnswer({ pages }: InfiniteData<ExploreResponse>, teamIds: readonly string[]): boolean {
  return pages.every(page => isKnownTeamPage(page, teamIds));
}

/** A page of the teams' list. An answer for other organizations is emptied, and the viewer's own are read again. */
async function fetchTeamPage(
  client: QueryClient,
  teamIds: readonly string[],
  params: URLSearchParams
): Promise<ExploreResponse> {
  const page = await fetchExplorePage(client, 'signed-in', params);
  if (isKnownTeamPage(page, teamIds)) return page;
  void client.invalidateQueries({ queryKey: ['identify'] });
  void client.invalidateQueries({ queryKey: ['organizations', 'user'] });
  return { items: [], nextSkip: null, teamIds: page.teamIds };
}

/**
 * Explore's pages, one infinite query per filter. Only the first page carries the rail. `teamIds` are the
 * viewer's organizations while the Your team tab is open; they key the cache and are never sent.
 */
export function useExplorePages(search: ExploreListSearch, list: ExploreList, teamIds?: readonly string[]) {
  const { tab, period, lens, tag, q } = search;
  const teamKey = teamIds?.join();
  return useInfiniteQuery({
    queryKey: [list === 'public' ? EXPLORE_PUBLIC_KEY : EXPLORE_KEY, { tab, period, lens, tag, q, teamKey }],
    initialPageParam: 0,
    queryFn: ({ client, pageParam }) => {
      const params = buildExploreParams(search, pageParam);
      return teamIds ? fetchTeamPage(client, teamIds, params) : fetchExplorePage(client, list, params);
    },
    getNextPageParam: lastPage => lastPage.nextSkip ?? undefined,
    // The last results stay up while a filter loads, but never across teams or between a team and the public.
    placeholderData: (previous, previousQuery) =>
      (previousQuery?.queryKey[1] as { teamKey?: string } | undefined)?.teamKey === teamKey ? previous : undefined,
    // A failed page is retried only by the user ("Try again" / "Load more"), never in a loop.
    retry: false,
  });
}

function useExploreSection(search: ExploreListSearch, limit: number, list: ExploreList) {
  return useInfiniteQuery({
    queryKey: [list === 'public' ? EXPLORE_PUBLIC_KEY : EXPLORE_KEY, { ...search, limit }],
    initialPageParam: 0,
    queryFn: ({ client, pageParam }) => fetchExplorePage(client, list, buildExploreParams(search, pageParam, limit)),
    getNextPageParam: () => undefined,
    retry: false,
  });
}

/** Today's top pages. Infinite, like every Explore list, so reactions reach it. */
export function useExploreStage(list: ExploreList) {
  return useExploreSection({ tab: 'trending', period: 'day' }, EXPLORE_STAGE_SIZE, list);
}

/** This week's top pages, with the creators behind them in the first page's rail. */
export function useExplorePopular(list: ExploreList) {
  return useExploreSection({ tab: 'trending', period: 'week' }, EXPLORE_POPULAR_FETCH_SIZE, list);
}

/** The teams' newest pages for the section on Discover. Infinite, like every Explore list, so reactions reach it. */
export function useExploreTeamShelf(teamIds: readonly string[]) {
  return useInfiniteQuery({
    queryKey: [EXPLORE_KEY, { tab: 'team', teamKey: teamIds.join(), limit: EXPLORE_SHELF_SIZE }],
    initialPageParam: 0,
    queryFn: ({ client, pageParam }) =>
      fetchTeamPage(client, teamIds, buildExploreParams({ tab: 'team' }, pageParam, EXPLORE_SHELF_SIZE)),
    getNextPageParam: () => undefined,
    retry: false,
  });
}

export type ToggleReactionInput = { type: ExploreReactionType; on: boolean };
type ReactionState = { reactionCounts: ExploreReactionCounts; myReactions: ExploreReactionType[] };
type ExplorePages = InfiniteData<ExploreResponse>;

export const REACTION_FAILED_MESSAGE = "Couldn't save your reaction. Try again.";

function toggled(item: ReactionState, type: ExploreReactionType, on: boolean): ReactionState {
  const had = item.myReactions.includes(type);
  if (had === on) return { reactionCounts: item.reactionCounts, myReactions: item.myReactions };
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

const reactionMutationKey = (publicId: string) => ['explore-reaction', publicId];

/**
 * Per client, the reaction state the server last confirmed for each page that has toggles in flight.
 * A failed toggle is undone by replaying the still-pending toggles onto it, never by inverting the
 * cache, which may hold an earlier toggle that has also failed.
 */
const confirmedReactions = new WeakMap<QueryClient, Map<string, ReactionState>>();

function confirmedFor(queryClient: QueryClient) {
  let confirmed = confirmedReactions.get(queryClient);
  if (!confirmed) {
    confirmed = new Map();
    confirmedReactions.set(queryClient, confirmed);
  }
  return confirmed;
}

function findCachedReactions(queryClient: QueryClient, publicId: string): ReactionState | undefined {
  for (const [, pages] of queryClient.getQueriesData<ExplorePages>({ queryKey: [EXPLORE_KEY] })) {
    const found = pages?.pages.flatMap(page => page.items).find(item => item.publicId === publicId);
    if (found) return { reactionCounts: found.reactionCounts, myReactions: found.myReactions };
  }
  return undefined;
}

type ToggleContext = { token: symbol };

/**
 * Give (`on`) or take back a reaction on one page. Every cached Explore list shows it at once; a failure
 * undoes just that toggle and says so. Requests for one page run in order (the mutation scope), so a
 * slow PUT can never land after the DELETE that followed it. The last answer replaces the guess,
 * without a refetch that would reorder the list.
 */
export function useToggleReaction(publicId: string) {
  const queryClient = useQueryClient();
  const mutationKey = reactionMutationKey(publicId);
  const patchAll = (patch: (item: ExploreItem) => ReactionState) =>
    queryClient.setQueriesData<ExplorePages>({ queryKey: [EXPLORE_KEY] }, pages => patchItem(pages, publicId, patch));

  return useMutation({
    mutationKey,
    scope: { id: `explore-reaction:${publicId}` },
    mutationFn: async ({ type, on }: ToggleReactionInput) => {
      const path = `/api/publish/artifacts/${encodeURIComponent(publicId)}/reactions/${type}`;
      const response = on ? await api.put<ReactionState>(path) : await api.delete<ReactionState>(path);
      return response.data;
    },
    // No cancelQueries: it would also cancel a next-page fetch, and the answer is written back anyway.
    onMutate: ({ type, on }): ToggleContext => {
      const confirmed = confirmedFor(queryClient);
      // Nothing else in flight: the cache is what the server last said.
      if (!confirmed.has(publicId)) {
        const current = findCachedReactions(queryClient, publicId);
        if (current) confirmed.set(publicId, current);
      }
      patchAll(item => toggled(item, type, on));
      return { token: Symbol(publicId) };
    },
    onError: (_error, _input, context) => {
      const confirmed = confirmedFor(queryClient);
      const base = confirmed.get(publicId);
      // Still-pending toggles, in the order they were made, minus the one that just failed.
      const pending = queryClient
        .getMutationCache()
        .findAll({ mutationKey, status: 'pending' })
        .filter(mutation => (mutation.state.context as ToggleContext | undefined)?.token !== context?.token)
        .map(mutation => mutation.state.variables as ToggleReactionInput);
      if (base) {
        const intended = pending.reduce((state, { type, on }) => toggled(state, type, on), base);
        patchAll(() => intended);
      }
      if (pending.length === 0) confirmed.delete(publicId);
      toast.error(REACTION_FAILED_MESSAGE);
    },
    onSuccess: state => {
      const confirmed = confirmedFor(queryClient);
      const answer = { reactionCounts: state.reactionCounts, myReactions: state.myReactions };
      // A later toggle on this page is still queued: its own answer will be the final word.
      if (queryClient.isMutating({ mutationKey }) > 1) {
        confirmed.set(publicId, answer);
        return;
      }
      confirmed.delete(publicId);
      patchAll(() => answer);
    },
  });
}

export const SHOWN_TO_EVERYONE_MESSAGE = 'Now shown to everyone';
export const AUDIENCE_FAILED_MESSAGE = "Couldn't update Explore. Try again.";

/** Shows every page the caller listed for signed-in people to everyone. */
export function useShowMyPagesToEveryone() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      await api.post('/api/explore/audience');
    },
    onSuccess: () => {
      queryClient.setQueriesData<ExplorePages>(
        { queryKey: [EXPLORE_KEY] },
        pages => pages && { ...pages, pages: pages.pages.map(page => ({ ...page, membersOnlyCount: 0 })) }
      );
      void queryClient.invalidateQueries({ queryKey: ['artifact-library'] });
      toast.success(SHOWN_TO_EVERYONE_MESSAGE);
    },
    onError: () => {
      toast.error(AUDIENCE_FAILED_MESSAGE);
    },
  });
}

/**
 * How many of the caller's own pages they could add to Explore. Every signed-in list's first page brings the
 * latest figure, so this never sends a request of its own. 0 until one has arrived.
 */
export function useAddablePagesCount(): number {
  const { data } = useQuery<number>({ queryKey: ADDABLE_COUNT_KEY, queryFn: skipToken });
  return data ?? 0;
}

/** The caller's pages that could be added, and who would see them. Read afresh each time the picker opens. */
export function useAddablePages() {
  return useQuery({
    queryKey: ADDABLE_PAGES_KEY,
    queryFn: async ({ signal }) =>
      (await api.get<ExploreAddablePagesResponse>('/api/explore/my-pages', { signal })).data,
    gcTime: 0,
    retry: false,
    // The list and the audience must not change under someone who is choosing.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/** For a page published outside the picker: it may be in Explore now, or be one that could be added. */
export function useInvalidateExplorePages() {
  const queryClient = useQueryClient();
  return useCallback(() => void queryClient.invalidateQueries({ queryKey: [EXPLORE_KEY] }), [queryClient]);
}

/** Lists the picked pages in Explore, for the audience the owner was told. Resolves to how many were added. */
export function useAddPagesToExplore() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: ExploreAddPagesRequest) =>
      (await api.post<{ count: number }>('/api/explore/my-pages', input)).data.count,
    onSuccess: added => {
      queryClient.setQueryData<number>(ADDABLE_COUNT_KEY, count => count && Math.max(0, count - added));
      // Even when nothing was added: the pages stopped being addable, so the count shown is out of date.
      void queryClient.invalidateQueries({ queryKey: [EXPLORE_KEY] });
      void queryClient.invalidateQueries({ queryKey: ['artifact-library'] });
    },
  });
}
