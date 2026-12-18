/**
 * GET /api/v1/published-pages/comments - the comments across every page the caller owns, with each
 * page's identity and open-comment count. A static sibling of [public_id], like uploads: public ids
 * are hex, so no page is shadowed.
 */

import { listPublishedPageCommentInboxContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { listCommentInbox } from '@server/services/publish/commentInbox';
import { toCommentResource } from '@server/publish/publishedPageSubresources';
import { decodeTimeIdCursor, encodeTimeIdCursor } from '@server/utils/cursorPagination';

const CURSOR_SCOPE = 'v1.published-page-comment-inbox';

export default nextRouteForContract(listPublishedPageCommentInboxContract, {
  exemptReadsFromDailyRateLimit: true,
  rateLimit: perUserRateLimit('GET /api/v1/published-pages/comments'),
}).get(async (req, res) => {
  const { limit, cursor, status, since } = req.validatedQuery;
  const after = cursor === undefined ? undefined : decodeTimeIdCursor(cursor, CURSOR_SCOPE);
  const { items, hasMore } = await listCommentInbox({
    userId: String(req.user.id),
    status,
    since: since === undefined ? undefined : new Date(since),
    page: { limit, after },
  });
  const last = items[items.length - 1]?.comment;
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({
    data: items.map(({ comment, page }) => ({
      ...toCommentResource(comment),
      page: {
        public_id: page.publicId,
        title: page.title,
        url: page.url,
        open_comment_count: page.openCommentCount,
        sha256_index: page.sha256Index,
      },
    })),
    next_cursor:
      hasMore && last ? encodeTimeIdCursor(CURSOR_SCOPE, { at: new Date(last.updatedAt), id: last.id }) : null,
  });
});

export const config = {
  api: {
    externalResolver: true,
  },
};
