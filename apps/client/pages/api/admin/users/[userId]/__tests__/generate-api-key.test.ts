import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * Three concerns on the admin key-minting endpoint:
 *
 * 1. Scope allowlist - the endpoint may mint overwatch-ingest:write (admin-provisioned) but not
 *    admin:* or cc-bridge:connect, which still have no minting path. All standard user scopes
 *    remain mintable here.
 * 2. Lake-binding screen - `preauthorizedLakeIds` is a CEILING on what the key may admit, never a
 *    grant, so an id the TARGET user cannot manage is inert rather than an escalation. The screen
 *    exists to stop that silent no-op being persisted, and to canonicalize the ids: downstream
 *    containment (unionPreauthorizedLakeAccess, the preauthorizedSet filters) is byte equality
 *    against a lake's always-lowercase `id` virtual, so an uppercase-hex id would never match.
 * 3. Canonical target id - the same byte-comparison hazard one field over; see the third describe.
 */

const LAKE_A = '0123456789abcdef01234567';
const LAKE_A_UPPER = '0123456789ABCDEF01234567';
const LAKE_B = '89abcdef0123456789abcdef';

const mockRefs = vi.hoisted(() => ({
  postHandler: null as null | ((req: any, res: any) => unknown),
  guard: null as null | ((req: unknown, res: unknown, next: () => void) => void),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: any = {
      use: (guard: (req: unknown, res: unknown, next: () => void) => void) => {
        mockRefs.guard ??= guard;
        return chain;
      },
      post: (fn: any) => {
        mockRefs.postHandler = fn;
        return chain;
      },
    };
    return chain;
  },
}));

vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (fn: any) => fn,
}));

vi.mock('@server/middlewares/csrfProtection', () => ({
  csrfProtection: () => vi.fn(),
}));

vi.mock('@bike4mind/server-utils/utils/errors', () => ({
  ForbiddenError: class ForbiddenError extends Error {},
}));

vi.mock('@bike4mind/utils', () => ({
  BadRequestError: class BadRequestError extends Error {},
}));

const mockUserFind = vi.hoisted(() => vi.fn().mockResolvedValue({ id: 'target-user', username: 'targetUser' }));
const mockLakeFind = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database', () => ({
  userRepository: { findById: (...a: unknown[]) => mockUserFind(...a) },
  // Required adapter on createUserApiKey (embed binds are validated there).
  agentRepository: { findById: vi.fn().mockResolvedValue(null) },
  dataLakeRepository: { findById: (...a: unknown[]) => mockLakeFind(...a) },
  dataLakeAccessGrantRepository: { listActiveByLakes: vi.fn().mockResolvedValue([]) },
  organizationRepository: { findIdsWithAdminRights: vi.fn().mockResolvedValue([]) },
}));

const mockRevokeKey = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock('@bike4mind/database/auth', () => ({
  userApiKeyRepository: { revokeIfNotDisabled: (...a: unknown[]) => mockRevokeKey(...a) },
}));

const mockRecordAdminAction = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: (...a: unknown[]) => mockRecordAdminAction(...a),
}));

const mockCreateKey = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ id: 'k1', name: 'key', scopes: ['notebooks:read'] })
);
const mockFilterManaged = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/services', () => ({
  userApiKeyService: { createUserApiKey: (...a: unknown[]) => mockCreateKey(...a) },
  dataLakeService: { filterStillManagedLakes: (...a: unknown[]) => mockFilterManaged(...a) },
}));

const mockLogEvent = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEvent: (...a: unknown[]) => mockLogEvent(...a),
  // Matches logEventSafe's contract: a failed write is swallowed, never rethrown.
  logEventSafe: async (event: unknown, options: unknown) => {
    try {
      await mockLogEvent(event, options);
    } catch {
      // swallowed, including a synchronous throw from a mockImplementation
    }
  },
}));

vi.mock('@bike4mind/server-utils/premium-generated/premiumApiKeyScopes.generated', () => ({
  premiumApiKeyScopes: [
    {
      value: 'acme:read',
      label: 'Acme: Read',
      description: 'Read Acme records',
      endpoints: ['GET /api/acme'],
      requiredEntitlement: 'acme:pro',
    },
  ],
}));

const targetAccess = vi.hoisted(() => ({ entitlements: new Set<string>(), bypass: false }));
const mockResolveTargetAccess = vi.hoisted(() => vi.fn());
vi.mock('@server/entitlements', () => ({ toEntitlementUser: (user: unknown) => user }));
vi.mock('@server/entitlements/apiKeyScopeAccess', () => ({
  resolveApiKeyScopeAccessForUser: mockResolveTargetAccess.mockImplementation(async () => ({
    bypass: targetAccess.bypass,
    entitlements: targetAccess.entitlements,
  })),
}));

