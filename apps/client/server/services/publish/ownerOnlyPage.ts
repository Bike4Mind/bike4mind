import { PublishServiceError } from './publishServiceError';

export const PAGE_OWNER_ONLY_ERROR_CODE = 'page_owner_only';

/**
 * Refuses a change that could let someone besides the owner open a page marked `ownerOnly`. Every service that
 * can widen an existing page's access (a share link, or its visibility, gate or scope) calls this; reads, deletes
 * and link revokes do not. A no-op for an unmarked page, or for an address that holds no page yet.
 */
export function assertNotOwnerOnly(page: { ownerOnly?: boolean | null } | null | undefined): void {
  if (!page?.ownerOnly) return;
  throw new PublishServiceError(400, 'This page is private to its owner and cannot be shared.', {
    errorCode: PAGE_OWNER_ONLY_ERROR_CODE,
    // Read by toLegacyErrorBody, which leaves the code out of the body without it.
    legacyCode: PAGE_OWNER_ONLY_ERROR_CODE,
  });
}
