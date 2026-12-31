import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mockFind, mockCount, mockSelect, mockLean } = vi.hoisted(() => ({
  mockFind: vi.fn(),
  mockCount: vi.fn(),
  mockSelect: vi.fn(),
  mockLean: vi.fn(() => Promise.resolve([] as unknown[])),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const middlewares: ((req: unknown, res: unknown, next: () => void) => unknown)[] = [];
    const chain = Object.assign(
      async (req: unknown, res: unknown) => {
        for (const middleware of middlewares) await middleware(req, res, () => undefined);
        return h[(req as { method?: string }).method ?? 'GET']?.(req, res);
      },
      {
        use: (middleware: (typeof middlewares)[number]) => (middlewares.push(middleware), chain),
        get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.GET = fns[fns.length - 1]), chain),
      }
    );
    return chain;
  },
}));

// find() returns a chainable query terminating in lean(); capture the filter it was called with.
vi.mock('@bike4mind/database', () => ({
  PublishedArtifact: {
    find: (...a: unknown[]) => {
      mockFind(...a);
      const q = {
        select: (...s: unknown[]) => (mockSelect(...s), q),
        sort: () => q,
        skip: () => q,
        limit: () => q,
        lean: () => mockLean(),
      };
      return q;
    },
    countDocuments: (...a: unknown[]) => Promise.resolve(mockCount(...a)),
  },
}));

import handler from '../index';

type RunOpts = { user?: unknown; status?: string };
const run = ({ user, status }: RunOpts = {}) => {
  const query: Record<string, unknown> = {};
  if (status) query.status = status;
  const { req, res } = createMocks({ method: 'GET', query });
  if (user) (req as Record<string, unknown>).user = user;
  return { res, promise: (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res) };
};

const ADMIN = { id: 'admin1', isAdmin: true };

beforeEach(() => {
  mockFind.mockReset();
  mockCount.mockReset().mockResolvedValue(0);
  mockSelect.mockReset();
  mockLean.mockReset().mockResolvedValue([]);
});

describe('GET /api/admin/published-artifacts', () => {
  it('rejects non-admins', async () => {
    const { promise } = run({ user: { id: 'u1', isAdmin: false } });
    await expect(promise).rejects.toThrow(/missing permission/i);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it.each([
    ['support:read', 200],
    ['users:moderate', 200],
    ['keys:revoke', null],
  ])('a delegate holding %s gets %s', async (permission, status) => {
    const { res, promise } = run({ user: { id: 'u1', isAdmin: false, adminPermissions: [permission] } });
    if (status === null) {
      await expect(promise).rejects.toThrow(/missing permission/i);
      return;
    }
    await promise;
    expect(res._getStatusCode()).toBe(status);
  });

  it('defaults to the reported, non-deleted queue', async () => {
    const { res, promise } = run({ user: ADMIN });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(mockFind).toHaveBeenCalledWith({ ownerOnly: { $ne: true }, moderationStatus: 'reported', deletedAt: null });
  });

  it('taken_down filter includes soft-deleted rows (no deletedAt:null constraint)', async () => {
    const { promise } = run({ user: ADMIN, status: 'taken_down' });
    await promise;
    expect(mockFind).toHaveBeenCalledWith({ ownerOnly: { $ne: true }, moderationStatus: 'taken_down' });
  });

  it('all filter applies no status constraint', async () => {
    const { promise } = run({ user: ADMIN, status: 'all' });
    await promise;
    expect(mockFind).toHaveBeenCalledWith({ ownerOnly: { $ne: true } });
  });

  it.each(['reported', 'active', 'taken_down', 'all'])(
    'leaves owner-only pages out of %s rows and total',
    async status => {
      const { promise } = run({ user: ADMIN, status });
      await promise;
      const unmarked = expect.objectContaining({ ownerOnly: { $ne: true } });
      expect(mockFind).toHaveBeenCalledWith(unmarked);
      expect(mockCount).toHaveBeenCalledWith(unmarked);
    }
  );

  it('rejects an unknown status filter with 400', async () => {
    const { res, promise } = run({ user: ADMIN, status: 'bogus' });
    await promise;
    expect(res._getStatusCode()).toBe(400);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it('returns view and event counts with only the top five searched places', async () => {
    const terms = Array.from({ length: 8 }, (_, i) => ({ term: `t${i}`, count: i }));
    mockLean.mockResolvedValue([
      { publicId: 'p1', viewCount: 9, saveImageCount: 2, searchCount: 28, searchTerms: terms },
    ]);
    const { res, promise } = run({ user: ADMIN });
    await promise;
    expect(String(mockSelect.mock.calls[0][0])).toMatch(/viewCount saveImageCount searchCount \+searchTerms/);
    const [row] = res._getJSONData().artifacts;
    expect(row.searchTerms).toBeUndefined();
    expect(row.saveImageCount).toBe(2);
    expect(row.topSearchTerms.map((t: { term: string }) => t.term)).toEqual(['t7', 't6', 't5', 't4', 't3']);
  });
});
