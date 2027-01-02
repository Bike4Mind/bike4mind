import {
  cloneSession,
  deleteSessionFromServer,
  bulkDeleteSessionsFromServer,
  generateNewSession,
  generateSessionSummary,
  generateSessionTags,
  getChatMessages,
  getFavoriteSessions,
  getSessionByIdFromServer,
  getSessionsFromServer,
  getSharedSessionsFromServer,
  updateSessionToServer,
  moveSessionToSurface,
} from '@client/app/utils/sessionsAPICalls';
import { markDeleting, releaseDeletedLater, unmarkDeleting } from '@client/app/hooks/data/deletingSessions';
import type { SessionUpdatePayload } from '@client/app/utils/sessionsAPICalls';
import {
  hashKey,
  InfiniteData,
  QueryClient,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useUser } from '@client/app/contexts/UserContext';
import { toast } from 'sonner';
import {
  IChatHistoryItem,
  IChatHistoryItemDocument,
  ISessionDocument,
  ISessionFavoriteItem,
  FavoriteDocumentType,
  SessionListFilters,
  normalizeSurfaceId,
  isTemporarySession,
} from '@bike4mind/common';
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useSessions, useWorkBenchFiles } from '@client/app/contexts/SessionsContext';
import { api } from '@client/app/contexts/ApiContext';
import { useSearch } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { updateAllQueryData, useSubscribeCollection } from '@client/app/utils/react-query';
import { useLLM } from '@client/app/contexts/LLMContext';
import { useJobStatus } from '@client/app/hooks/useJobStatus';
import useSessionLayout from '@client/app/hooks/useSessionLayout';
import { isOptimisticId } from '@client/app/utils/llm';
import { formatSessionTitle, hasOnlyLowSignalPrompts } from '@client/app/utils/sessionTitle';
import { visibleReplyForExport } from '@bike4mind/server-utils/shared/replyUtils';
import { getInsufficientCreditsMessage } from '@client/app/utils/error';
import { useSendToDataLakeStore } from '@client/app/stores/useSendToDataLakeStore';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';

export function useDeleteAllSessions(options: { onSuccess?: () => void } = {}) {
  const queryClient = useQueryClient();
  const { onSuccess } = options;

  return useMutation({
    mutationFn: async () => {
      await api.delete('/api/sessions');
      return null;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['sessions'] });
      queryClient.invalidateQueries({ queryKey: ['activities'] });

      if (onSuccess) onSuccess();
    },
    onError: error => {
      console.error(error);
      toast.error('Failed to delete notebooks');
    },
  });
}