const callbackConfig = vi.hoisted(() => ({ policy: null as null | { clientId: string; ownerUserId: string } }));
vi.mock('@bike4mind/server-utils/utils/config', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/config')>()),
  get previewOAuthCallbackPolicy() {
    return callbackConfig.policy;
  },
}));
import '../generate-api-key';
import { BadRequestError } from '@bike4mind/utils';

const activeLake = (id: string) => ({ id, status: 'active', createdByUserId: 'someone', name: id, slug: id });

// Runs the permission guard adminApi installs, then the handler, as the router would.
async function guarded(req: unknown, res: unknown) {
  mockRefs.guard!(req, res, () => {});
  return mockRefs.postHandler!(req, res);
}

function post(body: unknown, opts: { isAdmin?: boolean; userId?: string; adminPermissions?: string[] } = {}) {
  const { req, res } = createMocks({
    method: 'POST',
    query: { userId: opts.userId ?? 'target-user' },
    body,
  });
  (req as any).user = {
    id: 'caller',
    isAdmin: opts.isAdmin ?? true,
    username: 'admin-user',
    adminPermissions: opts.adminPermissions,
  };
  (req as any).ability = {};
  (req as any).ip = '127.0.0.1';
  (req as any).headers = { 'user-agent': 'test' };
  (req as any).logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { req, res };
}

