// @vitest-environment node
/**
 * Integration test for GET/PUT/DELETE /api/sessions/[id].
 *
 * Imports the REAL default-exported handler and drives it through its own method
 * dispatcher (apps/client/pages/api/sessions/[id]/index.ts): each verb runs the
 * real chain nextRouteForContract assembles for its own contract (sessionGetContract,
 * sessionUpdateContract, sessionDeleteContract) - including each one's notebooks
 * scope gate. This is what defineNextRoute.test.ts cannot cover on its own (that
 * file drives the adapter against a FIXTURE contract); this proves the actual
 * dispatcher branches, the real contracts, and the sessionService wiring all fit
 * together. Only data/AWS edges are stubbed
 * (connectDB, the User lookup, sessionService, storage).
 *
 * `@server/auth/auth` is intentionally left UNMOCKED: its real first middleware
 * already skips passport when apiKeyAuth has set req.user, and 401s a request with
 * no credential at all - exactly the two cases these tests need, with no stub.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const mockRescope = vi.hoisted(() => vi.fn());
const mockWithSpaceReach = vi.hoisted(() =>
  vi.fn(async (u: object) => {
    Object.defineProperty(u, Symbol.for('bike4mind.spaceReach'), {
      value: { spaceIds: ['space-1'], organizationIds: [] },
      configurable: true,
    });
    return u;
  })
);
vi.mock('@bike4mind/server-utils/auth/spaceReach', () => ({ withSpaceReach: mockWithSpaceReach }));

vi.mock('@server/websocket/rescopeUserSubscriptions', () => ({ rescopeUserSubscriptions: mockRescope }));

const {
  mockValidate,
  mockFindById,
  mockRateLimit,
  mockGetSession,
  mockUpdateSession,
  mockDeleteSession,
  mockLogEvent,
  mockWithTransaction,
  mockCreateLakeAccess,
  mockResolveWorkspaceSettings,
  mockUnpublish,
  mockPurgeMedia,
} = vi.hoisted(() => ({
  mockValidate: vi.fn(),
  mockFindById: vi.fn(),
  mockRateLimit: vi.fn(),
  mockGetSession: vi.fn(),
  mockUpdateSession: vi.fn(),
  mockDeleteSession: vi.fn(),
  mockLogEvent: vi.fn(),
  mockWithTransaction: vi.fn(),
  mockCreateLakeAccess: vi.fn(),
  mockResolveWorkspaceSettings: vi.fn(async () => ({ enabledTools: ['tool_w'] })),
  mockUnpublish: vi.fn(),
  mockPurgeMedia: vi.fn(),
}));

const { mockCreateConfirmation, mockFindOwnSession, mockKeyExists } = vi.hoisted(() => ({
  mockCreateConfirmation: vi.fn(),
  mockFindOwnSession: vi.fn(),
  mockKeyExists: vi.fn(),
}));
vi.mock('@bike4mind/database/models/auth/UserApiKeyModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    UserApiKey: Object.assign(Object.create(actual.UserApiKey as object), {
      exists: (...a: unknown[]) => mockKeyExists(...a),
    }),
  };
});
vi.mock('@bike4mind/database/models/content/McpConfirmationModel', () => ({
  mcpConfirmationRepository: { create: (...a: unknown[]) => mockCreateConfirmation(...a) },
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  sessionRepository: { findByIdAndUserId: (...a: unknown[]) => mockFindOwnSession(...a) },
}));

vi.mock('@bike4mind/server-utils/sessions/purgeDeletedNotebookMedia', () => ({
  purgeDeletedNotebookMedia: (...a: unknown[]) => mockPurgeMedia(...a),
}));
vi.mock('@bike4mind/server-utils/services/publish/purgeUserPublishedArtifacts', () => ({
  unpublishUserArtifactsBySource: (...a: unknown[]) => mockUnpublish(...a),
}));

const RATE_LIMIT_HEADERS = {
  'X-RateLimit-Limit-Minute': '60',
  'X-RateLimit-Remaining-Minute': '59',
  'X-RateLimit-Reset-Minute': '0',
  'X-RateLimit-Limit-Day': '1000',
  'X-RateLimit-Remaining-Day': '999',
  'X-RateLimit-Reset-Day': '0',
};

vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: (...a: unknown[]) => mockRateLimit(...a),
}));

vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: (...a: unknown[]) => mockLogEvent(...a) }));

// Avoids constructing a real S3Storage (which reads an SST-bound bucket resource
// unavailable in a test process) - only PUT's adapters touch this.
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ upload: vi.fn(), getSignedUrl: vi.fn(), getMetadata: vi.fn() }),
}));

vi.mock('@bike4mind/services/sessionService', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  getSession: (...a: unknown[]) => mockGetSession(...a),
  updateSession: (...a: unknown[]) => mockUpdateSession(...a),
  deleteSession: (...a: unknown[]) => mockDeleteSession(...a),
}));
vi.mock('@bike4mind/services/sessionService/get', () => ({
  getSession: (...a: unknown[]) => mockGetSession(...a),
}));
vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
}));

// The DELETE route wraps deleteSession's grant cascade in a transaction; the real one opens a
// mongo session this suite has no server for, so run the callback inline.
vi.mock('@bike4mind/db-core', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  withTransaction: (...a: unknown[]) => mockWithTransaction(...a),
}));
vi.mock('@bike4mind/database/connect', () => ({
  connectDB: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindById(...a) }),
  };
});

vi.mock('@bike4mind/server-utils/dataLakes/attachmentLakeAccess', () => ({
  createAttachmentLakeAccess: (...a: unknown[]) => mockCreateLakeAccess(...a),
}));

vi.mock('@bike4mind/server-utils/premium-generated/premiumWorkspaceSessionSettings.generated', () => ({
  premiumWorkspaceSessionSettings: {
    'example-workspace': {
      ownedFields: ['enabledTools', 'temperature'],
      resolve: (...a: unknown[]) => mockResolveWorkspaceSettings(...a),
    },
  },
}));

import handler from '../index';
import versionedHandler from '../../../v1/sessions/[id]/index';
import { ApiKeyScope, ConcurrencyConflictError, NotFoundError, SessionEvents } from '@bike4mind/common';

const VALID_KEY = 'sk-test-valid-key';

function fire({
  method,
  apiKey = VALID_KEY as string | null,
  body,
}: {
  method: 'GET' | 'HEAD' | 'PUT' | 'DELETE' | 'POST' | 'PATCH';
  apiKey?: string | null;
  body?: unknown;
}) {
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  const { req, res } = createMocks(
    {
      method,
      url: '/api/sessions/sess-1',
      query: { id: 'sess-1' },
      headers: {
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
        ...(payload
          ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }
          : {}),
      },
      body,
    },
    { eventEmitter: EventEmitter }
  );
  // any: node-mocks-http mocks aren't structurally the Express Request/Response types.
  return { req: req as any, res: res as any };
}

function keyWithScopes(scopes: ApiKeyScope[]) {
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: 'user-1',
    scopes,
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  });
}

describe('/api/sessions/[id] (integration - dispatcher + contract wiring)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The real withTransaction opens a mongo session this suite has no server for, so the default
    // is to run the callback inline; the transaction test below swaps in its own.
    mockWithTransaction.mockImplementation(async (fn: (s: unknown) => unknown) => fn(undefined));
    // aupAcceptedVersion is required by the shared consent-gate middleware (any
    // request without it 403s with "Policy acceptance required" before reaching
    // the handler) - a grandfathered sentinel, matching auth-behavior.integration.test.ts.
    mockFindById.mockResolvedValue({
      id: 'user-1',
      _id: 'user-1',
      isBanned: false,
      disputePending: false,
      aupAcceptedVersion: 'grandfathered',
    });
    mockRateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: RATE_LIMIT_HEADERS });
    mockLogEvent.mockResolvedValue(undefined);
    // notebooks:write satisfies every verb's contract; the scope-gate tests narrow it.
    keyWithScopes([ApiKeyScope.WRITE_NOTEBOOKS]);
  });

  describe.each([
    ['legacy', handler],
    ['v1', versionedHandler],
  ])('GET %s', (_version, getHandler) => {
    const sessionId = '507f1f77bcf86cd799439011';
    const runGet: typeof handler = (req, res) => {
      req.query.id = sessionId;
      return getHandler(req, res);
    };
    it('reads the session by the id in the path and redacts systemPromptText', async () => {
      mockGetSession.mockResolvedValue({
        id: 'sess-1',
        name: 'Untitled',
        userId: 'user-1',
        systemPromptText: 'top secret prompt',
      });
      const { req, res } = fire({ method: 'GET' });
      await runGet(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockGetSession).toHaveBeenCalledWith('user-1', { id: sessionId }, expect.anything(), {
        spaceReach: { spaceIds: ['space-1'], organizationIds: [] },
      });
      expect(mockWithSpaceReach).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }));
      expect(res._getJSONData()).not.toHaveProperty('systemPromptText');
    });

    it("returns the workspace's effective settings rather than the stored ones", async () => {
      mockGetSession.mockResolvedValue({
        id: 'sess-1',
        name: 'Untitled',
        userId: 'user-1',
        surface: 'example-workspace',
        enabledTools: ['stale_tool'],
        temperature: 0.9,
        maxToolCalls: 4,
      });
      const { req, res } = fire({ method: 'GET' });
      await runGet(req, res);
      expect(res._getStatusCode()).toBe(200);
      const body = res._getJSONData();
      expect(body.enabledTools).toEqual(['tool_w']);
      expect(body).not.toHaveProperty('temperature');
      expect(body.maxToolCalls).toBe(4);
    });

    it.each([[undefined], [['enabledTools', 'temperature']]])(
      'removes owned fields when workspace settings fail to resolve with userSetFields=%j',
      async userSetFields => {
        mockResolveWorkspaceSettings.mockRejectedValueOnce(new Error('lookup failed'));
        mockGetSession.mockResolvedValue({
          id: 'sess-1',
          name: 'Untitled',
          userId: 'user-1',
          surface: 'example-workspace',
          userSetFields,
          enabledTools: ['stale_tool'],
          temperature: 0.9,
          maxToolCalls: 4,
        });
        const { req, res } = fire({ method: 'GET' });
        await runGet(req, res);
        expect(res._getStatusCode()).toBe(200);
        const body = res._getJSONData();
        expect(body).not.toHaveProperty('enabledTools');
        expect(body).not.toHaveProperty('temperature');
        expect(body.maxToolCalls).toBe(4);
      }
    );

    it.each([[ApiKeyScope.READ_NOTEBOOKS], [ApiKeyScope.WRITE_NOTEBOOKS]])(
      'admits a key holding only %s',
      async scope => {
        keyWithScopes([scope]);
        mockGetSession.mockResolvedValue({ id: 'sess-1', name: 'Untitled', userId: 'user-1' });
        const { req, res } = fire({ method: 'GET' });
        await runGet(req, res);
        expect(res._getStatusCode()).toBe(200);
      }
    );

    it('404s a session not visible to the caller', async () => {
      mockGetSession.mockRejectedValue(new NotFoundError('Session not found'));
      const { req, res } = fire({ method: 'GET' });
      await runGet(req, res);
      expect(res._getStatusCode()).toBe(404);
      expect(res._getJSONData()).toMatchObject({ error: 'Session not found' });
    });

    it('403s a key with neither notebooks scope before the handler runs', async () => {
      keyWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ method: 'GET' });
      await runGet(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(res._getJSONData()).toHaveProperty('error', expect.any(String));
      expect(mockGetSession).not.toHaveBeenCalled();
    });

    it('401s an unauthenticated GET before the handler runs', async () => {
      const { req, res } = fire({ method: 'GET', apiKey: null });
      await runGet(req, res);
      expect(res._getStatusCode()).toBe(401);
      expect(res._getJSONData()).toHaveProperty('error', expect.any(String));
      expect(mockGetSession).not.toHaveBeenCalled();
    });

    it('returns a standard 404 for malformed v1 ids without reading a session', async () => {
      const { req, res } = fire({ method: 'GET' });
      await versionedHandler(req, res);
      expect(res._getStatusCode()).toBe(404);
      expect(res._getJSONData()).toMatchObject({ error: 'Session not found' });
      expect(mockGetSession).not.toHaveBeenCalled();
    });
  });

  describe('PUT', () => {
    // The contract requires ObjectId-shaped knowledgeIds - they address FabFile._id.
    const FAB_ID = '507f1f77bcf86cd799439011';

    // Regression guard for the rename/tag paths: those PUT `{ ...session, name }`, so the stored
    // list rides along. A 422 here would make a notebook holding a legacy id unrenameable.
    it('accepts a body echoing an unusable stored knowledgeId, leaving the drop to the service', async () => {
      keyWithScopes([ApiKeyScope.WRITE_NOTEBOOKS]);
      mockUpdateSession.mockResolvedValue({
        id: 'sess-1',
        name: 'renamed',
        userId: 'user-1',
        firstCreated: new Date('2026-01-01T00:00:00Z'),
        lastUpdated: new Date('2026-01-02T00:00:00Z'),
      });
      const { req, res } = fire({
        method: 'PUT',
        body: { name: 'renamed', knowledgeIds: ['legacy-uuid-not-an-objectid'] },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockUpdateSession).toHaveBeenCalled();
    });

    it('validates the body via sessionUpdateContract, updates with the path id, and redacts the response', async () => {
      keyWithScopes([ApiKeyScope.WRITE_NOTEBOOKS]);
      mockUpdateSession.mockResolvedValue({
        id: 'sess-1',
        name: 'Untitled',
        userId: 'user-1',
        knowledgeIds: [FAB_ID],
        forceKnowledgeRetrieval: true,
        firstCreated: new Date('2026-01-01T00:00:00Z'),
        lastUpdated: new Date('2026-01-02T00:00:00Z'),
        systemPromptText: 'top secret prompt',
      });
      const { req, res } = fire({
        method: 'PUT',
        body: { knowledgeIds: [FAB_ID], forceKnowledgeRetrieval: true },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockUpdateSession).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' }),
        expect.objectContaining({ id: 'sess-1', knowledgeIds: [FAB_ID], forceKnowledgeRetrieval: true }),
        expect.anything()
      );
      expect(res._getJSONData()).not.toHaveProperty('systemPromptText');
      // apiKeyAuth also fires its own usage-logging logEvent call through this same
      // mocked module, so assert the handler's own event was among them rather than
      // asserting an exact total.
      expect(mockLogEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: SessionEvents.UPDATE_SESSION,
          metadata: expect.objectContaining({ sessionId: 'sess-1' }),
        }),
        expect.anything()
      );
    });

    it('hands updateSession the attachment-door lake resolver for the caller', async () => {
      keyWithScopes([ApiKeyScope.WRITE_NOTEBOOKS]);
      mockUpdateSession.mockResolvedValue({ id: 'sess-1', name: 'Untitled', userId: 'user-1', knowledgeIds: [] });
      const lakeAccess = { lakeMemberships: [], dataLakeTags: ['lake:x'], dataLakeTagPrefixes: [] };
      mockCreateLakeAccess.mockReturnValue(async () => lakeAccess);
      const { req, res } = fire({ method: 'PUT', body: { knowledgeIds: [FAB_ID] } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);

      const adapters = mockUpdateSession.mock.calls.at(-1)![2] as {
        resolveAttachmentLakeAccess: () => Promise<unknown>;
      };
      await expect(adapters.resolveAttachmentLakeAccess()).resolves.toBe(lakeAccess);
      expect(mockCreateLakeAccess).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), req.logger);
    });

    it('403s a key without notebooks:write before the handler runs', async () => {
      keyWithScopes([ApiKeyScope.READ_FILES]);
      const { req, res } = fire({ method: 'PUT', body: { name: 'x' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(mockUpdateSession).not.toHaveBeenCalled();
    });

    it('forwards includeLibraryFiles: false to updateSession and 422s a non-boolean one', async () => {
      keyWithScopes([ApiKeyScope.WRITE_NOTEBOOKS]);
      mockUpdateSession.mockResolvedValue({
        id: 'sess-1',
        name: 'n',
        userId: 'user-1',
        includeLibraryFiles: false,
        firstCreated: new Date('2026-01-01T00:00:00Z'),
        lastUpdated: new Date('2026-01-02T00:00:00Z'),
      });
      const ok = fire({ method: 'PUT', body: { includeLibraryFiles: false } });
      await handler(ok.req, ok.res);
      expect(ok.res._getStatusCode()).toBe(200);
      expect(mockUpdateSession.mock.calls[0][1]).toMatchObject({ includeLibraryFiles: false });
      expect(ok.res._getJSONData()).toMatchObject({ includeLibraryFiles: false });

      mockUpdateSession.mockClear();
      const bad = fire({ method: 'PUT', body: { includeLibraryFiles: 'no' } });
      await handler(bad.req, bad.res);
      expect(bad.res._getStatusCode()).toBe(422);
      expect(mockUpdateSession).not.toHaveBeenCalled();
    });

    it('422s a malformed body without calling updateSession (contract validation ran)', async () => {
      keyWithScopes([ApiKeyScope.WRITE_NOTEBOOKS]);
      const { req, res } = fire({ method: 'PUT', body: { forceKnowledgeRetrieval: 'not-a-boolean' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(mockUpdateSession).not.toHaveBeenCalled();
    });

    // Proves auth is actually wired into THIS route, not just into the adapter in
    // isolation (defineNextRoute.test.ts covers the adapter with a fixture contract).
    it('401s an unauthenticated PUT before the handler runs', async () => {
      const { req, res } = fire({ method: 'PUT', apiKey: null, body: { name: 'x' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(401);
      expect(mockUpdateSession).not.toHaveBeenCalled();
    });

    // id is addressed via the URL path (validatedParams), never the body - a body
    // id must be silently ignored, not smuggled through as the update target.
    it('ignores an id sent in the body, using only the path id', async () => {
      keyWithScopes([ApiKeyScope.WRITE_NOTEBOOKS]);
      mockUpdateSession.mockResolvedValue({
        id: 'sess-1',
        name: 'renamed',
        userId: 'user-1',
        firstCreated: new Date('2026-01-01T00:00:00Z'),
        lastUpdated: new Date('2026-01-02T00:00:00Z'),
      });
      const { req, res } = fire({ method: 'PUT', body: { id: 'sneaky-other-id', name: 'renamed' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockUpdateSession).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: 'sess-1' }),
        expect.anything()
      );
    });
  });

  describe('DELETE', () => {
    it('runs the grant cascade inside a transaction', async () => {
      // Asserting the call alone would pass on a route that opened a transaction and then ran the
      // cascade outside it, which is the shape that actually leaves files half-rewritten. So the
      // service records whether it was reached from within the callback.
      let inTransaction = false;
      let cascadeSawTransaction: boolean | null = null;
      mockWithTransaction.mockImplementation(async (fn: (s: unknown) => unknown) => {
        inTransaction = true;
        try {
          return await fn(undefined);
        } finally {
          inTransaction = false;
        }
      });
      mockDeleteSession.mockImplementation(async () => {
        cascadeSawTransaction = inTransaction;
        return { id: 'other-session' };
      });

      const { req, res } = fire({ method: 'DELETE' });
      await handler(req, res);

      expect(res._getStatusCode()).toBe(200);
      expect(mockWithTransaction).toHaveBeenCalledTimes(1);
      expect(cascadeSawTransaction).toBe(true);
    });

    it('fences committed recipients before unpublishing or media cleanup', async () => {
      mockDeleteSession.mockImplementationOnce(
        async (
          _user: unknown,
          _params: unknown,
          adapters: {
            onAccessRemoved: (ids: string[]) => void;
          }
        ) => {
          expect(mockRescope).not.toHaveBeenCalled();
          adapters.onAccessRemoved(['actual-recipient']);
          return { id: 'other-session' };
        }
      );
      const { req, res } = fire({ method: 'DELETE' });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockRescope).toHaveBeenCalledWith(['actual-recipient'], expect.anything());
      expect(mockRescope.mock.invocationCallOrder[0]).toBeLessThan(mockUnpublish.mock.invocationCallOrder[0]);
      expect(mockRescope.mock.invocationCallOrder[0]).toBeLessThan(mockPurgeMedia.mock.invocationCallOrder[0]);
    });

    it('deletes the session by the path id and returns the new last-notebook id', async () => {
      mockDeleteSession.mockResolvedValue({ id: 'other-session' });
      const { req, res } = fire({ method: 'DELETE' });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockDeleteSession).toHaveBeenCalledWith('user-1', { id: 'sess-1' }, expect.anything());
      expect(res._getJSONData()).toEqual({ newLastNotebookId: 'other-session' });
      expect(mockLogEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: SessionEvents.DELETE_SESSION, metadata: { sessionId: 'sess-1' } }),
        expect.anything()
      );
    });

    it("takes down the owner's pages published from the deleted notebook", async () => {
      mockDeleteSession.mockResolvedValue({ id: 'other-session' });
      const { req, res } = fire({ method: 'DELETE' });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockUnpublish).toHaveBeenCalledWith(
        'user-1',
        { kind: 'reply', sessionIds: ['sess-1'] },
        expect.anything()
      );
    });

    it('still returns 200 with the new last-notebook id when the unpublish fails', async () => {
      mockDeleteSession.mockResolvedValue({ id: 'other-session' });
      mockUnpublish.mockRejectedValue(new Error('publish db down'));
      const { req, res } = fire({ method: 'DELETE' });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData()).toEqual({ newLastNotebookId: 'other-session' });
      expect(mockLogEvent).toHaveBeenCalled();
    });

    it("purges the deleted notebook's generated media after the delete commits", async () => {
      let committed = false;
      mockWithTransaction.mockImplementation(async (fn: (s: unknown) => unknown) => {
        const result = await fn(undefined);
        committed = true;
        return result;
      });
      mockPurgeMedia.mockImplementation(async () => {
        expect(committed).toBe(true);
      });
      mockDeleteSession.mockResolvedValue({ id: 'other-session' });
      const { req, res } = fire({ method: 'DELETE' });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockPurgeMedia).toHaveBeenCalledTimes(1);
      expect(mockPurgeMedia).toHaveBeenCalledWith(['sess-1'], expect.anything());
    });

    it('purges no media when the delete is refused or conflicts', async () => {
      mockDeleteSession.mockRejectedValueOnce(new NotFoundError('Session not found'));
      const first = fire({ method: 'DELETE' });
      await handler(first.req, first.res);
      expect(first.res._getStatusCode()).toBe(404);
      mockDeleteSession.mockRejectedValueOnce(new ConcurrencyConflictError('FabFile'));
      const second = fire({ method: 'DELETE' });
      await handler(second.req, second.res);
      expect(second.res._getStatusCode()).toBe(409);
      expect(mockPurgeMedia).not.toHaveBeenCalled();
    });

    it('unpublishes nothing when the delete is refused', async () => {
      mockDeleteSession.mockRejectedValue(new NotFoundError('Session not found'));
      const { req, res } = fire({ method: 'DELETE' });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(404);
      expect(mockUnpublish).not.toHaveBeenCalled();
    });

    it('returns a null newLastNotebookId when no session remains', async () => {
      mockDeleteSession.mockResolvedValue(undefined);
      const { req, res } = fire({ method: 'DELETE' });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData()).toEqual({ newLastNotebookId: null });
    });

    it('maps a mid-cascade ConcurrencyConflictError to the 409 the contract documents', async () => {
      mockDeleteSession.mockRejectedValue(new ConcurrencyConflictError('FabFile'));
      const { req, res } = fire({ method: 'DELETE' });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(409);
      expect(mockLogEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: SessionEvents.DELETE_SESSION }),
        expect.anything()
      );
    });

    describe('from a key with an exposure ceiling (an MCP key)', () => {
      const MCP_KEY_ID = '65f000000000000000000abc';
      beforeEach(() => {
        mockValidate.mockResolvedValue({
          isValid: true,
          keyId: MCP_KEY_ID,
          userId: 'user-1',
          scopes: [ApiKeyScope.WRITE_NOTEBOOKS],
          explicitScopeOnly: true,
          exposureCeiling: 'private',
          rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
        });
        mockKeyExists.mockResolvedValue({ _id: MCP_KEY_ID });
      });

      it('deletes nothing and answers 202 needs_confirmation for the owner to approve', async () => {
        vi.stubEnv('APP_URL', 'https://app.example.com');
        mockFindOwnSession.mockResolvedValue({ id: 'sess-1', name: 'Plans' });
        mockCreateConfirmation.mockResolvedValue({ _id: 'conf-1', expiresAt: new Date('2026-12-14T08:00:00Z') });
        const { req, res } = fire({ method: 'DELETE' });
        await handler(req, res);
        expect(res._getStatusCode()).toBe(202);
        expect(res._getJSONData()).toMatchObject({
          status: 'needs_confirmation',
          confirmation_id: 'conf-1',
          confirm_url: expect.stringContaining('/confirm/agent-action/conf-1'),
        });
        expect(mockFindOwnSession).toHaveBeenCalledWith('sess-1', 'user-1');
        expect(mockCreateConfirmation).toHaveBeenCalledWith({
          userId: 'user-1',
          credentialKeyId: MCP_KEY_ID,
          operation: 'deleteSession',
          publicId: null,
          frozen: { params: { sessionId: 'sess-1' } },
          summary: { title: 'Plans', to: 'private' },
        });
        expect(mockDeleteSession).not.toHaveBeenCalled();
        vi.unstubAllEnvs();
      });

      // A connector's keyId is its grant id, which names no UserApiKey, so approval could never replay it.
      it('refuses a connector with 403, freezing and deleting nothing', async () => {
        mockKeyExists.mockResolvedValue(null);
        mockFindOwnSession.mockResolvedValue({ id: 'sess-1', name: 'Plans' });
        const { req, res } = fire({ method: 'DELETE' });
        await handler(req, res);
        expect(res._getStatusCode()).toBe(403);
        expect(JSON.stringify(res._getData())).toContain('A connector cannot delete notebooks');
        expect(mockKeyExists).toHaveBeenCalledWith({ _id: MCP_KEY_ID });
        expect(mockCreateConfirmation).not.toHaveBeenCalled();
        expect(mockDeleteSession).not.toHaveBeenCalled();
      });

      it('404s a notebook the user does not own without freezing anything', async () => {
        mockFindOwnSession.mockResolvedValue(null);
        const { req, res } = fire({ method: 'DELETE' });
        await handler(req, res);
        expect(res._getStatusCode()).toBe(404);
        expect(mockCreateConfirmation).not.toHaveBeenCalled();
        expect(mockDeleteSession).not.toHaveBeenCalled();
      });
    });

    it('403s a notebooks:read-only key before the handler runs', async () => {
      keyWithScopes([ApiKeyScope.READ_NOTEBOOKS]);
      const { req, res } = fire({ method: 'DELETE' });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(mockDeleteSession).not.toHaveBeenCalled();
    });

    it('401s an unauthenticated DELETE before the handler runs', async () => {
      const { req, res } = fire({ method: 'DELETE', apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(401);
      expect(mockDeleteSession).not.toHaveBeenCalled();
    });
  });

  describe('a verb the path does not serve', () => {
    it.each(['POST', 'PATCH'] as const)('405s %s with the full Allow set, before auth', async method => {
      const { req, res } = fire({ method, apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(405);
      expect(res.getHeader('Allow')).toBe('GET, HEAD, PUT, DELETE');
      expect(res._getJSONData()).toEqual(expect.objectContaining({ request_id: expect.any(String) }));
      expect(mockValidate).not.toHaveBeenCalled();
    });

    it('serves HEAD from the GET router rather than 405ing it', async () => {
      mockGetSession.mockResolvedValue({ id: 'sess-1', name: 'Untitled', userId: 'user-1' });
      const { req, res } = fire({ method: 'HEAD' });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockGetSession).toHaveBeenCalledWith('user-1', { id: 'sess-1' }, expect.anything(), expect.anything());
    });
  });
});