/** Number of notebooks the caller owns: the same set DELETE /api/sessions removes. */
export function useOwnSessionCount() {
  return useQuery({
    // Deliberately NOT under ['sessions']: updateAllQueryData walks every ['sessions', ...] entry
    // and assumes a list shape, so a cached number there throws on the next session write.
    // gcTime 0 so each open of the confirm refetches instead of showing a stale count.
    queryKey: ['own-session-count'],
    queryFn: async () => (await api.get<{ count: number }>('/api/sessions/count')).data.count,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
}

export const OWN_SESSIONS_LIMIT = 20;
/**
 * Query-key suffix for server-side list filters: empty when none is set, so the default list keeps
 * its existing key (other code reads and writes it by that exact shape).
 */
const listFiltersKey = (filters?: SessionListFilters) => (filters ? [filters] : []);

/**
 * True when a session satisfies every filter in `filters` (or `filters` is undefined, i.e. the
 * unfiltered list). Must stay in lockstep with the server's sessionListFilterQuery
 * (packages/database/src/models/auth/SessionModel.ts) - a session with no recorded origin
 * predates the field and counts as 'web' on both sides. See updateSessionsQueryData below for
 * why this exists: it is not a request-shaping helper, it gates a *local cache* write.
 *
 * Assumes origin is immutable and imageCount only increases (true for both as of this writing -
 * see SessionTypes.ts / recordGeneratedImages.ts), so a session already cached under a filter
 * never needs to be *removed* for having stopped matching it. If either becomes mutable in the
 * other direction, updateSessionsQueryData must also gate the update-path, not just the create-path.
 */
export function sessionMatchesListFilters(
  session: Pick<ISessionDocument, 'imageCount' | 'origin'>,
  filters: SessionListFilters | undefined
): boolean {
  if (!filters) return true;
  const channel = session.origin?.channel ?? 'web';
  if (filters.hasImages !== undefined && (session.imageCount ?? 0) > 0 !== filters.hasImages) return false;
  if (filters.origin !== undefined && channel !== filters.origin) return false;
  if (filters.excludeOrigin !== undefined && channel === filters.excludeOrigin) return false;
  return true;
}

/** The SessionListFilters fragment of a `['sessions', 'own'|'shared', ...]` queryKey, if any - see
 *  listFiltersKey. Filters are the only plain-object element either key shape ever carries. */
const filtersFromQueryKey = (queryKey: readonly unknown[]): SessionListFilters | undefined =>
  queryKey.find((part): part is SessionListFilters => typeof part === 'object' && part !== null);

/**
 * True unless `queryKey` is a `['sessions', 'own', search, surface, ...]` list scoped to a different
 * surface than the session's ('' = the main list). Mirrors the surface scoping in the server's
 * ownSessionListQuery (packages/database/src/models/auth/SessionModel.ts). Other key shapes carry
 * no surface slot.
 */
const sessionMatchesKeySurface = (queryKey: readonly unknown[], session: Pick<ISessionDocument, 'surface'>) => {
  if (queryKey[1] !== 'own') return true;
  const slot = typeof queryKey[3] === 'string' ? queryKey[3] : undefined;
  return normalizeSurfaceId(slot) === normalizeSurfaceId(session.surface);
};

/**
 * True when `queryKey` is a `['sessions', 'own'|'shared', search, ...]` list fetched with a search
 * term. Such a cache holds the server's search results; the client cannot tell whether a session
 * matches the server-side search, so a write must not splice one in (e.g. the open notebook's
 * realtime update landing in a no-match search and hiding the sidebar's empty state).
 */
const keyHasActiveSearch = (queryKey: readonly unknown[]) =>
  (queryKey[1] === 'own' || queryKey[1] === 'shared') && typeof queryKey[2] === 'string' && queryKey[2] !== '';

/**
 * updateAllQueryData scoped to the 'sessions' collection, with sessionMatchesListFilters,
 * sessionMatchesKeySurface and keyHasActiveSearch checked before the create-path insert. Every
 * create-capable 'sessions' cache write (create, rename, the `session.created` realtime fan-out, clone/fork/snip, ...) should
 * go through this instead of calling updateAllQueryData directly: without the filter check, a
 * session that doesn't match a given cached list's Content/Origin filter (sidenavFilters.ts) would
 * still get spliced into that list's first page the moment any write touches it - silently undoing
 * the filter the user chose (e.g. an API-created session appearing while viewing "Hide API").
 * Likewise a product-surface session must not land in the main list, nor a main-list session in a
 * surface list. Routing every create-capable write through this one gate means a future call site
 * can't reintroduce that gap by omission; a caller that only updates already-cached entries passes
 * no keysAllowedToCreate and may use updateAllQueryData directly.
 */
export function updateSessionsQueryData(
  queryClient: QueryClient,
  type: 'write' | 'delete',
  session: ISessionDocument,
  keysAllowedToCreate: Array<string[]> = [['sessions', 'own']]
) {
  updateAllQueryData(queryClient, 'sessions', type, session, {
    keysAllowedToCreate,
    // A temporary chat never appears in a list (the server's list read excludes it too).
    canCreateAt: (queryKey, data) =>
      !isTemporarySession(data) &&
      !keyHasActiveSearch(queryKey) &&
      sessionMatchesKeySurface(queryKey, data) &&
      sessionMatchesListFilters(data, filtersFromQueryKey(queryKey)),
  });
}

export function useGetOwnSessions(search: string = '', surface?: string, filters?: SessionListFilters) {
  const { currentUser } = useUser();
  const queryClient = useQueryClient();
  const queryKey = ['sessions', 'own', search, surface ?? '', ...listFiltersKey(filters)];

  return useInfiniteQuery({
    queryKey,
    initialPageParam: { page: 1 } as { page: number; cursor?: string },
    queryFn: async params => {
      const { page = 1, cursor } = params.pageParam || {};
      const result = await getSessionsFromServer(search, {
        pagination: {
          page,
          limit: OWN_SESSIONS_LIMIT,
        },
        cursor,
        surface,
        filters,
      });

      result.data.forEach(session => {
        queryClient.setQueryData(['sessions', session.id], () => session);
      });
      return result;
    },
    enabled: !!currentUser,
    getNextPageParam: (lastPage, _allPages, { page }) => {
      if (lastPage.hasMore) {
        // The keyset cursor keeps a deep page as cheap as the first; `page` is the offset fallback.
        return {
          page: page + 1,
          ...(lastPage.nextCursor ? { cursor: lastPage.nextCursor } : {}),
        };
      }
      return undefined;
    },
    // On remount, trim cached pages to page 1 (so we don't re-render stale
    // deep-paginated data) and return false so the mount itself doesn't trigger a
    // refetch. This replaces the removeQueries effect in CombinedNotebooks, which
    // evicted the in-flight query on cold mount and caused a duplicate fetch.
    // Mirrors useGetSharedSessions. The initial cold fetch (no cached data) still
    // runs once - refetchOnMount only governs refetch of EXISTING data.
    refetchOnMount: () => {
      queryClient.setQueryData<InfiniteData<{ data: ISessionDocument[]; hasMore: boolean }>>(queryKey, data => {
        if (!data) {
          return;
        }
        return {
          pages: data.pages.slice(0, 1),
          pageParams: data.pageParams.slice(0, 1),
        };
      });
      return false;
    },
    // Keep the sidebar list cached briefly so it doesn't refetch on every
    // remount (route change, sibling consumer mount). Mutations still call
    // invalidateQueries({ queryKey: ['sessions', 'own'] }), which refetches regardless of staleTime.
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

export function useGetSharedSessions(search?: string, filters?: SessionListFilters) {
  const queryClient = useQueryClient();
  const { currentUser } = useUser();
  const queryKey = ['sessions', 'shared', search, ...listFiltersKey(filters)];

  // Set true to use mock data for shared-notebooks UI testing
  const USE_MOCK_SHARED_NOTEBOOKS = false;

  return useInfiniteQuery({
    queryKey,
    initialPageParam: { page: 1 },
    queryFn: async params => {
      const { page = 1 } = params.pageParam || {};

      if (USE_MOCK_SHARED_NOTEBOOKS && process.env.NODE_ENV === 'development') {
        const { getMockSharedSessionsResponse } = await import('@client/app/mocks/sharedNotebooks');
        const mockResult = getMockSharedSessionsResponse(search || '', page, 10, currentUser?.id || '');

        // Simulate network delay
        await new Promise(resolve => setTimeout(resolve, 300));

        mockResult.data.forEach(session => {
          queryClient.setQueryData(['sessions', session.id], session);
        });

        return mockResult;
      }

      const result = await getSharedSessionsFromServer(search, {
        pagination: {
          page,
          limit: 10,
        },
        filters,
      });

      result.data.forEach(session => {
        queryClient.setQueryData(['sessions', session.id], session);
      });

      return result;
    },
    refetchOnMount: () => {
      queryClient.setQueryData<InfiniteData<{ data: ISessionDocument[]; hasMore: boolean }>>(queryKey, data => {
        if (!data) {
          return;
        }

        return {
          pages: data.pages.slice(0, 1),
          pageParams: data.pageParams.slice(0, 1),
        };
      });

      return false;
    },
    enabled: !!currentUser,
    getNextPageParam: (lastPage, _allPages, { page }) => {
      if (lastPage.hasMore) {
        return {
          page: page + 1,
        };
      }
    },
    // Same as useGetOwnSessions - cache briefly to stop double-fetch on
    // remount. Shared-list mutations call invalidateQueries({ queryKey: ['sessions', 'shared'] }) explicitly.
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

export function useGetSessionQuests(sessionId: string | null) {
  const pendingOptimisticId = useSessionLayout(s => s.pendingOptimisticId);
  // Suppress the network request while the session is in the optimistic
  // pre-navigation window, or if the ID is still an optimistic placeholder -
  // hitting the server with a client-only ID would 500.
  //
  // Critically, we keep the queryKey scoped to the actual `sessionId`, NOT a
  // remapped `null`. `createOptimisticQuest` (utils/llm.ts) writes the user's
  // prompt + any `**Error:** ...` reply into `['quests', 'session', <tmpId>]`;
  // if we re-keyed to `null` here the component would read from a different
  // bucket and the optimistic content (including send-error replies) would
  // never surface in the chat.
  const isOptimistic = isOptimisticId(sessionId) || (!!pendingOptimisticId && sessionId === pendingOptimisticId);

  return useInfiniteQuery({
    queryKey: ['quests', 'session', sessionId],
    initialPageParam: { page: 1 },
    queryFn: async ({ pageParam }) => {
      const { page } = pageParam;
      return getChatMessages(sessionId!, {
        pagination: {
          page,
          limit: 10,
        },
        sort: 'desc',
      });
    },
    getNextPageParam: (lastPage, _allPages, { page }) => {
      if (lastPage.hasMore) {
        return {
          page: page + 1,
        };
      }
      return undefined;
    },
    enabled: !!sessionId && !isOptimistic,
    staleTime: 1000 * 60 * 5, // 5 minutes
  });
}

/**
 * Whether the session's cached prompts are all low-signal, so the server will not auto-name it
 * yet. Reads the quest cache only (the send path and the open chat fill it) and never fetches;
 * false while nothing is cached, so an unknown notebook keeps the "Naming chat..." label.
 */
export function useSessionHasOnlyLowSignalPrompts(sessionId: string, enabled: boolean): boolean {
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => ['quests', 'session', sessionId], [sessionId]);
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!enabled) return () => {};
      const queryHash = hashKey(queryKey);
      return queryClient.getQueryCache().subscribe(event => {
        if (event.query.queryHash === queryHash) onChange();
      });
    },
    [enabled, queryClient, queryKey]
  );
  const pages = useSyncExternalStore(subscribe, () =>
    enabled ? queryClient.getQueryData<InfiniteData<{ data: IChatHistoryItemDocument[] }>>(queryKey) : undefined
  );
  return useMemo(() => hasOnlyLowSignalPrompts(pages?.pages.flatMap(page => page.data) ?? []), [pages]);
}

export function useGetSession(sessionId: string | null) {
  return useQuery({
    queryKey: ['sessions', sessionId],
    enabled: !!sessionId && !isOptimisticId(sessionId),
    queryFn: () => getSessionByIdFromServer(sessionId!),
    staleTime: 1000 * 60 * 30, // 30 minutes
  });
}

export async function getOrFetchSession(queryClient: QueryClient, sessionId: string): Promise<ISessionDocument> {
  // Optimistic IDs are client-generated and won't resolve on the server.
  // Read from cache only - useSendMessage seeds the synthetic session there
  // before navigation, and the session.created WS handler later migrates it
  // to the real id. Throwing here surfaces the (unexpected) cache miss to the
  // caller as a typed error instead of a 404.
  if (isOptimisticId(sessionId)) {
    const cached = queryClient.getQueryData<ISessionDocument>(['sessions', sessionId]);
    if (cached) return cached;
    throw new Error(`No cached session for optimistic id ${sessionId}`);
  }
  return queryClient.ensureQueryData({
    queryKey: ['sessions', sessionId],
    queryFn: () => getSessionByIdFromServer(sessionId),
    staleTime: 1000 * 60 * 30,
  });
}

/**
 * Fetch multiple sessions by their IDs in parallel.
 * Used by semantic search to load sessions that may not be in the paginated list.
 */
export function useGetSessionsByIds(sessionIds: string[] | null) {
  const queries = useQueries({
    queries: (sessionIds ?? []).map(id => ({
      queryKey: ['sessions', id],
      queryFn: () => getSessionByIdFromServer(id),
      staleTime: 1000 * 60 * 30, // 30 minutes
      enabled: !!id,
    })),
  });

  // Combine results - filter out failed/loading queries
  const sessions = queries.filter(q => q.isSuccess && q.data).map(q => q.data as ISessionDocument);

  const isLoading = queries.some(q => q.isLoading);
  const isError = queries.some(q => q.isError);

  return { sessions, isLoading, isError };
}

export function useDeleteSession(successCallback?: (sessionId: string) => void) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      markDeleting([id]);
      // OPTIMISTIC UPDATE
      const session = queryClient.getQueryData<ISessionDocument>(['sessions', id]);
      if (session) {
        updateSessionsQueryData(queryClient, 'delete', session);
      }

      const { newLastNotebookId } = await deleteSessionFromServer(id);

      return {
        deletedNotebookId: id,
        newLastNotebookId,
      };
    },
    onError: (e, id) => {
      unmarkDeleting([id]);
      console.log(e);
      toast.error('Failed to delete session');
    },
    onSuccess: async ({ deletedNotebookId }) => {
      releaseDeletedLater([deletedNotebookId]);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['sessions', 'own'] }),
        queryClient.invalidateQueries({ queryKey: ['sessions', 'shared'] }),
        queryClient.invalidateQueries({ queryKey: ['sessions', 'favorites'] }),
        queryClient.invalidateQueries({ queryKey: ['sessions', 'projects'] }),
        queryClient.invalidateQueries({ queryKey: ['favorites', deletedNotebookId, FavoriteDocumentType.Sessions] }),
        queryClient.invalidateQueries({ queryKey: ['quests', 'session', deletedNotebookId] }),
        queryClient.invalidateQueries({ queryKey: ['activities'] }),
      ]);
      toast.success('Successfully deleted session');
      successCallback?.(deletedNotebookId);
    },
  });
}