describe('POST /api/admin/users/:userId/generate-api-key - contributed scope entitlement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    targetAccess.entitlements = new Set();
    targetAccess.bypass = false;
    mockUserFind.mockResolvedValue({ id: 'target-user', username: 'targetUser' });
    mockCreateKey.mockResolvedValue({ id: 'k1', name: 'key', scopes: ['acme:read'] });
    mockLogEvent.mockResolvedValue(undefined);
  });

  it('refuses a contributed scope the target does not hold the entitlement for, without minting', async () => {
    const { req, res } = post({ name: 'acme', scopes: ['acme:read', 'notebooks:read'] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/not available on the target account: acme:read/);
    expect(mockResolveTargetAccess).toHaveBeenCalledWith(expect.objectContaining({ id: 'target-user' }));
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('mints a contributed scope for a target holding its entitlement', async () => {
    targetAccess.entitlements = new Set(['acme:pro']);
    const { req, res } = post({ name: 'acme', scopes: ['acme:read'] });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(mockCreateKey).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({ scopes: ['acme:read'] }),
      expect.objectContaining({ isKnownScope: expect.any(Function) })
    );
    const adapters = mockCreateKey.mock.calls[0][2] as { isKnownScope: (value: string) => boolean };
    expect(adapters.isKnownScope('acme:read')).toBe(true);
    expect(adapters.isKnownScope('acme:write')).toBe(false);
  });

  it('does not mint when the target entitlement lookup fails', async () => {
    const failure = new Error('entitlement lookup unavailable');
    mockResolveTargetAccess.mockRejectedValueOnce(failure);
    const { req, res } = post({ name: 'acme', scopes: ['acme:read'] });

    await expect(mockRefs.postHandler!(req, res)).rejects.toBe(failure);
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('honors the target admin/developer bypass without its entitlement', async () => {
    targetAccess.bypass = true;
    const { req, res } = post({ name: 'acme', scopes: ['acme:read'] });

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(201);
    expect(mockCreateKey).toHaveBeenCalled();
  });

  it('does not resolve the target access for built-in scopes only', async () => {
    const { req, res } = post({ name: 'plain', scopes: ['notebooks:read'] });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(mockResolveTargetAccess).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/users/:userId/generate-api-key - scope allowlist guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUserFind.mockResolvedValue({ id: 'target-user', username: 'targetUser' });
    mockCreateKey.mockResolvedValue({ id: 'k1', name: 'key', scopes: ['notebooks:read'] });
    mockLogEvent.mockResolvedValue(undefined);
  });

  it('rejects non-admin callers with ForbiddenError before touching the service', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] }, { isAdmin: false });
    await expect(guarded(req, res)).rejects.toMatchObject({ statusCode: 403 });
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('rejects admin:* even from an admin caller with Scope not allowed', async () => {
    const { req, res } = post({ name: 'test', scopes: ['admin:*'] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Scope not allowed/i);
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('rejects admin:* even when mixed with valid scopes', async () => {
    const { req, res } = post({ name: 'test', scopes: ['notebooks:read', 'admin:*'] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Scope not allowed/i);
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('rejects cc-bridge:connect with Scope not allowed', async () => {
    const { req, res } = post({ name: 'bridge', scopes: ['cc-bridge:connect'] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Scope not allowed/i);
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('allows overwatch-ingest:write (admin-provisioned scope) and calls the service', async () => {
    const { req, res } = post({ name: 'ingest', scopes: ['overwatch-ingest:write'], reason: 'Internal service' });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(mockCreateKey).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({ scopes: ['overwatch-ingest:write'] }),
      expect.anything()
    );
  });

  it('allows release-notes:write for a platform-admin target', async () => {
    mockUserFind.mockResolvedValue({ id: 'target-user', username: 'targetUser', isAdmin: true });
    const { req, res } = post({ name: 'release video', scopes: ['release-notes:write'], reason: 'Internal service' });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(mockCreateKey).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({ scopes: ['release-notes:write'] }),
      expect.anything()
    );
  });

  it('refuses release-notes:write for a target who is not a platform admin, since the routes would refuse the key', async () => {
    const { req, res } = post({ name: 'release video', scopes: ['release-notes:write'] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/platform admin/i);
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('allows standard user scopes (notebooks:read) through the admin endpoint', async () => {
    const { req, res } = post({ name: 'plain', scopes: ['notebooks:read'] });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(mockCreateKey).toHaveBeenCalled();
  });

  // The service picks the per-user cap pool from metadata.createdFrom (see ApiKeyCapPool).
  it('ignores a body-supplied metadata, so an admin mint cannot claim the oauth-exchange cap pool', async () => {
    const { req, res } = post({
      name: 'plain',
      scopes: ['notebooks:read'],
      metadata: { createdFrom: 'oauth-exchange', oauthClientId: 'spoofed-client' },
    });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(mockCreateKey).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({
        metadata: expect.not.objectContaining({ oauthClientId: expect.anything() }),
      }),
      expect.anything()
    );
    expect(mockCreateKey).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({ metadata: expect.objectContaining({ createdFrom: 'dashboard' }) }),
      expect.anything()
    );
  });

  it('records the acting admin, so the key is not readable as a self-service mint', async () => {
    const { req, res } = post({ name: 'plain', scopes: ['notebooks:read'] });
    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(201);
    // The key belongs to the target user, so `userId` is theirs - the acting admin
    // is only recoverable from metadata.
    expect(mockCreateKey).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({ metadata: expect.objectContaining({ createdByUserId: 'caller' }) }),
      expect.anything()
    );
    expect(mockLogEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'target-user',
        metadata: expect.objectContaining({ createdByUserId: 'caller', createdByUsername: 'admin-user' }),
      }),
      expect.anything()
    );
  });

  it('rejects with BadRequestError when the target user does not exist', async () => {
    mockUserFind.mockResolvedValueOnce(null);
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toBeInstanceOf(BadRequestError);
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('omits preauthorizedLakeIds from the service call when not given, without reading any lake', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] });
    await mockRefs.postHandler!(req, res);
    expect(mockCreateKey).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({ preauthorizedLakeIds: undefined }),
      expect.anything()
    );
    expect(mockLakeFind).not.toHaveBeenCalled();
    expect(mockFilterManaged).not.toHaveBeenCalled();
  });

  it('treats an empty preauthorizedLakeIds array as no binding at all', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [] });
    await mockRefs.postHandler!(req, res);
    expect(mockCreateKey).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({ preauthorizedLakeIds: undefined }),
      expect.anything()
    );
    expect(mockLakeFind).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/users/:userId/generate-api-key - preauthorizedLakeIds screen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUserFind.mockResolvedValue({ id: 'target-user', username: 'targetUser' });
    mockCreateKey.mockResolvedValue({ id: 'k1', name: 'key', scopes: ['notebooks:read'] });
    mockLogEvent.mockResolvedValue(undefined);
    mockLakeFind.mockImplementation(async (id: string) => activeLake(id));
    // Default: the target manages everything handed to the screen.
    mockFilterManaged.mockImplementation(async (lakes: { id: string }[]) => lakes);
  });

  it('forwards a screened, target-managed binding to the service', async () => {
    const { req, res } = post({
      name: 'key',
      scopes: ['notebooks:read'],
      preauthorizedLakeIds: [LAKE_A, LAKE_B],
    });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(mockCreateKey).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({ preauthorizedLakeIds: [LAKE_A, LAKE_B] }),
      expect.anything()
    );
  });

  it('screens against the TARGET user, not the admin caller', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A] });
    await mockRefs.postHandler!(req, res);
    const [lakes, actorId] = mockFilterManaged.mock.calls[0];
    expect(lakes).toEqual([expect.objectContaining({ id: LAKE_A })]);
    expect(actorId).toBe('target-user');
  });

  it('wires both manage rungs into the re-check adapter', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A] });
    await mockRefs.postHandler!(req, res);
    // Both adapter members are OPTIONAL on ManageRecheckAdapter and both degrade CLOSED, so a
    // renamed or dropped key would silently deny legitimate maintainers with every other
    // assertion in this file still green. Pin the shape, not just that something was passed.
    const adapter = mockFilterManaged.mock.calls[0][2];
    expect(typeof adapter.dataLakeAccessGrants?.listActiveByLakes).toBe('function');
    expect(typeof adapter.organizations?.findIdsWithAdminRights).toBe('function');
  });

  it('screens against the canonical target id, not the raw URL segment', async () => {
    // findById casts to ObjectId so an uppercase-hex segment resolves the user, but every manage
    // rung compares the actor id byte-wise against a `type: String` field.
    mockUserFind.mockResolvedValue({ id: 'target-user', username: 'targetUser' });
    const { req, res } = post(
      { name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A] },
      { userId: 'TARGET-USER' }
    );
    await mockRefs.postHandler!(req, res);
    expect(mockFilterManaged.mock.calls[0][1]).toBe('target-user');
  });

  it('lowercases an uppercase-hex id, which would otherwise never match at session-create', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A_UPPER] });
    await mockRefs.postHandler!(req, res);
    expect(mockLakeFind).toHaveBeenCalledWith(LAKE_A);
    expect(mockCreateKey).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({ preauthorizedLakeIds: [LAKE_A] }),
      expect.anything()
    );
  });

  it('dedupes ids that differ only in case', async () => {
    const { req, res } = post({
      name: 'key',
      scopes: ['notebooks:read'],
      preauthorizedLakeIds: [LAKE_A, LAKE_A_UPPER, LAKE_A],
    });
    await mockRefs.postHandler!(req, res);
    expect(mockLakeFind).toHaveBeenCalledTimes(1);
    expect(mockCreateKey).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({ preauthorizedLakeIds: [LAKE_A] }),
      expect.anything()
    );
  });

  it('rejects a malformed lake id without reading a lake or minting', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: ['lake1'] });
    // BadRequestError specifically, not any throw: a plain Error would be mapped to a 500 by the
    // error handler and every message assertion in this file would still pass.
    await expect(mockRefs.postHandler!(req, res)).rejects.toBeInstanceOf(BadRequestError);
    expect(mockLakeFind).not.toHaveBeenCalled();
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('rejects a non-string entry', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [{ id: LAKE_A }] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Invalid data lake id/i);
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('rejects a non-array preauthorizedLakeIds', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: LAKE_A });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/must be an array/i);
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('rejects more ids than the service would accept, before spending a read per id', async () => {
    const many = Array.from({ length: 26 }, (_, i) => `0123456789abcdef${String(i).padStart(8, '0')}`);
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: many });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/At most 25/i);
    expect(mockLakeFind).not.toHaveBeenCalled();
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('caps the RAW array, so a flood of duplicates cannot drive the dedupe loop', async () => {
    // The cap has to sit before the dedupe, not after: the dedupe is itself work proportional to
    // the input, so capping the deduped result would leave the loop unbounded.
    const flood = Array.from({ length: 5000 }, (_, i) => `0123456789abcdef${String(i).padStart(8, '0')}`);
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: flood });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/At most 25/i);
    expect(mockLakeFind).not.toHaveBeenCalled();
  });

  it('rejects an id that names no lake, listing it', async () => {
    mockLakeFind.mockImplementation(async (id: string) => (id === LAKE_A ? activeLake(id) : null));
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A, LAKE_B] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(new RegExp(`Data lake not found: ${LAKE_B}`));
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('distinguishes a non-active lake from a missing one', async () => {
    // An admin picking from the lake list CAN see a draft lake, so "not found" for a lake on
    // their screen would read as a bug.
    mockLakeFind.mockImplementation(async (id: string) => ({ ...activeLake(id), status: 'draft' }));
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(new RegExp(`Data lake is not active: ${LAKE_A}`));
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('rejects an archived lake too', async () => {
    mockLakeFind.mockImplementation(async (id: string) => ({ ...activeLake(id), status: 'archived' }));
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/not active/i);
  });

  it('rejects a lake the target user does not manage, naming it, and does not mint', async () => {
    mockFilterManaged.mockResolvedValue([]);
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(
      new RegExp(`does not manage data lake\\(s\\): ${LAKE_A}`)
    );
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('keeps the managed subset out of the rejection message', async () => {
    mockFilterManaged.mockImplementation(async (lakes: { id: string }[]) => lakes.filter(l => l.id === LAKE_A));
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A, LAKE_B] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(
      new RegExp(`does not manage data lake\\(s\\): ${LAKE_B}\\.`)
    );
  });

  /**
   * The admin modal renders these messages through parseValidationError
   * (app/hooks/data/userApiKeys.ts:6-31), which splits a message containing a colon on ', ' and
   * reformats each piece as its own "field: message" pair. A comma-joined id list is therefore
   * shredded into an unreadable toast; a semicolon leaves the formatter nothing to split on. These
   * pin the separator at each of the three refusal sites so the toast cannot silently regress.
   */
  describe('multi-id refusals survive the client error formatter', () => {
    it.each([
      ['unmanaged', () => mockFilterManaged.mockResolvedValue([])],
      ['not found', () => mockLakeFind.mockResolvedValue(null)],
      [
        'not active',
        () => mockLakeFind.mockImplementation(async (id: string) => ({ ...activeLake(id), status: 'draft' })),
      ],
    ])('joins ids with a semicolon, not ", ", for a %s refusal', async (_label, arrange) => {
      arrange();
      const { req, res } = post({
        name: 'key',
        scopes: ['notebooks:read'],
        preauthorizedLakeIds: [LAKE_A, LAKE_B],
      });
      const err = await mockRefs.postHandler!(req, res).then(
        () => null,
        (e: Error) => e
      );
      expect(err).toBeInstanceOf(BadRequestError);
      expect(err!.message).toContain(`${LAKE_A}; ${LAKE_B}`);
      expect(err!.message).not.toContain(`${LAKE_A}, ${LAKE_B}`);
    });
  });

  it('warns with the admin, target and refused ids when the target manages none of them', async () => {
    mockFilterManaged.mockResolvedValue([]);
    const { req, res } = post({
      name: 'key',
      scopes: ['notebooks:read'],
      preauthorizedLakeIds: [LAKE_A, LAKE_B],
    });
    await expect(mockRefs.postHandler!(req, res)).rejects.toBeInstanceOf(BadRequestError);
    const warned = ((req as any).logger.warn as any).mock.calls[0][0] as string;
    expect(warned).toContain('"admin-user" (caller)');
    expect(warned).toContain('"targetUser" (target-user)');
    expect(warned).toContain(`${LAKE_A}; ${LAKE_B}`);
    // The 400 alone leaves no trace, so the refusal must not also be silent in the log.
    expect(((req as any).logger.info as any).mock.calls).toHaveLength(0);
  });

  it('does not warn for a miss or an inactive lake - those are operator typos, not authority reaches', async () => {
    mockLakeFind.mockResolvedValue(null);
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toBeInstanceOf(BadRequestError);
    expect(((req as any).logger.warn as any).mock.calls).toHaveLength(0);
  });

  it('escapes a forged newline in a username on the refusal warning too', async () => {
    mockFilterManaged.mockResolvedValue([]);
    mockUserFind.mockResolvedValue({
      id: 'target-user',
      username: 'victim\nAdmin nobody (0) generated API key "evil" for user someone',
    });
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toBeInstanceOf(BadRequestError);
    const warned = ((req as any).logger.warn as any).mock.calls[0][0] as string;
    expect(warned).not.toContain('\n');
    expect(warned).toContain('\\n');
  });

  it('offers no override: an unmanaged lake is refused however the body is dressed up', async () => {
    mockFilterManaged.mockResolvedValue([]);
    const { req, res } = post({
      name: 'preprovisioned',
      scopes: ['notebooks:read'],
      preauthorizedLakeIds: [LAKE_A],
      allowUnmanagedLakes: true,
    });
    await expect(mockRefs.postHandler!(req, res)).rejects.toBeInstanceOf(BadRequestError);
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('tells the operator to fix the grant rather than to bypass the screen', async () => {
    mockFilterManaged.mockResolvedValue([]);
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Grant the user access to the lake first/i);
  });

  it('names the bound lakes in the audit line', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A] });
    await mockRefs.postHandler!(req, res);
    const logged = ((req as any).logger.info as any).mock.calls[0][0] as string;
    expect(logged).toContain(`bound to data lake(s) ${LAKE_A}`);
  });

  it('leaves the audit line unchanged when no lake is bound', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] });
    await mockRefs.postHandler!(req, res);
    const logged = ((req as any).logger.info as any).mock.calls[0][0] as string;
    expect(logged).not.toContain('bound to data lake');
  });

  it('records the binding on the analytics event', async () => {
    const { req, res } = post({
      name: 'key',
      scopes: ['notebooks:read'],
      preauthorizedLakeIds: [LAKE_A, LAKE_B],
    });
    await mockRefs.postHandler!(req, res);
    expect(mockLogEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ preauthorizedLakeIds: [LAKE_A, LAKE_B] }),
      }),
      expect.anything()
    );
  });

  it('leaves the analytics lake field absent when no lake is bound', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] });
    await mockRefs.postHandler!(req, res);
    expect(mockLogEvent).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ preauthorizedLakeIds: undefined }) }),
      expect.anything()
    );
  });

  it('escapes a forged newline in the key name so it cannot fake a sibling audit entry', async () => {
    const { req, res } = post({
      name: 'ok\nAdmin nobody (0) generated API key "evil" for user victim',
      scopes: ['notebooks:read'],
      preauthorizedLakeIds: [LAKE_A],
    });
    await mockRefs.postHandler!(req, res);
    const logged = ((req as any).logger.info as any).mock.calls[0][0] as string;
    expect(logged).not.toContain('\n');
    expect(logged).toContain('\\n');
  });
});

