import type { QueryObserverResult } from '@tanstack/react-query';

/**
 * True while a query has failed and holds no data, including while a retry of it is in flight. A refetch
 * without data sets the query back to `pending` and clears `error`, so `isError` alone flips false for the
 * length of the retry; `errorUpdateCount` survives it.
 */
export const hasFailedWithoutData = (query: Pick<QueryObserverResult, 'data' | 'errorUpdateCount'>): boolean =>
  query.data === undefined && query.errorUpdateCount > 0;