export function useDeleteSessions() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (sessionIds: string[]) => {
      markDeleting(sessionIds);
      // OPTIMISTIC UPDATE - remove all sessions from cache immediately
      for (const sessionId of sessionIds) {
        const session = queryClient.getQueryData<ISessionDocument>(['sessions', sessionId]);
        if (session) {
          updateSessionsQueryData(queryClient, 'delete', session);
        }
      }

      // Single API call for bulk delete
      const { deletedCount, newLastNotebookId } = await bulkDeleteSessionsFromServer(sessionIds);

      return {
        deletedCount,
        newLastNotebookId,
        deletedNotebookId: sessionIds[sessionIds.length - 1], // Last deleted session ID for navigation compatibility
      };
    },
    onError: (e, sessionIds) => {
      unmarkDeleting(sessionIds);
      console.log(e);
      toast.error('Failed to delete sessions');
    },
    onSuccess: async ({ deletedCount }, sessionIds) => {
      releaseDeletedLater(sessionIds);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['sessions', 'own'] }),
        queryClient.invalidateQueries({ queryKey: ['sessions', 'shared'] }),
        queryClient.invalidateQueries({ queryKey: ['sessions', 'favorites'] }),
        queryClient.invalidateQueries({ queryKey: ['sessions', 'projects'] }),
        queryClient.invalidateQueries({ queryKey: ['activities'] }),
      ]);
      toast.success(`Successfully deleted ${deletedCount} notebook${deletedCount > 1 ? 's' : ''}`);
    },
  });
}

