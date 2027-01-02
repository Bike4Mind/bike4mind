import type { QueryClient } from '@tanstack/react-query';
import { isListingOnly } from '@client/app/utils/listingOnlyFile';
import { fabFileKeys } from './fabFileKeys';

/**
 * Drops the cached attachments of a notebook the user can no longer open. Files they can open
 * without it stay. Call once the user has left, or the page refetches them.
 */
export const forgetNotebookFiles = (queryClient: QueryClient, sessionId: string) => {
  queryClient.removeQueries({ queryKey: fabFileKeys.ownBySession(sessionId), exact: true });
  // Per-message lists do not say which notebook they belong to. Other notebooks just refetch theirs.
  queryClient.removeQueries({ queryKey: fabFileKeys.questAll });
  queryClient.removeQueries({
    queryKey: fabFileKeys.all,
    predicate: query => isListingOnly(query.state.data as object | undefined),
  });
};