/**
 * The target id is canonicalized once, off `targetUser.id`, and used for the mint as well as the
 * lake screen. `userRepository.findById` casts to ObjectId and so resolves the user under any hex
 * casing, but `UserApiKeyModel.userId` is `type: String`: a key minted under a non-canonical
 * segment authenticates (apiKeyAuth casts too) and is then invisible to every byte-exact
 * owner-scoped query - findByUserId, countActiveByUserId, findByUserIdAndId.
 */
describe('POST /api/admin/users/:userId/generate-api-key - canonical target id', () => {
  const SEGMENT_UPPER = '0123456789ABCDEF01234567';
  const CANONICAL = '0123456789abcdef01234567';

  beforeEach(() => {
    vi.clearAllMocks();
    mockUserFind.mockResolvedValue({ id: CANONICAL, username: 'targetUser' });
    mockCreateKey.mockResolvedValue({ id: 'k1', name: 'key', scopes: ['notebooks:read'] });
    mockLogEvent.mockResolvedValue(undefined);
  });

  it('mints under the resolved user id, not the raw URL segment', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] }, { userId: SEGMENT_UPPER });
    await mockRefs.postHandler!(req, res);
    expect(mockUserFind).toHaveBeenCalledWith(SEGMENT_UPPER);
    expect(mockCreateKey).toHaveBeenCalledWith(CANONICAL, expect.anything(), expect.anything());
  });

  it('attributes the analytics event to the resolved user id', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] }, { userId: SEGMENT_UPPER });
    await mockRefs.postHandler!(req, res);
    expect(mockLogEvent).toHaveBeenCalledWith(expect.objectContaining({ userId: CANONICAL }), expect.anything());
  });

  it('records the resolved user id on the audit line', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] }, { userId: SEGMENT_UPPER });
    await mockRefs.postHandler!(req, res);
    const logged = ((req as any).logger.info as any).mock.calls[0][0] as string;
    expect(logged).toContain(CANONICAL);
    expect(logged).not.toContain(SEGMENT_UPPER);
  });

  it('screens the lake binding against the resolved user id', async () => {
    mockLakeFind.mockImplementation(async (id: string) => activeLake(id));
    mockFilterManaged.mockImplementation(async (lakes: { id: string }[]) => lakes);
    const { req, res } = post(
      { name: 'key', scopes: ['notebooks:read'], preauthorizedLakeIds: [LAKE_A] },
      { userId: SEGMENT_UPPER }
    );
    await mockRefs.postHandler!(req, res);
    expect(mockFilterManaged.mock.calls[0][1]).toBe(CANONICAL);
  });

  it('escapes a forged newline in either username so it cannot fake a sibling audit entry', async () => {
    mockUserFind.mockResolvedValue({
      id: CANONICAL,
      username: 'victim\nAdmin nobody (0) generated API key "evil" for user someone',
    });
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] });
    (req as any).user.username = 'admin\nforged';
    await mockRefs.postHandler!(req, res);
    const logged = ((req as any).logger.info as any).mock.calls[0][0] as string;
    expect(logged).not.toContain('\n');
    expect(logged).toContain('\\n');
  });
});