export function useGetFavoriteSessions() {
  return useQuery<ISessionFavoriteItem[]>({
    queryKey: ['sessions', 'favorites', 'list'],
    queryFn: () => getFavoriteSessions(),
    refetchOnWindowFocus: false,
    staleTime: 1000 * 60 * 5, // 5 minutes
  });
}

/**
 * TODO: temporary - move favorite toggling to the server instead of updateSession.
 */
export function useToggleFavoriteSession(sessionId: string) {
  const queryClient = useQueryClient();
  const { data: favoriteSessions = [] } = useGetFavoriteSessions();
  const isFavorite = useMemo(
    () => favoriteSessions.some(favSession => favSession.id === sessionId),
    [favoriteSessions, sessionId]
  );

  return useMutation({
    mutationKey: ['sessions', 'favorite', sessionId],
    mutationFn: async () => {
      try {
        if (isFavorite) {
          await api.delete<ISessionDocument>(`/api/sessions/${sessionId}/favorite`);
        } else {
          await api.post<ISessionDocument>(`/api/sessions/${sessionId}/favorite`);
        }
      } catch (error) {
        console.error('Error toggling favorite:', error);
        throw error;
      }
    },
    onSuccess: () => {
      const session = queryClient.getQueryData<ISessionDocument>(['sessions', sessionId]);
      const sessionName = formatSessionTitle(session?.name);

      // Invalidate the useCheckFavorite cache to trigger refetch
      queryClient.invalidateQueries({ queryKey: ['favorites', sessionId, FavoriteDocumentType.Sessions] });

      // Also invalidate the sessions favorites list if it exists
      queryClient.invalidateQueries({ queryKey: ['sessions', 'favorites'] });

      if (isFavorite) {
        toast.success(`Removed "${sessionName}" from favorites`);
      } else {
        toast.success(`Added "${sessionName}" to favorites`);
      }
    },
    onError: () => {
      const session = queryClient.getQueryData<ISessionDocument>(['sessions', sessionId]);
      const sessionName = formatSessionTitle(session?.name);
      toast.error(`Failed to update favorites for "${sessionName}"`);
    },
  });
}

