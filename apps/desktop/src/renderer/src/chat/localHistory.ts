import { useCallback, useEffect, useState } from 'react';
import type { ChatSessionMode } from '@shared/chat';
import type { LocalMessageSearchResult } from '@shared/history';
import { LOCAL_HOST_ID } from '@shared/hostBridge';
import { hostClient } from '../host/HostClient';
import { hostChat, type HostChat } from '../host/hostChat';

export const LOCAL_HISTORY_CHANGED = 'local-history-changed';

export type MessageSearchState = Awaited<ReturnType<HostChat['messageSearch']>>;
export type IndexingProgress = { done: number; total: number };

type SearchState = {
  key: string;
  messages: LocalMessageSearchResult[];
  pages: LocalMessageSearchResult[];
  error: { reason: string } | null;
};

const NO_RESULTS: LocalMessageSearchResult[] = [];

/**
 * The sidebar's search of this computer's index for one chat mode, plus the message-search
 * preference and backfill progress the sidebar reports beside the results.
 */
export function useLocalHistory(query: string, mode: ChatSessionMode) {
  const needle = query.trim();
  const key = `${mode}\n${needle}`;
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<SearchState | null>(null);
  const [messageSearch, setMessageSearchState] = useState<MessageSearchState | null>(null);
  const [messageSearchError, setMessageSearchError] = useState<string | null>(null);
  const [indexing, setIndexing] = useState<IndexingProgress | null>(null);
  const retry = useCallback(() => setRevision(current => current + 1), []);

  useEffect(() => {
    let cancelled = false;
    hostChat.messageSearch().then(
      next => !cancelled && setMessageSearchState(next),
      () => undefined
    );
    window.addEventListener(LOCAL_HISTORY_CHANGED, retry);
    const unsubscribers = [
      hostClient.onNotification('history/changed', (_params, hostId) => {
        if (hostId === LOCAL_HOST_ID) retry();
      }),
      hostClient.onNotification('history/messageSearchChanged', (params, hostId) => {
        if (hostId !== LOCAL_HOST_ID) return;
        setMessageSearchState(params.state);
        if (!params.state.enabled) setIndexing(null);
        retry();
      }),
      hostClient.onNotification('history/indexing', (params, hostId) => {
        if (hostId !== LOCAL_HOST_ID) return;
        setIndexing(params.done < params.total ? params : null);
        if (params.done >= params.total) retry();
      }),
    ];
    return () => {
      cancelled = true;
      window.removeEventListener(LOCAL_HISTORY_CHANGED, retry);
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }, [retry]);

  useEffect(() => {
    if (!needle) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      hostChat.searchMessages(needle, mode).then(
        ({ messages, pages }) => {
          if (!cancelled) setState({ key, messages, pages, error: null });
        },
        (error: unknown) => {
          if (cancelled) return;
          const reason = error instanceof Error ? error.message : String(error);
          setState({ key, messages: [], pages: [], error: { reason } });
        }
      );
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [needle, mode, key, revision]);

  const current = needle && state?.key === key ? state : null;
  const setMessageSearch = useCallback(async (change: { enabled?: boolean; nudgeDismissed?: true }) => {
    setMessageSearchError(null);
    try {
      setMessageSearchState(await hostChat.setMessageSearch(change));
    } catch (error) {
      setMessageSearchError(
        `Could not change message search. ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }, []);
  return {
    messages: current?.messages ?? NO_RESULTS,
    pages: current?.pages ?? NO_RESULTS,
    error: current?.error ?? null,
    /** False while the debounce or the request for this query is still out, and after it failed. */
    settled: Boolean(current && !current.error),
    retry,
    indexing,
    messageSearch,
    setMessageSearch,
    messageSearchError,
  };
}