describe('POST /api/admin/users/:userId/generate-api-key - admin audit', () => {
  const RAW_KEY = 'b4m_live_secret_value';

  beforeEach(() => {
    vi.clearAllMocks();
    mockUserFind.mockResolvedValue({ id: 'target-user', username: 'targetUser', email: 'target@example.com' });
    mockCreateKey.mockResolvedValue({
      id: 'k1',
      name: 'key',
      key: RAW_KEY,
      keyPrefix: 'b4m_live',
      scopes: ['notebooks:read'],
    });
    mockRecordAdminAction.mockResolvedValue(null);
  });

  it('records user.api_key.generated against the key owner with the key id but never the key', async () => {
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] });
    await mockRefs.postHandler!(req, res);

    expect(res.statusCode).toBe(201);
    expect(mockRecordAdminAction).toHaveBeenCalledTimes(1);
    expect(mockRecordAdminAction).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'user.api_key.generated',
        target: { kind: 'user', id: 'target-user', displayName: 'target@example.com' },
        details: expect.objectContaining({ keyId: 'k1', keyPrefix: 'b4m_live', scopes: ['notebooks:read'] }),
      })
    );
    expect(JSON.stringify(mockRecordAdminAction.mock.calls[0][1])).not.toContain(RAW_KEY);
    expect(mockRevokeKey).not.toHaveBeenCalled();
  });

  it('revokes the unseen key and fails the request when the audit write fails', async () => {
    mockRecordAdminAction.mockRejectedValueOnce(new Error('audit down'));
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] });

    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow('audit down');

    expect(mockCreateKey).toHaveBeenCalled();
    expect(mockRevokeKey).toHaveBeenCalledWith('k1', 'caller', expect.any(String));
    expect(res._getData()).toBe('');
    expect(mockLogEvent).not.toHaveBeenCalled();
  });

  it('attributes the revoke to the real admin when acting under impersonation', async () => {
    mockRecordAdminAction.mockRejectedValueOnce(new Error('audit down'));
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] });
    (req as any).user.impersonatedBy = 'real-admin';

    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow('audit down');

    expect(mockRevokeKey).toHaveBeenCalledWith('k1', 'real-admin', expect.any(String));
  });

  it('still surfaces the audit failure and logs the live key when the revoke also fails', async () => {
    mockRecordAdminAction.mockRejectedValueOnce(new Error('audit down'));
    mockRevokeKey.mockRejectedValueOnce(new Error('revoke down'));
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] });

    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow('audit down');

    expect((req as unknown as { logger: { error: ReturnType<typeof vi.fn> } }).logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ keyId: 'k1' })
    );
  });
});