/**
 * A session write. Partial because the server only reads the fields its schema
 * declares; `propagateToProjects` is a write OPTION rather than session state, and
 * controls whether new knowledgeIds also fan out to the containing projects.
 */
export type UpdateSessionInput = SessionUpdatePayload & { id: string; propagateToProjects?: boolean };

const attachmentWrites = new Map<string, { inFlight: number; overlapped: boolean }>();

/**
 * Overlapping attachment writes can answer out of order, and the last answer is what stays cached, so
 * the last of them to settle resolves with a fresh read instead of its own possibly older snapshot.
 */
async function writeSession(session: UpdateSessionInput): Promise<ISessionDocument> {
  if (!session.knowledgeIdsMode) return updateSessionToServer(session);

  const writes = attachmentWrites.get(session.id) ?? { inFlight: 0, overlapped: false };
  attachmentWrites.set(session.id, writes);
  writes.inFlight += 1;
  if (writes.inFlight > 1) writes.overlapped = true;

  let result: ISessionDocument;
  try {
    result = await updateSessionToServer(session);
  } finally {
    writes.inFlight -= 1;
    if (writes.inFlight === 0) attachmentWrites.delete(session.id);
  }
  if (writes.inFlight > 0 || !writes.overlapped) return result;
  // The write itself succeeded, so a failed re-read must not report it as failed.
  return getSessionByIdFromServer(session.id).catch(() => result);
}

export function useUpdateSession(callback?: { onSuccess?: (session: ISessionDocument) => void }) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (session: UpdateSessionInput) => {
      const result = await writeSession(session);

      updateSessionsQueryData(queryClient, 'write', result);
      return result;
    },
    onSuccess: callback?.onSuccess,
  });
}

/** A session id clones in place; `targetSurface` (null = the main list) clones into another workspace. */
export type CloneSessionInput = string | { sessionId: string; targetSurface?: string | null };

export const useCloneSession = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: CloneSessionInput) => {
      const { sessionId, targetSurface } = typeof input === 'string' ? { sessionId: input } : input;
      const result = await cloneSession(sessionId, targetSurface);
      updateSessionsQueryData(queryClient, 'write', result);
      return result;
    },
    onSuccess: result => {
      toast.success(`Successfully clone session ${formatSessionTitle(result.name)}`);
    },
    onError: () => {
      toast.error('Could not clone this notebook. Please try again.');
    },
  });
};

