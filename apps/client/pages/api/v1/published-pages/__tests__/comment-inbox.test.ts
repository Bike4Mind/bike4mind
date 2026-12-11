// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ListPublishedPageCommentInboxResponseSchema } from '@bike4mind/common';
import { callRoute, TEST_USER } from './routeMocks';

const mocks = vi.hoisted(() => ({ inbox: vi.fn() }));

vi.mock('@server/middlewares/defineNextRoute', async () => ({
  nextRouteForContract: (await import('./routeMocks')).nextRouteForContractMock(),
}));
vi.mock('@server/middlewares/perUserRateLimit', () => ({ perUserRateLimit: () => vi.fn() }));
vi.mock('@server/services/publish/commentInbox', () => ({ listCommentInbox: mocks.inbox }));

import inbox from '../comments';
import { encodeTimeIdCursor } from '@server/utils/cursorPagination';

const PAGE = {
  publicId: 'k3x9d2',
  title: 'Q3 report',
  url: 'https://app.example.com/p/u/u1/q3',
  openCommentCount: 2,
  sha256Index: 'e'.repeat(64),
};
const item = (id: string, updatedAt: string) => ({
  comment: {
    id,
    publicId: 'k3x9d2',
    kind: 'comment' as const,
    authorDisplayName: 'Ada',
    body: 'Looks right.',
    threadRootId: null,
    resolvedAt: null,
    createdAt: '2026-10-01T09:30:00.000Z',
    updatedAt,
  },
  page: PAGE,
});

describe('GET /api/v1/published-pages/comments', () => {
  beforeEach(() => vi.resetAllMocks());

  it('returns comment resources with their page, private and uncached, open by default', async () => {
    mocks.inbox.mockResolvedValue({
      items: [item('5b1f6a0e00000000000000a0', '2026-10-02T09:30:00.000Z')],
      hasMore: false,
    });

    const res = await callRoute(inbox, { method: 'GET' });

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    const body = ListPublishedPageCommentInboxResponseSchema.parse(res.json);
    expect(body).toEqual({
      data: [
        expect.objectContaining({
          id: '5b1f6a0e00000000000000a0',
          updated_at: '2026-10-02T09:30:00.000Z',
          page: {
            public_id: 'k3x9d2',
            title: 'Q3 report',
            url: PAGE.url,
            open_comment_count: 2,
            sha256_index: 'e'.repeat(64),
          },
        }),
      ],
      next_cursor: null,
    });
    expect(mocks.inbox).toHaveBeenCalledWith({
      userId: TEST_USER.id,
      status: 'open',
      since: undefined,
      page: { limit: 25, after: undefined },
    });
  });

  it('passes status and since through, and builds the cursor from the last item', async () => {
    mocks.inbox.mockResolvedValue({
      items: [
        item('5b1f6a0e00000000000000a0', '2026-10-02T00:00:00.000Z'),
        item('5b1f6a0e00000000000000a1', '2026-10-03T00:00:00.000Z'),
      ],
      hasMore: true,
    });
    const first = await callRoute(inbox, {
      method: 'GET',
      query: { status: 'all', since: '2026-10-01T02:00:00+02:00', limit: '2' },
    });
    expect(mocks.inbox).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'all',
        since: new Date('2026-10-01T00:00:00.000Z'),
        page: { limit: 2, after: undefined },
      })
    );
    const cursor = (first.json as unknown as { next_cursor: string }).next_cursor;
    expect(cursor).toEqual(expect.any(String));

    mocks.inbox.mockResolvedValue({ items: [], hasMore: false });
    await callRoute(inbox, { method: 'GET', query: { cursor } });
    expect(mocks.inbox).toHaveBeenLastCalledWith(
      expect.objectContaining({
        page: { limit: 25, after: { at: new Date('2026-10-03T00:00:00.000Z'), id: '5b1f6a0e00000000000000a1' } },
      })
    );
  });

  it.each([
    ['a malformed cursor', { cursor: 'garbage' }],
    [
      "another endpoint's cursor",
      { cursor: encodeTimeIdCursor('v1.published-page-comments:k3x9d2', { at: new Date(0), id: 'a' }) },
    ],
    // A bad status or since is a validation 422 from the real chain: scopes.integration.test.ts.
  ])('answers 422 for %s without querying', async (_label, query) => {
    const res = await callRoute(inbox, { method: 'GET', query });
    expect(res.status).toBe(422);
    expect(mocks.inbox).not.toHaveBeenCalled();
  });
});
