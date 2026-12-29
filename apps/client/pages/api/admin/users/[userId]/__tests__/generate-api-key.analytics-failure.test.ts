import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { UserApiKeyEvents } from '@bike4mind/common';

/**
 * The key is minted before the analytics write, so a failed write must not turn
 * the mint into a 5xx: the admin would retry and mint a second live key. The
 * sibling generate-api-key.test.ts mocks analyticsLog; this one leaves it unmocked
 * so the real logEventSafe runs and the counter write underneath throws.
 */

const mockRefs = vi.hoisted(() => ({ postHandler: null as null | ((req: any, res: any) => unknown) }));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: any = {
      use: () => chain,
      post: (fn: any) => {
        mockRefs.postHandler = fn;
        return chain;
      },
    };
    return chain;
  },
}));
vi.mock('@server/middlewares/csrfProtection', () => ({
  csrfProtection: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: any) => fn }));

vi.mock('@bike4mind/database/auth', () => ({ userApiKeyRepository: {} }));
// Only reached for a contributed scope, which this suite never requests.
vi.mock('@bike4mind/server-utils/entitlements/index', () => ({ toEntitlementUser: vi.fn() }));
vi.mock('@server/entitlements/apiKeyScopeAccess', () => ({ resolveApiKeyScopeAccessForUser: vi.fn() }));
vi.mock('@bike4mind/database', () => ({
  agentRepository: {},
  dataLakeAccessGrantRepository: {},
  dataLakeRepository: {},
  organizationRepository: {},
  userRepository: { findById: vi.fn().mockResolvedValue({ id: 'target-user', username: 'target' }) },
  mongoose: {},
  Ability: class {},
  User: {},
  UserActivityCounter: {},
  CounterLog: {},
}));

const createUserApiKey = vi.hoisted(() => vi.fn());
const incrementUserCounter = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: {},
}));
vi.mock('@bike4mind/services/userApiKeyService', () => ({ createUserApiKey }));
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

vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: vi.fn().mockResolvedValue(null),
}));

import '@pages/api/admin/users/[userId]/generate-api-key';

function post() {
  const { req, res } = createMocks({
    method: 'POST',
    query: { userId: 'target-user' },
    body: { name: 'service key', scopes: ['notebooks:read'] },
  });
  (req as any).user = { id: 'admin-1', username: 'admin', isAdmin: true };
  (req as any).ability = {};
  (req as any).logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { req, res };
}

describe('POST /api/admin/users/[userId]/generate-api-key - failed analytics write', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createUserApiKey.mockResolvedValue({ id: 'k1', name: 'service key', scopes: ['notebooks:read'] });
  });

  it('still answers 201 with the minted key when the counter write throws', async () => {
    incrementUserCounter.mockRejectedValueOnce(new Error('counter write failed'));
    const { req, res } = post();

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(201);
    expect(res._getJSONData()).toEqual(expect.objectContaining({ id: 'k1' }));
    expect(createUserApiKey).toHaveBeenCalledTimes(1);
    expect(incrementUserCounter).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({
        action: UserApiKeyEvents.CREATED,
        metadata: expect.objectContaining({ keyId: 'k1' }),
      }),
      expect.anything()
    );
    expect((req as any).logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/analytics.*API key k1/),
      expect.any(Error)
    );
  });

  it('answers 201 on the happy path without logging an error', async () => {
    const { req, res } = post();
    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(201);
    expect(incrementUserCounter).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({
        action: UserApiKeyEvents.CREATED,
        metadata: expect.objectContaining({ keyId: 'k1' }),
      }),
      expect.anything()
    );
    expect((req as any).logger.error).not.toHaveBeenCalled();
  });
});