export const useDownloadSession = () => {
  return useMutation({
    mutationFn: async (session: ISessionDocument) => {
      const quests = await getChatMessages(session.id, { all: true });

      const title = formatSessionTitle(session.name);
      let dataString = title + '\n\n';
      quests.data.forEach((quest: IChatHistoryItem) => {
        dataString += 'User:' + quest.prompt + '\n';
        const reply = visibleReplyForExport(quest);
        if (reply) {
          dataString += 'AI:' + reply + '\n';
        }
        dataString += '\n';
      });
      const blob = new Blob([dataString], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.setAttribute('href', url);
      link.setAttribute('download', `${title}.txt`);
      link.click();
    },
    onSuccess: (_, session) => {
      toast.success(`Downloaded "${formatSessionTitle(session.name)}" successfully`);
    },
    onError: (_, session) => {
      toast.error(`Failed to download "${formatSessionTitle(session.name)}"`);
    },
  });
};

/**
 * Build a filesystem/S3-safe filename base from a session name.
 * formatSessionTitle trims, strips wrapping quotes, and clamps length, but leaves
 * path separators and reserved characters (/ \ : * ? " < > |) that surprise downstream
 * S3 key handling - e.g. a session named `Bug: /api/foo broke?` -> `Bug- -api-foo broke-`.
 * Falls back to "session" if nothing printable survives.
 */
const sanitizeFilenameBase = (name: string): string =>
  formatSessionTitle(name)
    .replace(/[/\\:*?"<>|]/g, '-')
    .trim() || 'session';

/**
 * Groom a session's full conversation into a markdown document.
 * Shared by "Copy as Markdown" and "Send to Data Lake" so both produce identical output.
 */
const buildSessionMarkdown = (session: ISessionDocument, quests: IChatHistoryItem[]): string => {
  let markdown = `# ${formatSessionTitle(session.name)}\n\n`;
  quests.forEach((quest: IChatHistoryItem) => {
    markdown += `**User:** ${quest.prompt}\n\n`;
    const reply = visibleReplyForExport(quest);
    if (reply) {
      markdown += `**AI:** ${reply}\n\n`;
    }
    markdown += '---\n\n';
  });
  return markdown;
};

/**
 * Copy a session's conversation to the clipboard as markdown.
 */
export const useCopySessionAsMarkdown = () => {
  return useMutation({
    mutationFn: async (session: ISessionDocument) => {
      const quests = await getChatMessages(session.id, { all: true });
      const markdown = buildSessionMarkdown(session, quests.data);
      await navigator.clipboard.writeText(markdown);
      return markdown;
    },
    onSuccess: (_, session) => {
      toast.success(`Copied "${formatSessionTitle(session.name)}" to clipboard as markdown`);
    },
    onError: (_, session) => {
      toast.error(`Failed to copy "${formatSessionTitle(session.name)}" to clipboard`);
    },
  });
};

/**
 * Hook to send a whole session's conversation to a Data Lake.
 * Grooms the full session to markdown, then opens the app-level SendToDataLakeModal
 * (singleton in ProviderBundle) via the shared store - mirrors the reply-level send
 * in MessageContent.tsx, but for the entire session.
 */
export const useSendSessionToDataLake = () => {
  const openSendToDataLake = useSendToDataLakeStore(s => s.open);
  return useMutation({
    mutationFn: async (session: ISessionDocument) => {
      const quests = await getChatMessages(session.id, { all: true });
      const markdown = buildSessionMarkdown(session, quests.data);
      const filename = sanitizeFilenameBase(session.name);
      openSendToDataLake({
        content: markdown,
        fileName: `${filename}.md`,
        mimeType: 'text/markdown',
        sourceLabel: 'session',
      });
      return markdown;
    },
    onError: (_, session) => {
      toast.error(`Failed to prepare "${formatSessionTitle(session.name)}" for Data Lake`);
    },
  });
};

type LiveQuestPlacement = 'loaded' | 'create' | 'refetch' | 'skip';

/** Where a live write belongs relative to the loaded quest pages (newest first). */
export function placeLiveQuest(
  cached: { pages?: Array<{ data?: IChatHistoryItemDocument[]; hasMore?: boolean } | undefined> } | undefined,
  quest: IChatHistoryItemDocument
): LiveQuestPlacement {
  const rows: Array<IChatHistoryItemDocument & { _optimistic?: boolean }> =
    cached?.pages?.flatMap(page => (Array.isArray(page?.data) ? page.data : [])) ?? [];
  if (rows.some(row => row.id === quest.id)) return 'loaded';

  const time = new Date(quest.timestamp).getTime();
  if (quest.deletedAt || !Number.isFinite(time)) return 'skip';

  // Optimistic rows carry client-clock timestamps.
  const loadedTimes = rows
    .filter(row => !row._optimistic)
    .map(row => new Date(row.timestamp).getTime())
    .filter(Number.isFinite);
  if (!loadedTimes.length || time >= Math.max(...loadedTimes)) return 'create';
  if (time >= Math.min(...loadedTimes)) return 'refetch';
  // With no older page left to load, paging can never bring this row in.
  return cached?.pages?.at(-1)?.hasMore === false ? 'refetch' : 'skip';
}

export const useSubscribeToSessionQuests = (sessionId?: string, isStreaming?: boolean) => {
  const queryClient = useQueryClient();
  const callback = useCallback(
    (type: string, data: IChatHistoryItemDocument) => {
      // PERFORMANCE FIX: Skip updates during active streaming to prevent double pipeline conflict
      if (isStreaming) {
        console.log(
          `🚫 [STREAMING] Skipping collection subscription update during active streaming for quest ${data.id}`
        );
        return;
      }

      const operation = type === 'delete' ? type : 'write';
      const sessionKey = ['quests', 'session', data.sessionId];
      const placementAt = (queryKey: readonly unknown[]) =>
        placeLiveQuest(
          queryClient.getQueryData<InfiniteData<{ data?: IChatHistoryItemDocument[]; hasMore?: boolean }>>(queryKey),
          data
        );
      const outOfOrderKeys =
        operation === 'write'
          ? queryClient
              .getQueryCache()
              .findAll({ queryKey: sessionKey })
              .map(query => query.queryKey)
              .filter(queryKey => placementAt(queryKey) === 'refetch')
          : [];

      updateAllQueryData(queryClient, 'quests', operation, data, {
        keysAllowedToCreate: [sessionKey],
        canCreateAt: queryKey => placementAt(queryKey) === 'create',
      });
      // After the write: setQueryData would clear the invalidated flag.
      outOfOrderKeys.forEach(queryKey => void queryClient.invalidateQueries({ queryKey, exact: true }));
    },
    [queryClient, isStreaming]
  );

  useSubscribeCollection(
    'quests',
    // PERFORMANCE FIX: Disable subscription entirely during streaming to prevent conflicts
    useMemo(() => (sessionId && !isStreaming ? { sessionId } : null), [sessionId, isStreaming]),
    callback,
    {
      fetchInitialData: false,
    }
  );
};

export const useSubscribeToSession = (sessionId?: string) => {
  const queryClient = useQueryClient();
  const prevSessionRef = useRef<ISessionDocument | null>(null);
  const { endJob, isJobRunning } = useJobStatus();

  // Initialize prevSessionRef with cached session data
  useEffect(() => {
    const cachedSession = queryClient.getQueryData<ISessionDocument>(['sessions', sessionId]);
    if (cachedSession && !prevSessionRef.current) {
      prevSessionRef.current = cachedSession;
    }
  }, [queryClient, sessionId]);

  const callback = useCallback(
    (type: string, val: ISessionDocument) => {
      const prevSession = prevSessionRef.current;

      // Detect job completion by comparing changes, so we only act once data is available
      if (prevSession && type !== 'delete' && val.id === prevSession.id) {
        // Check if summary was just added/updated
        const summaryJustCompleted =
          (!prevSession.summary && val.summary) || (prevSession.summaryAt !== val.summaryAt && val.summary);

        // Check if tags were just added/updated (only trigger on increases, not decreases)
        const tagsJustCompleted =
          (!prevSession.tags?.length && val.tags?.length) ||
          (prevSession.tags?.length && val.tags?.length && val.tags.length > prevSession.tags.length);

        // Clear job status when data is actually available and show success toast
        if (summaryJustCompleted && isJobRunning(val.id, 'summarize')) {
          endJob(val.id, 'summarize');
          toast.success(`Finished summarizing "${formatSessionTitle(val.name)}"`);
        }

        if (tagsJustCompleted && isJobRunning(val.id, 'generateTags')) {
          endJob(val.id, 'generateTags');
          toast.success(`Finished generating tags for "${formatSessionTitle(val.name)}"`);
        }
      }

      // Store current session for next comparison
      if (type !== 'delete') {
        prevSessionRef.current = { ...val };
      } else {
        prevSessionRef.current = null;
      }

      updateSessionsQueryData(queryClient, type === 'delete' ? 'delete' : 'write', val);
    },
    [queryClient, endJob, isJobRunning]
  );

  const query = useMemo(() => (sessionId && !isOptimisticId(sessionId) ? { _id: sessionId } : null), [sessionId]);

  useSubscribeCollection('sessionmodels', query, callback);
};
export const useSummarizeSession = () => {
  const queryClient = useQueryClient();
  const { startJob, endJob } = useJobStatus();

  return useMutation({
    mutationFn: async (sessionId: string) => {
      // Start tracking the job globally
      startJob(sessionId, 'summarize');

      const result = await generateSessionSummary(sessionId);
      return result;
    },
    // Announced on acceptance, not on click. A credit refusal is now an ordinary outcome of this
    // request, and an optimistic toast would tell the user it started and then immediately
    // contradict itself with the refusal.
    onSuccess: (_, sessionId) => {
      const session = queryClient.getQueryData<ISessionDocument>(['sessions', sessionId]);
      toast.success(`Started summarizing "${formatSessionTitle(session?.name)}"`);
    },
    onError: (error, sessionId) => {
      const session = queryClient.getQueryData<ISessionDocument>(['sessions', sessionId]);
      const sessionName = formatSessionTitle(session?.name);

      // Clear the job status on error
      endJob(sessionId, 'summarize');
      // A credit refusal names the balance and the remediation; the generic message would
      // send the user hunting for a bug that isn't there.
      toast.error(getInsufficientCreditsMessage(error) ?? `Failed to start summarizing "${sessionName}"`);
    },
  });
};

export const useUpdateSessionTags = () => {
  const queryClient = useQueryClient();
  const { startJob, endJob } = useJobStatus();

  return useMutation({
    mutationFn: async (sessionId: string) => {
      // Start tracking the job globally
      startJob(sessionId, 'generateTags');

      const result = await generateSessionTags(sessionId);
      return result;
    },
    // Announced on acceptance, not on click - see useSummarizeSession.
    onSuccess: (_, sessionId) => {
      const session = queryClient.getQueryData<ISessionDocument>(['sessions', sessionId]);
      toast.success(`Started generating tags for "${formatSessionTitle(session?.name)}"`);
    },
    onError: (error, sessionId) => {
      const session = queryClient.getQueryData<ISessionDocument>(['sessions', sessionId]);
      const sessionName = formatSessionTitle(session?.name);

      // Clear the job status on error
      endJob(sessionId, 'generateTags');
      toast.error(getInsufficientCreditsMessage(error) ?? `Failed to start generating tags for "${sessionName}"`);
    },
  });
};

export const useCreateNewSession = (callbacks?: {
  onSuccess?: (session: ISessionDocument) => void;
  onError?: (err: Error) => void;
}) => {
  const queryClient = useQueryClient();
  const workBenchFiles = useWorkBenchFiles('');
  const { workBenchAgents = [] } = useSessions();
  const { t } = useTranslation();
  const { projectId } = useSearch({ strict: false }) as { projectId?: string };
  const model = useLLM(s => s.model);

  return useMutation({
    mutationFn: async () => {
      const newSessionName: string = `New ${t('llm.session')}`;
      const projectIdParam = projectId as string;
      // Roll dice and attach-file on /new create the session here, so they honor the switch too.
      const retentionMode = useTemporaryChat.getState().enabled ? 'temporary' : undefined;
      const newSession = await generateNewSession(
        newSessionName,
        workBenchFiles.map(file => file.id),
        workBenchAgents.map(agent => agent.id),
        projectIdParam,
        model,
        useUser.getState().currentUser?.organizationId ?? undefined,
        { retentionMode }
      );

      return newSession;
    },
    onSuccess: session => {
      useTemporaryChat.getState().reset();
      updateSessionsQueryData(queryClient, 'write', session);
      if (projectId) {
        queryClient.invalidateQueries({ queryKey: ['sessions', 'projects', projectId] });
        queryClient.invalidateQueries({ queryKey: ['projects', projectId] });
        queryClient.invalidateQueries({ queryKey: ['activities'] });
      }
      callbacks?.onSuccess?.(session);
    },
    onError: callbacks?.onError,
  });
};

export const useForkSession = () => {
  const queryClient = useQueryClient();
  return useMutation({
    // `targetSurface` omitted = the fork stays in the source's workspace; null = the main notebook list.
    mutationFn: (params: { sessionId: string; messageId: string; targetSurface?: string | null }) => {
      const { sessionId, messageId, targetSurface } = params;
      const result = api
        .post<ISessionDocument>(
          `/api/sessions/${sessionId}/chat/${messageId}/fork`,
          targetSurface === undefined ? undefined : { targetSurface }
        )
        .then(data => data?.data);
      return result;
    },
    onSuccess: result => {
      updateSessionsQueryData(queryClient, 'write', result);
      toast.success('Session forked successfully');
    },
    onError: () => {
      toast.error('Failed to fork session');
    },
  });
};

/** Moves a session the caller owns into another workspace and refreshes every session list. */
export const useMoveSession = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ sessionId, targetSurface }: { sessionId: string; targetSurface: string | null }) =>
      moveSessionToSurface(sessionId, targetSurface),
    onSuccess: result => {
      queryClient.setQueryData(['sessions', result.id], result);
      // The lists are filtered by surface server-side, so a moved session must be re-placed by refetch.
      queryClient.invalidateQueries({ queryKey: ['sessions', 'own'] });
      queryClient.invalidateQueries({ queryKey: ['sessions', 'shared'] });
      queryClient.invalidateQueries({ queryKey: ['sessions', 'favorites'] });
      queryClient.invalidateQueries({ queryKey: ['sessions', 'projects'] });
      toast.success(`Moved ${formatSessionTitle(result.name)}`);
    },
    onError: () => {
      toast.error('Failed to move notebook');
    },
  });
};

