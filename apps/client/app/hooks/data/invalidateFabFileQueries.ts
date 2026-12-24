import type { QueryClient } from '@tanstack/react-query';
import { fabFileKeys } from './fabFileKeys';

export function invalidateFabFileQueries(
  queryClient: QueryClient,
  queryKey: typeof fabFileKeys.searchAll | typeof fabFileKeys.own | typeof fabFileKeys.all = fabFileKeys.searchAll
): Promise<void> {
  // Invalidation alone can reuse the first request of a list if it started before the write.
  const listKey = queryKey === fabFileKeys.all ? fabFileKeys.searchAll : queryKey;
  void queryClient.cancelQueries({ queryKey: listKey });
  return queryClient.invalidateQueries({ queryKey });
}
