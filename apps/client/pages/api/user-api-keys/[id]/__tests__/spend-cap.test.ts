import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';

/** PUT /api/user-api-keys/[id]/spend-cap: who may set a key's monthly cap, on which keys, and what it returns. */

type RouteHandler = (req: unknown, res: unknown) => unknown;

const mockRefs = vi.hoisted(() => ({
  putHandler: null as null | RouteHandler,
  baseApiOptions: undefined as undefined | Record<string, unknown>,
}));

vi.mock('@server/middlewares/baseApi', () => {
  type Chain = { put: (fn: RouteHandler) => Chain };
  const chain: Chain = {
    put: fn => {
      mockRefs.putHandler = fn;
      return chain;
    },
  };
  return {
    baseApi: (options?: Record<string, unknown>) => {
      mockRefs.baseApiOptions = options;
      return chain;
    },
  };
});
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: RouteHandler) => fn }));

const repo = vi.hoisted(() => ({
  findByUserIdAndId: vi.fn(),
  setMonthlySpendCap: vi.fn(),
}));
vi.mock('@bike4mind/database/models/auth/UserApiKeyModel', () => ({ userApiKeyRepository: repo }));

import '@pages/api/user-api-keys/[id]/spend-cap';

const period = new Date().toISOString().slice(0, 7);
const mcpKey = {
  id: 'key-1',
  explicitScopeOnly: true,
  metadata: { createdFrom: 'dashboard' },
  usage: { monthSpend: { period, credits: 30 } },
};

async function put(body: unknown, user: Record<string, unknown> = { id: 'u1' }, id: string | undefined = 'key-1') {
  const { req, res } = createMocks({ method: 'PUT', query: id === undefined ? {} : { id }, body });
  Object.assign(req, { user, logger: { info: vi.fn() } });
  await mockRefs.putHandler!(req, res);
  return res;
}

describe('PUT /api/user-api-keys/[id]/spend-cap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repo.findByUserIdAndId.mockResolvedValue(mcpKey);
  });

  it('is session-only, so no API key can change a cap', () => {
    expect(mockRefs.baseApiOptions).toEqual({ auth: 'jwtOnly' });
  });

  it("sets the cap on the caller's own MCP key and returns this month's spend", async () => {
    const res = await put({ monthlySpendCap: 500 });
    expect(repo.findByUserIdAndId).toHaveBeenCalledWith('u1', 'key-1');
    expect(repo.setMonthlySpendCap).toHaveBeenCalledWith('key-1', 500);
    expect(JSON.parse(res._getData())).toEqual({ keyId: 'key-1', monthlySpendCap: 500, monthSpentCredits: 30 });
  });

  it('clears the cap with null', async () => {
    await put({ monthlySpendCap: null });
    expect(repo.setMonthlySpendCap).toHaveBeenCalledWith('key-1', null);
  });

  it('answers 404 for a key the caller did not mint', async () => {
    repo.findByUserIdAndId.mockResolvedValue(null);
    await expect(put({ monthlySpendCap: 500 })).rejects.toBeInstanceOf(NotFoundError);
    expect(repo.setMonthlySpendCap).not.toHaveBeenCalled();
  });

  it.each([
    ['a non-MCP key', { ...mcpKey, explicitScopeOnly: false }],
    ['an OAuth exchange key', { ...mcpKey, metadata: { createdFrom: 'oauth-exchange', oauthClientId: 'c1' } }],
  ])('refuses %s', async (_label, key) => {
    repo.findByUserIdAndId.mockResolvedValue(key);
    await expect(put({ monthlySpendCap: 500 })).rejects.toBeInstanceOf(BadRequestError);
    expect(repo.setMonthlySpendCap).not.toHaveBeenCalled();
  });

  it.each([[{ monthlySpendCap: -1 }], [{ monthlySpendCap: 2.5 }], [{ monthlySpendCap: 100_000_001 }], [{}]])(
    'rejects %j',
    async body => {
      await expect(put(body)).rejects.toThrow();
      expect(repo.setMonthlySpendCap).not.toHaveBeenCalled();
    }
  );

  it('refuses while impersonating', async () => {
    await expect(put({ monthlySpendCap: 500 }, { id: 'u1', impersonatedBy: 'admin-1' })).rejects.toBeInstanceOf(
      ForbiddenError
    );
  });
});