export const useSnipSession = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (params: { sessionId: string; messageId: string }) => {
      const { sessionId, messageId } = params;
      const result = api
        .post<ISessionDocument>(`/api/sessions/${sessionId}/chat/${messageId}/snip`)
        .then(data => data.data);

      return result;
    },
    onSuccess: result => {
      updateSessionsQueryData(queryClient, 'write', result);
      toast.success('Session snipped successfully');
    },
    onError: () => {
      toast.error('Failed to snip session');
    },
  });
};

export const useGetProjectSessions = (projectId: string) => {
  const queryClient = useQueryClient();

  return useQuery({
    queryKey: ['sessions', 'projects', projectId],
    queryFn: async () => {
      try {
        const response = await api.get<ISessionDocument[]>(`/api/projects/${projectId}/sessions`);

        response.data.forEach(session => {
          queryClient.setQueryData(['sessions', session.id], () => session);
        });

        return response.data;
      } catch (e) {
        return [];
      }
    },
    staleTime: 1000 * 60 * 5, // 5 minutes
    refetchOnWindowFocus: false,
  });
};

export const useAutoRenameSession = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (sessionId: string) => {
      const result = await api.post<ISessionDocument>(`/api/sessions/${sessionId}/auto-rename`).then(data => data.data);
      return result;
    },
    onSuccess: result => {
      updateSessionsQueryData(queryClient, 'write', result, [
        ['sessions', 'own'],
        ['sessions', 'projects'],
      ]);
      toast.success('Notebook renamed successfully');
    },
    onError: () => {
      toast.error('Failed to rename notebook');
    },
  });
};

