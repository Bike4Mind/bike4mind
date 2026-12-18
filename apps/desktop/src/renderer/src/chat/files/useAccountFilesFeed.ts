import { useCallback, useEffect, useRef, useState } from 'react';
import type { AccountFile, AccountFilesApi, AccountFilesFailure } from '@shared/accountFiles';

interface Feed {
  files: AccountFile[];
  nextCursor: string | null;
  loading: boolean;
  failure: AccountFilesFailure | null;
  loaded: boolean;
  /** The search `files` were listed for. */
  search: string;
}

const EMPTY_FEED: Feed = { files: [], nextCursor: null, loading: true, failure: null, loaded: false, search: '' };

/** One paged, searchable listing of the account's files; shared by the Files place and pane. */
export function useAccountFilesFeed(api: AccountFilesApi | undefined, search: string, reloadKey: string) {
  const [feed, setFeed] = useState<Feed>(EMPTY_FEED);
  const request = useRef(0);

  const load = useCallback(
    async (cursor: string | null) => {
      const token = ++request.current;
      setFeed(current => ({ ...current, loading: true }));
      const result = api
        ? await api.list({ ...(cursor ? { cursor } : {}), ...(search ? { search } : {}) })
        : ({ ok: false, reason: 'failed' } as const);
      if (token !== request.current) return;
      setFeed(current =>
        result.ok
          ? {
              files: cursor ? [...current.files, ...result.files] : result.files,
              nextCursor: result.nextCursor,
              loading: false,
              failure: null,
              loaded: true,
              search,
            }
          : current.search === search || cursor
            ? { ...current, loading: false, failure: result.reason, loaded: true }
            : { ...EMPTY_FEED, loading: false, failure: result.reason, loaded: true, search }
      );
    },
    [api, search]
  );

  useEffect(() => {
    void load(null);
  }, [load, reloadKey]);

  const latest = useRef(feed);
  latest.current = feed;
  const loadMore = useCallback(() => {
    const { loading, nextCursor } = latest.current;
    if (!loading && nextCursor) void load(nextCursor);
  }, [load]);

  return { feed, setFeed, loadMore };
}
