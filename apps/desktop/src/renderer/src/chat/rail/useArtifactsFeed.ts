import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ChatArtifactAccessLevel,
  ChatArtifactCounts,
  ChatArtifactFacets,
  ChatArtifactLiveStatus,
  ChatArtifactLibrary,
  ChatArtifactListQuery,
  ChatArtifactSortBy,
  ChatArtifactSummary,
  ChatArtifactView,
} from '@shared/chat';
import type { ArtifactOriginFilter } from '../artifactLibrary';

export const ARTIFACTS_PAGE_SIZE = 50;

/** The slice of the chat bridge the place reads through, so tests hand in a fake. */
export type ArtifactsApi = Pick<
  typeof window.b4m.chat,
  | 'listArtifacts'
  | 'artifactCounts'
  | 'readArtifact'
  | 'listArtifactVersions'
  | 'readArtifactVersion'
  | 'readArtifactThumbnail'
  | 'publishArtifact'
  | 'readArtifactPublishState'
  | 'renameArtifact'
  | 'setArtifactAccess'
  | 'deleteArtifact'
  | 'unpublishArtifact'
  | 'downloadArtifact'
  | 'onArtifactPublishProgress'
>;

export interface ArtifactsQuery {
  search: string;
  /** Empty is every type; several match any of them. */
  types: readonly string[];
  origin: ArtifactOriginFilter;
  /** Null is "All". */
  liveStatus: ChatArtifactLiveStatus | null;
  /** Empty is any access; several match any of them. */
  access: readonly ChatArtifactAccessLevel[];
  sortBy: ChatArtifactSortBy;
}

export interface ArtifactsFeed {
  items: ChatArtifactSummary[];
  total: number;
  hasMore: boolean;
  loading: boolean;
  /** True until the first page of the current query has answered. */
  initial: boolean;
  error: string | null;
  /** Status and Access counts for the query as asked (those two filters excluded); null until they arrive. */
  facets: ChatArtifactFacets | null;
  loadMore: () => void;
  retry: () => void;
  /** Changes one row in place, ahead of the re-read an action triggers. */
  patchItem: (id: string, patch: Partial<ChatArtifactSummary>) => void;
}

/** A single pick goes as a plain value, as it did before multi-select. */
function oneOrMany<T>(values: readonly T[]): T | T[] {
  return values.length === 1 ? values[0] : [...values];
}

function toListQuery(query: ArtifactsQuery, offset: number): ChatArtifactListQuery {
  const search = query.search.trim();
  return {
    offset,
    limit: ARTIFACTS_PAGE_SIZE,
    sortBy: query.sortBy,
    sortOrder: query.sortBy === 'title' || query.sortBy === 'type' ? 'asc' : 'desc',
    ...(search ? { search } : {}),
    ...(query.types.length > 0 ? { type: oneOrMany(query.types) } : {}),
    ...(query.origin !== 'all' ? { origin: query.origin } : {}),
    ...(query.liveStatus ? { liveStatus: query.liveStatus } : {}),
    ...(query.access.length > 0 ? { access: oneOrMany(query.access) } : {}),
    // Counts do not change with the page, so only the first one asks for them.
    ...(offset === 0 ? { facets: true } : {}),
  };
}

const failure = (cause: unknown): ChatArtifactLibrary => ({
  artifacts: [],
  total: 0,
  hasMore: false,
  error: cause instanceof Error ? cause.message : 'Could not load your artifacts.',
});

/**
 * The place's paged list. A new query, account or reload drops every loaded page and starts at
 * offset 0; an answer for a query that has since changed is ignored.
 */
export function useArtifactsFeed(
  query: ArtifactsQuery,
  accountKey: string,
  reload: number,
  enabled: boolean,
  api: ArtifactsApi
): ArtifactsFeed {
  const [items, setItems] = useState<ChatArtifactSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [initial, setInitial] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [facets, setFacets] = useState<ChatArtifactFacets | null>(null);
  const generation = useRef(0);
  // The server offset of the next page; not items.length, since the Web fallback filters a page.
  const nextOffset = useRef(0);
  const { search, types, origin, liveStatus, access, sortBy } = query;
  const stableQuery = useMemo(
    () => ({ search, types, origin, liveStatus, access, sortBy }),
    [search, types, origin, liveStatus, access, sortBy]
  );

  const fetchPage = useCallback(
    async (offset: number) => {
      const requested = generation.current;
      setLoading(true);
      setError(null);
      const result = await api.listArtifacts(toListQuery(stableQuery, offset)).catch(failure);
      if (requested !== generation.current) return;
      setLoading(false);
      setInitial(false);
      if (result.error) {
        setError(result.error);
        return;
      }
      nextOffset.current = offset + ARTIFACTS_PAGE_SIZE;
      setItems(current => {
        if (offset === 0) return result.artifacts;
        const seen = new Set(current.map(item => item.id));
        return [...current, ...result.artifacts.filter(item => !seen.has(item.id))];
      });
      setTotal(result.total);
      setHasMore(result.hasMore);
      if (offset === 0) setFacets(result.facets ?? null);
    },
    [api, stableQuery]
  );

  useEffect(() => {
    generation.current += 1;
    nextOffset.current = 0;
    setItems([]);
    setTotal(0);
    setHasMore(false);
    setInitial(true);
    setError(null);
    setFacets(null);
    if (!enabled) {
      setLoading(false);
      return;
    }
    void fetchPage(0);
  }, [fetchPage, accountKey, reload, enabled]);

  const loadMore = useCallback(() => {
    if (loading || !hasMore) return;
    void fetchPage(nextOffset.current);
  }, [fetchPage, loading, hasMore]);

  const retry = useCallback(() => void fetchPage(nextOffset.current), [fetchPage]);

  const patchItem = useCallback(
    (id: string, patch: Partial<ChatArtifactSummary>) =>
      setItems(current => current.map(item => (item.id === id ? { ...item, ...patch } : item))),
    []
  );

  return { items, total, hasMore, loading, initial, error, facets, loadMore, retry, patchItem };
}

