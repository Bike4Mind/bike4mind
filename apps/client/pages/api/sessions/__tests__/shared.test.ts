// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteHandler = (req: unknown, res: unknown) => Promise<unknown>;

const mockRefs = vi.hoisted(() => ({ getHandler: null as null | RouteHandler }));

vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    use: () => chain,
    get: (fn: RouteHandler) => {
      mockRefs.getHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const mockWithSpaceReach = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/auth/spaceReach', () => ({ withSpaceReach: mockWithSpaceReach }));

const mockGetShared = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/managers/sessionManager', () => ({ getSharedSessionsByUser: mockGetShared }));

import '@pages/api/sessions/shared';

const USER = { id: 'user-1' };
const REACHED_USER = { id: 'user-1', spaceReach: ['space-1'] };

const call = async () => {
  const { req, res } = createMocks({ method: 'GET', query: {} });
  Object.assign(req, { user: USER, logger: { error: vi.fn() } });
  await mockRefs.getHandler!(req, res);
  return res;
};

describe('GET /api/sessions/shared', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockWithSpaceReach.mockResolvedValue(REACHED_USER);
    mockGetShared.mockResolvedValue({ data: [], hasMore: false });
  });

  it('lists shared notebooks for the user widened by withSpaceReach', async () => {
    const res = await call();

    expect(res._getStatusCode()).toBe(200);
    expect(mockWithSpaceReach).toHaveBeenCalledWith(USER);
    expect(mockGetShared).toHaveBeenCalledTimes(1);
    expect(mockGetShared.mock.calls[0][0]).toBe(REACHED_USER);
  });
});
