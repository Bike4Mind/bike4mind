// @vitest-environment node
/**
 * POST /api/v1/quests/{id}/stop through the real nextRouteForContract middleware chain: scope gate, owner-only
 * access, idempotency.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const { mockValidate, mockFindUser, mockQuestFindById, mockSessionFindById, mockStopReply, mockDispatch, mockSettle } =
  vi.hoisted(() => ({
    mockValidate: vi.fn(),
    mockFindUser: vi.fn(),
    mockQuestFindById: vi.fn(),
    mockSessionFindById: vi.fn(),
    mockStopReply: vi.fn(),
    mockDispatch: vi.fn(),
    mockSettle: vi.fn(),
  }));

vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: async () => ({ allowed: true, retryAfter: undefined, headers: {} }),
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEvent: vi.fn().mockResolvedValue(undefined),
  logEventSafe: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/server-utils/managers/sessionManager', () => ({
  stopReply: (...a: unknown[]) => mockStopReply(...a),
}));
vi.mock('@bike4mind/server-utils/generationCallback/dispatchQuestCallback', () => ({
  dispatchQuestCallback: (...a: unknown[]) => mockDispatch(...a),
}));
vi.mock('@bike4mind/server-utils/analytics/featureOperations', () => ({
  settleFeatureOperationFromQuest: (...a: unknown[]) => mockSettle(...a),
}));
vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
}));
vi.mock('@bike4mind/database/connect', () => ({ connectDB: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/database/models/content/QuestModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  questRepository: { findById: (...a: unknown[]) => mockQuestFindById(...a) },
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  sessionRepository: { findById: (...a: unknown[]) => mockSessionFindById(...a) },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindUser(...a) }),
  };
});
vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindUser(...a) }),
  };
});

import handler from '../stop';
import { ApiKeyScope } from '@bike4mind/common';

const OWNER = '65a000000000000000000001';
const QUEST = '65a0000000000000000000aa';

async function fire(scopes: string[] = [ApiKeyScope.AI_CHAT]) {
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: OWNER,
    scopes,
    explicitScopeOnly: true,
    createdAt: new Date(),
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  });
  const { req, res } = createMocks(
    {
      method: 'POST',
      url: `/api/v1/quests/${QUEST}/stop`,
      query: { id: QUEST },
      body: {},
      headers: { 'x-api-key': 'sk-test-valid-key', 'content-type': 'application/json' },
    } as never,
    { eventEmitter: EventEmitter }
  );
  await handler(req as never, res as never);
  return res;
}

describe('POST /api/v1/quests/{id}/stop', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindUser.mockResolvedValue({
      id: OWNER,
      _id: OWNER,
      isBanned: false,
      disputePending: false,
      aupAcceptedVersion: '1',
    });
    mockQuestFindById.mockResolvedValue({ id: QUEST, sessionId: 'sess-1', status: 'running' });
    mockSessionFindById.mockResolvedValue({ id: 'sess-1', userId: OWNER, users: [] });
    mockStopReply.mockResolvedValue({ id: QUEST, status: 'stopped' });
  });

  it('stops a running quest of the owner and settles it', async () => {
    const res = await fire();
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ id: QUEST, status: 'stopped' });
    expect(mockStopReply).toHaveBeenCalledWith('sess-1', expect.anything(), QUEST, 'api_stop');
    expect(mockDispatch).toHaveBeenCalledWith(QUEST, expect.anything());
    expect(mockSettle).toHaveBeenCalledWith(QUEST, expect.anything());
  });

  it('accepts an ai:generate key', async () => {
    expect((await fire([ApiKeyScope.AI_GENERATE]))._getStatusCode()).toBe(200);
  });

  it('refuses a key holding neither AI scope before reading the quest', async () => {
    const res = await fire([ApiKeyScope.READ_NOTEBOOKS]);
    expect(res._getStatusCode()).toBe(403);
    expect(mockQuestFindById).not.toHaveBeenCalled();
  });

  it.each([
    ['a sharee', { id: 'sess-1', userId: 'someone-else', users: [{ userId: OWNER }] }],
    ['a stranger', { id: 'sess-1', userId: 'someone-else', users: [] }],
    ['a deleted session', null],
  ])('answers 404 to %s without stopping', async (_label, session) => {
    mockSessionFindById.mockResolvedValue(session);
    const res = await fire();
    expect(res._getStatusCode()).toBe(404);
    expect(mockStopReply).not.toHaveBeenCalled();
  });

  it('answers 404 for a missing quest', async () => {
    mockQuestFindById.mockResolvedValue(null);
    expect((await fire())._getStatusCode()).toBe(404);
  });

  it('returns a finished quest unchanged and settles nothing again', async () => {
    mockQuestFindById.mockResolvedValue({ id: QUEST, sessionId: 'sess-1', status: 'done' });
    mockStopReply.mockResolvedValue({ id: QUEST, sessionId: 'sess-1', status: 'done' });
    const res = await fire();
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ id: QUEST, status: 'done' });
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockSettle).not.toHaveBeenCalled();
  });

  it('answers an already stopped quest without dispatching or settling it again', async () => {
    mockQuestFindById.mockResolvedValue({ id: QUEST, sessionId: 'sess-1', status: 'stopped' });
    mockStopReply.mockResolvedValue({ id: QUEST, sessionId: 'sess-1', status: 'stopped' });
    const res = await fire();
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ id: QUEST, status: 'stopped' });
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockSettle).not.toHaveBeenCalled();
  });
});