/** The origin and type counts for the sidebar, re-read with the list. Null until they arrive or when they fail. */
export function useArtifactCounts(
  accountKey: string,
  reload: number,
  enabled: boolean,
  api: Pick<ArtifactsApi, 'artifactCounts'>,
  origin: ArtifactOriginFilter = 'all'
): ChatArtifactCounts | null {
  const [counts, setCounts] = useState<ChatArtifactCounts | null>(null);
  useEffect(() => {
    setCounts(null);
    if (!enabled) return;
    let live = true;
    api.artifactCounts(origin === 'all' ? undefined : { origin }).then(
      result => live && setCounts(result.error ? null : result),
      () => live && setCounts(null)
    );
    return () => {
      live = false;
    };
  }, [api, accountKey, reload, enabled, origin]);
  return counts;
}

/** What one card knows about its body: in flight, here, or refused. Absent means never asked for. */
export type CardBody =
  { state: 'loading' } | { state: 'ready'; artifact: ChatArtifactView } | { state: 'error'; error: string };

/** Bodies fetched at once for thumbnails, so a fast scroll does not fire a whole page of reads. */
const MAX_THUMBNAIL_READS = 4;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'Could not load this artifact.';
}

/**
 * Bodies for the cards, fetched as each nears the viewport and never up front: the list route
 * returns documents without bodies, so drawing every thumbnail at once would pull every HTML file
 * the account owns across the wire. A queue rather than a read per card, so a card that scrolls
 * out again before its turn is dropped instead of fetched for nobody.
 *
 * `reset` (on a reload or account change) invalidates every body, since a web edit keeps the id.
 */
export function useArtifactBodies(api: Pick<ArtifactsApi, 'readArtifact'>) {
  const [bodies, setBodies] = useState<Readonly<Record<string, CardBody>>>({});
  // Mirror of `bodies` for the loader, which must stay referentially stable for memoized cards.
  const bodiesRef = useRef(bodies);

  const loader = useMemo(() => {
    const setBody = (id: string, body: CardBody) => {
      bodiesRef.current = { ...bodiesRef.current, [id]: body };
      setBodies(bodiesRef.current);
    };
    const queue: string[] = [];
    let generation = 0;
    let inFlight = 0;
    const start = (id: string) => {
      const requested = generation;
      inFlight += 1;
      setBody(id, { state: 'loading' });
      void api
        .readArtifact(id)
        .then(
          result => {
            if (requested !== generation) return;
            setBody(
              id,
              result.artifact
                ? { state: 'ready', artifact: result.artifact }
                : { state: 'error', error: result.error ?? 'Could not load this artifact.' }
            );
          },
          (cause: unknown) => {
            if (requested === generation) setBody(id, { state: 'error', error: describe(cause) });
          }
        )
        .finally(() => {
          inFlight -= 1;
          pump();
        });
    };
    const pump = () => {
      while (inFlight < MAX_THUMBNAIL_READS && queue.length > 0) {
        const next = queue.shift();
        if (next) start(next);
      }
    };
    const drop = (id: string) => {
      const at = queue.indexOf(id);
      if (at >= 0) queue.splice(at, 1);
    };
    return {
      // A failed thumbnail is not retried from scrolling; opening the card is the retry.
      near: (id: string, near: boolean) => {
        if (!near) return drop(id);
        if (bodiesRef.current[id] || queue.includes(id)) return;
        queue.push(id);
        pump();
      },
      // Opening skips the queue: the user is waiting on this one.
      now: (id: string) => {
        const state = bodiesRef.current[id]?.state;
        if (state === 'loading' || state === 'ready') return;
        drop(id);
        start(id);
      },
      reset: () => {
        generation += 1;
        queue.length = 0;
        bodiesRef.current = {};
        setBodies(bodiesRef.current);
      },
    };
  }, [api]);

  return { bodies, ...loader };
}