describe('POST /api/admin/users/:userId/generate-api-key - reason for admin-provisioned scopes', () => {
  const REASON = 'Partner integration: game server credit grants';

  beforeEach(() => {
    vi.clearAllMocks();
    mockUserFind.mockResolvedValue({ id: 'target-user', username: 'targetUser', email: 'target@example.com' });
    mockCreateKey.mockResolvedValue({ id: 'k1', name: 'rewards', keyPrefix: 'b4m_live', scopes: ['rewards:grant'] });
    mockRecordAdminAction.mockResolvedValue(null);
    mockLogEvent.mockResolvedValue(undefined);
  });

  it('refuses an admin-provisioned scope with no reason, before minting', async () => {
    const { req, res } = post({ name: 'rewards', scopes: ['rewards:grant'] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/reload the page/i);
    expect(mockCreateKey).not.toHaveBeenCalled();
    expect(mockRecordAdminAction).not.toHaveBeenCalled();
  });

  it('refuses a reason shorter than the shared minimum', async () => {
    const { req, res } = post({ name: 'rewards', scopes: ['rewards:grant'], reason: 'ok' });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/at least 5/i);
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it.each(['overwatch-ingest:write', 'qa:ingest', 'rewards:grant'])('requires a reason for %s', async scope => {
    const { req, res } = post({ name: 'svc', scopes: [scope] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/reload the page/i);
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('stores the reason on the audit entry', async () => {
    const { req, res } = post({ name: 'rewards', scopes: ['rewards:grant'], reason: `  ${REASON}  ` });
    await mockRefs.postHandler!(req, res);

    expect(res.statusCode).toBe(201);
    expect(mockRecordAdminAction).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'user.api_key.generated',
        reason: REASON,
        details: expect.objectContaining({ name: 'rewards', scopes: ['rewards:grant'] }),
      })
    );
  });

  it('keeps the reason optional for self-service scopes', async () => {
    mockCreateKey.mockResolvedValue({ id: 'k1', name: 'key', keyPrefix: 'b4m_live', scopes: ['notebooks:read'] });
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'] });
    await mockRefs.postHandler!(req, res);

    expect(res.statusCode).toBe(201);
    expect(mockRecordAdminAction).toHaveBeenCalledWith(req, expect.objectContaining({ reason: undefined }));
  });

  it('records an optional reason given for self-service scopes', async () => {
    mockCreateKey.mockResolvedValue({ id: 'k1', name: 'key', keyPrefix: 'b4m_live', scopes: ['notebooks:read'] });
    const { req, res } = post({ name: 'key', scopes: ['notebooks:read'], reason: REASON });
    await mockRefs.postHandler!(req, res);

    expect(mockRecordAdminAction).toHaveBeenCalledWith(req, expect.objectContaining({ reason: REASON }));
  });
});

describe('POST /api/admin/users/:userId/generate-api-key - delegated admins', () => {
  const BODY = { name: 'key', scopes: ['notebooks:read'] };
  const both = ['keys:revoke', 'users:impersonate'];

  beforeEach(() => {
    vi.clearAllMocks();
    mockUserFind.mockResolvedValue({ id: 'target-user', username: 'targetUser' });
    mockCreateKey.mockResolvedValue({ id: 'k1', name: 'key', scopes: ['notebooks:read'] });
    mockLogEvent.mockResolvedValue(undefined);
  });

  it('refuses a delegate without keys:revoke before any read', async () => {
    const { req, res } = post(BODY, { isAdmin: false, adminPermissions: ['users:impersonate'] });
    await expect(guarded(req, res)).rejects.toMatchObject({
      statusCode: 403,
      message: 'Missing permission: keys:revoke',
    });
    expect(mockUserFind).not.toHaveBeenCalled();
  });

  it('refuses keys:revoke alone, since the key is a working credential for the target', async () => {
    const { req, res } = post(BODY, { isAdmin: false, adminPermissions: ['keys:revoke'] });
    await expect(guarded(req, res)).rejects.toMatchObject({ message: 'Missing permission: users:impersonate' });
    expect(mockUserFind).not.toHaveBeenCalled();
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('lets a delegate holding both permissions mint a key for a non-admin user', async () => {
    const { req, res } = post(BODY, { isAdmin: false, adminPermissions: both });
    await guarded(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(mockCreateKey).toHaveBeenCalled();
  });

  it('refuses a delegate on an admin user without minting', async () => {
    mockUserFind.mockResolvedValue({ id: 'target-user', username: 'targetUser', adminPermissions: ['support:read'] });
    const { req, res } = post(BODY, { isAdmin: false, adminPermissions: both });
    await expect(guarded(req, res)).rejects.toMatchObject({ statusCode: 403 });
    expect(mockCreateKey).not.toHaveBeenCalled();
  });

  it('keeps admin-provisioned scopes to full administrators', async () => {
    const body = { name: 'ingest', scopes: ['overwatch-ingest:write'], reason: 'Internal service' };
    const { req, res } = post(body, { isAdmin: false, adminPermissions: both });
    await expect(guarded(req, res)).rejects.toThrow(/Only full administrators can create API keys/);
    expect(mockCreateKey).not.toHaveBeenCalled();
  });
});

describe('admin callback key mint', () => {
  const body = {
    name: 'callback',
    scopes: ['oauth-callbacks:write'],
    oauthCallbackClientId: 'b4m_sample_1234abcd',
    expiresAt: '2099-01-01T00:00:00.000Z',
    reason: 'Preview callback automation',
  };
  beforeEach(() => {
    vi.clearAllMocks();
    callbackConfig.policy = { clientId: 'b4m_sample_1234abcd', ownerUserId: 'target-user' };
    mockUserFind.mockResolvedValue({ id: 'target-user', username: 'target', isAdmin: true });
    mockCreateKey.mockResolvedValue({ id: 'k1', name: 'callback', keyPrefix: 'prefix', scopes: body.scopes });
  });
  it('mints only with trusted policy and includes binding in strict audit', async () => {
    const { req, res } = post(body);
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(mockCreateKey).toHaveBeenCalledWith(
      'target-user',
      expect.objectContaining({ oauthCallbackClientId: body.oauthCallbackClientId }),
      expect.objectContaining({ callbackMintPolicy: callbackConfig.policy })
    );
    expect(mockRecordAdminAction).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        details: expect.objectContaining({ oauthCallbackClientId: body.oauthCallbackClientId }),
      })
    );
  });
  it.each([
    { policy: null },
    { policy: { clientId: 'b4m_other_1234abcd', ownerUserId: 'target-user' } },
    { policy: { clientId: 'b4m_sample_1234abcd', ownerUserId: 'other' } },
    { targetAdmin: false },
    { actorAdmin: false },
    { patch: { reason: '' } },
    { patch: { expiresAt: undefined } },
    { patch: { expiresAt: 'invalid' } },
    { patch: { expiresAt: '2000-01-01' } },
    { patch: { oauthCallbackClientId: undefined } },
    { patch: { scopes: ['oauth-callbacks:write', 'notebooks:read'] } },
    { patch: { scopes: ['notebooks:read'] } },
    { patch: { organizationId: 'org' } },
    { patch: { preauthorizedLakeIds: [] } },
    { patch: { callbackMintPolicy: {} } },
  ])('full_admin_reason_and_enabled_policy_required %j', async test => {
    if ('policy' in test) callbackConfig.policy = test.policy!;
    if ('targetAdmin' in test)
      mockUserFind.mockResolvedValue({ id: 'target-user', username: 'target', isAdmin: false });
    const { req, res } = post({ ...body, ...test.patch }, { isAdmin: test.actorAdmin ?? true });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow();
    expect(mockCreateKey).not.toHaveBeenCalled();
  });
  afterEach(() => {
    callbackConfig.policy = null;
  });
});
