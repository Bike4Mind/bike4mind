import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * The regression this family was written for: the key change commits, then the
 * analytics write fails. Deliberately does NOT mock @bike4mind/server-utils/utils/analyticsLog -
 * the real logEventSafe runs, and the counter write underneath it is what throws,
 * so this exercises the guard through the route rather than around it.
 *
 * Revoke stands in for the family (they share the shape); the wrapper's own
 * contract is covered in packages/server-utils/src/utils/analyticsLog.test.ts.
 */

const mockRefs = vi.hoisted(() => ({ postHandler: null as null | ((req: any, res: any) => unknown) }));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    get: () => chain,
    patch: () => chain,
    post: (fn: any) => {
      mockRefs.postHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const revokeUserApiKey = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    id: 'key-1',
    name: 'CLI key',
    keyPrefix: 'b4m_live_x',
    holderUserId: 'user-1',
    didRevoke: true,
  })
);
const incrementUserCounter = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@bike4mind/services/userApiKeyService', () => ({ revokeUserApiKey }));
vi.mock('@bike4mind/services/countersService/incrementUserCounter', () => ({ incrementUserCounter }));

// These route units keep the analytics failure boundary real while isolating its
// newly transactional database admission; replica-set integration covers the fence.
vi.mock('@bike4mind/db-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/db-core')>()),
  withTransaction: async (callback: (session: object) => Promise<unknown>) => callback({}),
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  User: { exists: (filter: { _id: string }) => ({ session: async () => ({ _id: filter._id }) }) },
}));
vi.mock('@bike4mind/database/models/auth/ActivityCounterFenceModel', () => ({
  activityCounterFence: { advance: vi.fn() },
}));

vi.mock('@bike4mind/database/auth', () => ({ userApiKeyRepository: {} }));
vi.mock('@bike4mind/database', () => ({
  realtimeConnectionRepository: { endConnections: vi.fn().mockResolvedValue({ connectionIds: [] }) },
  organizationRepository: {},
  withTransaction: (fn: () => unknown) => fn(),
  mongoose: {},
  Ability: class {},
  User: {},
  UserActivityCounter: {},
  CounterLog: {},
}));

vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: vi.fn() }));
vi.mock('@server/utils/apiKeyRotationNotifier', () => ({ notifyApiKeyOrgRevoke: vi.fn() }));
vi.mock('@server/utils/adminApiKeyActions', () => ({ endKeyRealtimeConnections: vi.fn() }));

import '@pages/api/user-api-keys/[id]/revoke';

function post() {
  const { req, res } = createMocks({ method: 'POST', query: { id: 'key-1' }, body: { reason: 'leaked' } });
  (req as any).user = { id: 'u1', isAdmin: false };
  (req as any).logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { req, res };
}

describe('POST /api/user-api-keys/[id]/revoke - failed analytics write', () => {
  beforeEach(() => vi.clearAllMocks());

  it('still answers 200 when the counter write throws, and records the failure', async () => {
    incrementUserCounter.mockRejectedValueOnce(new Error('counter write failed'));
    const { req, res } = post();

    await expect(mockRefs.postHandler!(req, res)).resolves.not.toThrow();

    // A 5xx here reads as retryable, but the key is already revoked - the retry
    // would come back 404 on a revoke that actually succeeded.
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ success: true });
    expect(revokeUserApiKey).toHaveBeenCalledTimes(1);
    expect((req as any).logger.error).toHaveBeenCalledWith(expect.stringMatching(/analytics/i), expect.any(Error));
  });

  it('answers 200 on the happy path with the counter write attempted', async () => {
    const { req, res } = post();
    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(incrementUserCounter).toHaveBeenCalledTimes(1);
    expect((req as any).logger.error).not.toHaveBeenCalled();
  });
});
