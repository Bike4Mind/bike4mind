// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const m = vi.hoisted(() => ({
  findPendingReview: vi.fn(),
  findStaleConfirmedCsam: vi.fn(),
  findClosed: vi.fn(),
  findByIds: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  imageModerationIncidentRepository: {
    findPendingReview: m.findPendingReview,
    findStaleConfirmedCsam: m.findStaleConfirmedCsam,
    findClosed: m.findClosed,
  },
  userRepository: { findByIds: m.findByIds },
}));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => ({
    use: (guard: (req: Request, res: Response, next: () => void) => void) => ({
      get: (h: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
        guard(req, res, () => {});
        return h(req, res);
      },
    }),
  }),
}));

import handler from '../index';

const runHandler = handler as unknown as (req: unknown, res: unknown) => Promise<void>;

const makeRes = () => {
  const res: Record<string, unknown> = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};
const makeReq = (query: Record<string, unknown> = {}) => ({
  method: 'GET',
  user: { id: 'admin-1', isAdmin: true },
  query,
});

describe('admin/moderation-incidents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.findPendingReview.mockResolvedValue([{ _id: 'inc-1', userId: 'u1' }]);
    m.findStaleConfirmedCsam.mockResolvedValue([{ _id: 'inc-2', userId: 'u2' }]);
    m.findClosed.mockResolvedValue([{ _id: 'inc-3', userId: 'u1', reviewStatus: 'no_action' }]);
    m.findByIds.mockResolvedValue([{ id: 'u1', email: 'one@example.com' }]);
  });

  it('returns the open queue with each flagged user email, null when the account is gone', async () => {
    const res = makeRes();
    await runHandler(makeReq(), res);

    expect(m.findClosed).not.toHaveBeenCalled();
    expect(m.findByIds).toHaveBeenCalledWith(['u1', 'u2']);
    expect(res.json).toHaveBeenCalledWith({
      incidents: [{ _id: 'inc-1', userId: 'u1', userEmail: 'one@example.com' }],
      staleConfirmedCsam: [{ _id: 'inc-2', userId: 'u2', userEmail: null }],
    });
  });

  it('returns closed incidents for status=closed', async () => {
    const res = makeRes();
    await runHandler(makeReq({ status: 'closed', limit: '20' }), res);

    expect(m.findClosed).toHaveBeenCalledWith(21, undefined, undefined);
    expect(m.findPendingReview).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      incidents: [{ _id: 'inc-3', userId: 'u1', reviewStatus: 'no_action', userEmail: 'one@example.com' }],
      staleConfirmedCsam: [],
      hasMore: false,
    });
  });

  it('reports hasMore only when more than limit closed rows exist, and returns just limit rows', async () => {
    const rows = (n: number) => Array.from({ length: n }, (_, k) => ({ _id: `c-${k}`, userId: 'u1' }));
    const exact = makeRes();
    m.findClosed.mockResolvedValue(rows(2));
    await runHandler(makeReq({ status: 'closed', limit: '2' }), exact);
    expect(exact.json).toHaveBeenCalledWith(expect.objectContaining({ hasMore: false }));
    expect(exact.json.mock.calls[0][0].incidents).toHaveLength(2);

    const over = makeRes();
    m.findClosed.mockResolvedValue(rows(3));
    await runHandler(makeReq({ status: 'closed', limit: '2' }), over);
    expect(over.json).toHaveBeenCalledWith(expect.objectContaining({ hasMore: true }));
    expect(over.json.mock.calls[0][0].incidents).toHaveLength(2);
  });

  it('pages closed incidents back from a before cursor', async () => {
    await runHandler(makeReq({ status: 'closed', before: '2026-10-03T00:00:00.000Z' }), makeRes());
    expect(m.findClosed).toHaveBeenCalledWith(51, new Date('2026-10-03T00:00:00.000Z'), undefined);
  });

  it('passes the beforeId tiebreaker to the closed list and ignores it for the open queue', async () => {
    const beforeId = '65a1b2c3d4e5f60718293a4b';
    await runHandler(makeReq({ status: 'closed', before: '2026-10-03T00:00:00.000Z', beforeId }), makeRes());
    expect(m.findClosed).toHaveBeenCalledWith(51, new Date('2026-10-03T00:00:00.000Z'), beforeId);

    m.findClosed.mockClear();
    await runHandler(makeReq({ before: '2026-10-03T00:00:00.000Z', beforeId }), makeRes());
    expect(m.findClosed).not.toHaveBeenCalled();
  });

  it('rejects an unknown status or a malformed cursor', async () => {
    const badCursor = makeRes();
    await runHandler(makeReq({ status: 'closed', before: 'not-a-date' }), badCursor);
    expect(badCursor.status).toHaveBeenCalledWith(400);

    const badId = makeRes();
    await runHandler(makeReq({ status: 'closed', before: '2026-10-03T00:00:00.000Z', beforeId: 'nope' }), badId);
    expect(badId.status).toHaveBeenCalledWith(400);

    const res = makeRes();
    await runHandler(makeReq({ status: 'everything' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it.each(['support:read', 'users:moderate', 'logs:read_restricted'])('admits a %s delegate', async permission => {
    const res = makeRes();
    await runHandler({ ...makeReq(), user: { id: 'delegate', adminPermissions: [permission] } }, res);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it.each([undefined, { id: 'u', isAdmin: false }, { id: 'u', adminPermissions: ['credits:adjust'] }])(
    'refuses an unauthorized caller %j before reading',
    async user => {
      await expect(runHandler({ method: 'GET', user, query: {} }, makeRes())).rejects.toMatchObject({
        statusCode: 403,
      });
      expect(m.findPendingReview).not.toHaveBeenCalled();
      expect(m.findStaleConfirmedCsam).not.toHaveBeenCalled();
      expect(m.findClosed).not.toHaveBeenCalled();
      expect(m.findByIds).not.toHaveBeenCalled();
    }
  );
});