export const useCurrentSession = () => {
  const { currentSessionId } = useSessions();
  return useGetSession(currentSessionId);
};

/**
 * Hook to export a session to Excel format (.xlsx)
 */
export const useExportSessionToExcel = () => {
  return useMutation({
    mutationFn: async (session: ISessionDocument) => {
      const { toExportableSession, sessionToExcel, getSessionExportFilename } =
        await import('@client/app/utils/sessionExport');
      const quests = await getChatMessages(session.id, { all: true });
      const exportable = toExportableSession(session, quests.data);
      const filename = getSessionExportFilename(session.name);
      await sessionToExcel(exportable, filename);
    },
    onSuccess: (_, session) => {
      toast.success(`Exported "${formatSessionTitle(session.name)}" to Excel`);
    },
    onError: (_, session) => {
      toast.error(`Failed to export "${formatSessionTitle(session.name)}" to Excel`);
    },
  });
};

/**
 * Hook to export a session to Word format (.docx)
 */
export const useExportSessionToWord = () => {
  return useMutation({
    mutationFn: async (session: ISessionDocument) => {
      const { toExportableSession, sessionToDocx, getSessionExportFilename } =
        await import('@client/app/utils/sessionExport');
      const quests = await getChatMessages(session.id, { all: true });
      const exportable = toExportableSession(session, quests.data);
      const filename = getSessionExportFilename(session.name);
      await sessionToDocx(exportable, filename);
    },
    onSuccess: (_, session) => {
      toast.success(`Exported "${formatSessionTitle(session.name)}" to Word`);
    },
    onError: (_, session) => {
      toast.error(`Failed to export "${formatSessionTitle(session.name)}" to Word`);
    },
  });
};

/**
 * Hook to export a session to a self-contained, styled HTML document.
 * Renders the session's markdown through the shared markdown->HTML utility.
 */
export const useExportSessionToHtml = () => {
  return useMutation({
    mutationFn: async (session: ISessionDocument) => {
      const { toExportableSession, sessionToMarkdown, getSessionExportFilename } =
        await import('@client/app/utils/sessionExport');
      const { renderMarkdownToStyledHtml } = await import('@client/app/utils/markdownToStyledHtml');
      const { downloadFile } = await import('@client/app/components/common/DownloadMenu');
      const quests = await getChatMessages(session.id, { all: true });
      const exportable = toExportableSession(session, quests.data);
      const filename = getSessionExportFilename(session.name);
      // exportable.name is already formatSessionTitle-cleaned at the boundary;
      // use it so <title>/<h1> match the body heading on legacy raw-name sessions.
      const html = await renderMarkdownToStyledHtml(sessionToMarkdown(exportable), { title: exportable.name });
      downloadFile(html, `${filename}.html`, 'text/html');
    },
    onSuccess: (_, session) => {
      toast.success(`Exported "${formatSessionTitle(session.name)}" to HTML`);
    },
    onError: (_, session) => {
      toast.error(`Failed to export "${formatSessionTitle(session.name)}" to HTML`);
    },
  });
};
