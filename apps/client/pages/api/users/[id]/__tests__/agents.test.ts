import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mockAgentFind, mockUserFindById, mockReadAccessArms } = vi.hoisted(() => ({
  mockAgentFind: vi.fn(),
  mockUserFindById: vi.fn(),
  mockReadAccessArms: vi.fn((user: { id: string }) => [{ userId: user.id }]),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => ({ get: (fn: (req: unknown, res: unknown) => unknown) => fn }),
}));

vi.mock('@bike4mind/database', () => ({
  Agent: {
    find: (...a: unknown[]) => {
      mockAgentFind(...a);
      return { select: () => ({ sort: () => Promise.resolve([]) }) };
    },
  },
  User: { findById: (...a: unknown[]) => ({ select: () => Promise.resolve(mockUserFindById(...a)) }) },
  readAccessArms: mockReadAccessArms,
}));

import handler from '../agents';

const run = async (id: string, user: Record<string, unknown>) => {
  const { req, res } = createMocks({ method: 'GET', query: { id } });
  (req as Record<string, unknown>).user = user;
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/users/:id/agents', () => {
  it('lists with the caller itself, so group and org-key reach apply', async () => {
    const caller = { id: 'u1', isAdmin: false, groups: ['g1'] };
    const res = await run('u1', caller);
    expect(res._getStatusCode()).toBe(200);
    expect(mockReadAccessArms).toHaveBeenCalledWith(caller);
    expect(mockUserFindById).not.toHaveBeenCalled();
    expect(mockAgentFind).toHaveBeenCalledWith(expect.objectContaining({ $or: [{ userId: 'u1' }] }));
  });

  it("lists for the target user's groups when an admin asks for another user", async () => {
    mockUserFindById.mockReturnValue({ groups: ['target-group'] });
    const res = await run('target', { id: 'admin', isAdmin: true, groups: ['admin-group'] });
    expect(res._getStatusCode()).toBe(200);
    expect(mockUserFindById).toHaveBeenCalledWith('target');
    expect(mockReadAccessArms).toHaveBeenCalledWith({ id: 'target', groups: ['target-group'] });
  });

  it('refuses a non-admin asking for another user', async () => {
    await expect(run('target', { id: 'u1', isAdmin: false })).rejects.toThrow('Not authorized');
    expect(mockAgentFind).not.toHaveBeenCalled();
  });
});
