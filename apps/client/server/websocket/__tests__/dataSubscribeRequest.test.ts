import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  CHAT_MESSAGE_WITHHELD_FIELDS,
  OWNER_ONLY_CHAT_MESSAGE_FIELDS,
  OWNER_ONLY_PROMPT_META_PROJECTION_PATHS,
  SERVER_OWNED_SESSION_FIELDS,
  SERVER_OWNED_SESSION_ORIGIN_FIELDS,
  toSafeOrganization,
} from '@bike4mind/common';

/**
 * Regression test for the WS subscribe handler's rotation-grace wiring: this path
 * used to compute `isBefore(now + 1 day)` inline, which is true for any past rotation
 * and so trusted a retired JWT_SECRET indefinitely (see secretRotationGrace.ts). Now
 * it delegates to the shared helper - this pins that the helper's return value is what
 * decides whether `previousSecret` is passed to `verifyToken`.
 *
 * Scope: only the previousSecret-selection wiring. `verifyToken` is stubbed to throw
 * immediately after being called, so the (unrelated) collection-scope resolution logic
 * further down the handler never runs and doesn't need mocking.
 */

const mockWithSpaceReach = vi.hoisted(() => vi.fn(async (u: unknown) => u));
vi.mock('@bike4mind/server-utils/auth/spaceReach', () => ({ withSpaceReach: mockWithSpaceReach }));

vi.mock('@aws-sdk/client-apigatewaymanagementapi', () => ({
  GoneException: class GoneException extends Error {},
}));

vi.mock('@bike4mind/common', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/common')>()),
  DataSubscribeRequestAction: { parse: (x: unknown) => x },
}));

/**
 * Derived, never hand-listed: this is the second place the quest exclusion is asserted
 * (dataSubscribeFieldLimits.test.ts is the first), and a literal copy here is what made this file
 * go red when the projection grew citables.metadata.fullContext. A new owner-only path now lands
 * in both expectations for free.
 */
const serverOnlyQuestExclusions = Object.fromEntries(CHAT_MESSAGE_WITHHELD_FIELDS.map(field => [field, false]));

const expectedQuestExclusions = {
  ...Object.fromEntries(
    [...OWNER_ONLY_PROMPT_META_PROJECTION_PATHS, ...OWNER_ONLY_CHAT_MESSAGE_FIELDS].map(path => [path, false])
  ),
  ...serverOnlyQuestExclusions,
};

const mockFindModelByCollectionName = vi.fn();
const mockUpsertSubscriber = vi.fn();
const mockRemoveConnectionSubscribers = vi.fn();
// The registered Connection row the handler requires; a test overrides it to null or another user.
const mockFindRoles = vi.fn();
let connectionRow: { userId: string } | null = { userId: 'caller-1' };
const mockConnectionFindOne = vi.fn(() => ({ lean: async () => connectionRow }));
const mockCloseConnection = vi.fn(async () => undefined);
vi.mock('@bike4mind/server-utils/websocket/closeConnection', () => ({
  closeConnection: (...args: unknown[]) => mockCloseConnection(...(args as [])),
}));
// The enforceMFA gate in verifyWsAccessToken is covered in its own test; inert here.
vi.mock('@bike4mind/server-utils/auth/mfaEnforcement', () => ({
  isMfaEnrollmentOwed: async () => false,
  MFA_ENROLLMENT_REQUIRED_MESSAGE: 'MFA enrollment required.',
}));
vi.mock('@bike4mind/database', () => ({
  Connection: { findOne: (...args: unknown[]) => mockConnectionFindOne(...(args as [])) },
  AdminSettings: { collection: { collectionName: 'adminsettings' } },
  ApiKey: { collection: { collectionName: 'apikeys' } },
  AppFile: { collection: { collectionName: 'appfiles' } },
  Artifact: { collection: { collectionName: 'artifacts' } },
  ArtifactVersion: { collection: { collectionName: 'artifactversions' } },
  FabFile: { collection: { collectionName: 'fabfiles' } },
  findModelByCollectionName: (...args: unknown[]) => mockFindModelByCollectionName(...args),
  Inbox: { collection: { collectionName: 'inboxes' } },
  Invite: { collection: { collectionName: 'invites' } },
  mongoose: { isValidObjectId: (id: unknown) => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id) },
  Organization: { collection: { collectionName: 'organizations' }, findById: vi.fn() },
  Project: { collection: { collectionName: 'projects' } },
  Quest: { collection: { collectionName: 'quests' } },
  realtimeConnectionRepository: {
    upsertSubscriber: (...args: unknown[]) => mockUpsertSubscriber(...args),
    removeConnectionSubscribers: (...args: unknown[]) => mockRemoveConnectionSubscribers(...args),
  },
  User: { findById: vi.fn(), collection: { collectionName: 'users' } },
  adminRoleRepository: { findByIds: (...args: unknown[]) => mockFindRoles(...args) },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  Organization: { collection: { collectionName: 'organizations' }, findById: vi.fn() },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  User: { findById: vi.fn(), collection: { collectionName: 'users' } },
}));
vi.mock('@bike4mind/database/models/infra/admin/AdminRoleModel', () => ({
  adminRoleRepository: { findByIds: (...args: unknown[]) => mockFindRoles(...args) },
}));

const mockSessionFind = vi.fn();
vi.mock('@bike4mind/database/auth', () => ({
  Session: { find: (...args: unknown[]) => mockSessionFind(...args), collection: { collectionName: 'sessions' } },
}));

vi.mock('@casl/mongoose', () => ({
  // Real callers chain `.ofType(SomeModel)` off this - the scope-resolution branches this file
  // doesn't exercise never read the return value, so a fixed no-op shape covers every call site.
  accessibleBy: vi.fn().mockReturnValue({ ofType: vi.fn().mockReturnValue({}) }),
}));

vi.mock('@bike4mind/server-utils/models/Subscription', () => ({
  Subscription: { collection: { collectionName: 'subscriptions' } },
}));

vi.mock('@server/websocket/subscriptionScopes', () => ({
  adminSettingsSubscriptionScope: vi.fn(),
  inviteSubscriptionScope: vi.fn(),
}));

// The real classes: the account-state gate throws @bike4mind/common's errors, so a stand-in class would never match.
vi.mock('@bike4mind/server-utils/utils/errors', async () => {
  const { BadRequestError, ForbiddenError, NotFoundError, UnauthorizedError } = await import('@bike4mind/common');
  return { BadRequestError, ForbiddenError, NotFoundError, UnauthorizedError };
});

vi.mock('@bike4mind/server-utils/websocket/utils', () => ({
  sendToConnection: vi.fn(),
  withWebSocketContext: vi.fn(
    (handler: (event: unknown, context: unknown, logger: unknown) => Promise<unknown>) => handler
  ),
}));

vi.mock('@bike4mind/server-utils/auth/ability', () => ({
  default: vi.fn(),
}));

const mockFindByKeyName = vi.fn();
vi.mock('@bike4mind/database/models/infra/security/SecretRotationModel', () => ({
  secretRotationRepository: { findByKeyNameWithSecret: (...args: unknown[]) => mockFindByKeyName(...args) },
}));

const mockIsWithinGraceWindow = vi.fn();
vi.mock('@bike4mind/server-utils/auth/secretRotationGrace', () => ({
  isRotatedSecretWithinGraceWindow: (...args: unknown[]) => mockIsWithinGraceWindow(...args),
}));

const mockVerifyToken = vi.fn();
vi.mock('@server/auth/tokenGenerator', () => ({
  authTokenGenerator: { verifyToken: (...args: unknown[]) => mockVerifyToken(...args) },
}));

vi.mock('sst', () => ({
  Resource: new Proxy({} as Record<string, unknown>, {
    get(_, key) {
      return new Proxy({}, { get: () => `mock-${String(key)}` });
    },
  }),
}));

import { func } from '../dataSubscribeRequest';
import ability from '@bike4mind/server-utils/auth/ability';
import { hasAdminPermission } from '@bike4mind/common';
import { sendToConnection } from '@bike4mind/server-utils/websocket/utils';
import { Organization, Project, User } from '@bike4mind/database';
import { accessibleBy } from '@casl/mongoose';
import { adminSettingsSubscriptionScope, inviteSubscriptionScope } from '@server/websocket/subscriptionScopes';
import { ForbiddenError, UnauthorizedError } from '@bike4mind/server-utils/utils/errors';

const baseEvent = (accessToken = 'token-123') => ({
  requestContext: { connectionId: 'conn-1' },
  body: JSON.stringify({
    action: 'subscribe_query',
    accessToken,
    subscriptionId: 'sub-1',
    collectionName: 'quests',
    query: {},
    fields: {},
    fetchInitialData: false,
  }),
});
const noopLogger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };

describe('catalog signal initial delivery ordering', () => {
  const orgId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const trace: string[] = [];
  const row = { _id: orgId, id: orgId, toJSON: () => ({ _id: orgId, id: orgId, modelPolicy: null }) };
  let rows: Promise<Array<typeof row>>;
  let initialReadFailure: Error | undefined;
  const find = vi.fn((query: Record<string, unknown>) => ({
    setOptions: () => ({
      cast: () => query,
      then: (resolve: (value: Array<typeof row>) => unknown, reject: (error: unknown) => unknown) => {
        trace.push('find');
        return (initialReadFailure ? Promise.reject(initialReadFailure) : rows).then(resolve, reject);
      },
    }),
  }));
  const runHandler = func as unknown as (event: unknown, context: unknown, logger: unknown) => Promise<unknown>;
  const invoke = (overrides: Record<string, unknown> = {}) =>
    runHandler(
      {
        requestContext: { connectionId: 'conn-1' },
        body: JSON.stringify({
          action: 'subscribe_query',
          accessToken: 'token-123',
          subscriptionId: 'catalog',
          collectionName: 'organizations',
          query: { _id: orgId },
          fields: {},
          fetchInitialData: true,
          initialDataAfterSubscribe: true,
          ...overrides,
        }),
      },
      {},
      noopLogger
    );

  beforeEach(() => {
    vi.clearAllMocks();
    trace.length = 0;
    connectionRow = { userId: 'caller-1' };
    mockConnectionFindOne.mockImplementation(() => ({ lean: async () => connectionRow }));
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'caller-1' });
    vi.mocked(User.findById).mockResolvedValue({ _id: 'caller-1', id: 'caller-1', tokenVersion: undefined } as never);
    vi.mocked(Organization.findById).mockResolvedValue(null);
    mockFindModelByCollectionName.mockReturnValue({ find });
    rows = Promise.resolve([row]);
    initialReadFailure = undefined;
    mockUpsertSubscriber.mockReset().mockImplementation(async () => {
      trace.push('upsert');
    });
    vi.mocked(sendToConnection)
      .mockReset()
      .mockImplementation(async () => {
        trace.push('send');
      });
    mockRemoveConnectionSubscribers.mockResolvedValue(undefined);
    mockCloseConnection.mockResolvedValue(undefined);
  });

  it.each([false, true])(
    'does not expose an internal activity report collection through registration (admin=%s)',
    async isAdmin => {
      vi.mocked(User.findById).mockResolvedValue({
        _id: 'caller-1',
        id: 'caller-1',
        isAdmin,
        tokenVersion: undefined,
      } as never);
      await expect(
        invoke({ collectionName: 'activityinsightsreports', query: {}, initialDataAfterSubscribe: false })
      ).rejects.toThrow('Invalid collectionName: activityinsightsreports');
      expect(mockFindModelByCollectionName).not.toHaveBeenCalled();
      expect(mockUpsertSubscriber).not.toHaveBeenCalled();
      expect(find).not.toHaveBeenCalled();
    }
  );

  it.each(['org_artifacts', 'org_artifact_versions', 'org_artifact_roles'])(
    'does not expose %s, whose access rules this handler cannot apply',
    async collectionName => {
      await expect(invoke({ collectionName, query: {}, initialDataAfterSubscribe: false })).rejects.toThrow(
        `Invalid collectionName: ${collectionName}`
      );
      expect(mockUpsertSubscriber).not.toHaveBeenCalled();
      expect(find).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])('preserves generic order and opts signal delivery in explicitly (flag=%s)', async flag => {
    await invoke({ initialDataAfterSubscribe: flag });
    expect(trace).toEqual(flag ? ['find', 'upsert', 'send'] : ['find', 'send', 'upsert']);
    expect(mockUpsertSubscriber.mock.calls[0][0]).toMatchObject({
      collectionName: 'organizations',
      query: { $and: [{ _id: orgId }, {}] },
    });
  });

  it('keeps an existing same-id subscriber untouched when the initial read fails', async () => {
    const failure = new Error('initial read unavailable');
    initialReadFailure = failure;
    await expect(invoke()).rejects.toBe(failure);
    expect(mockUpsertSubscriber).not.toHaveBeenCalled();
    expect(mockRemoveConnectionSubscribers).not.toHaveBeenCalled();
    expect(sendToConnection).toHaveBeenCalledWith(
      'conn-1',
      expect.any(String),
      expect.objectContaining({ action: 'data_subscribe_error' })
    );
  });

  it.each([false, true])(
    'does not deliver after the connection ends during the initial read (signal order: %s)',
    async flag => {
      let resolve: ((value: Array<typeof row>) => void) | undefined;
      rows = new Promise(resolveRows => {
        resolve = resolveRows;
      });
      const pending = invoke({ initialDataAfterSubscribe: flag });
      await vi.waitFor(() => expect(trace).toContain('find'));
      connectionRow = null;
      resolve?.([row]);
      await expect(pending).rejects.toBeInstanceOf(UnauthorizedError);
      expect(mockUpsertSubscriber).not.toHaveBeenCalled();
      expect(sendToConnection).not.toHaveBeenCalled();
      expect(mockRemoveConnectionSubscribers).toHaveBeenCalledWith('conn-1');
    }
  );

  it('checks a queued initial send before it enters the transport', async () => {
    rows = Promise.resolve(
      Array.from({ length: 51 }, (_, index) => {
        const id = index.toString(16).padStart(24, '0');
        return { _id: id, id, toJSON: () => ({ _id: id, id, modelPolicy: null }) };
      })
    );
    let release!: () => void;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    vi.mocked(sendToConnection).mockImplementation(async () => {
      await held;
    });
    const pending = invoke({ collectionName: 'projects', query: {}, initialDataAfterSubscribe: false });
    try {
      await vi.waitFor(() => expect(sendToConnection).toHaveBeenCalledTimes(50));
      connectionRow = null;
    } finally {
      release();
    }
    await expect(pending).rejects.toBeInstanceOf(UnauthorizedError);
    expect(sendToConnection).toHaveBeenCalledTimes(50);
    expect(mockUpsertSubscriber).not.toHaveBeenCalled();
    // One failed check ends the delivery: the rows still queued are not each checked and backed out.
    expect(mockRemoveConnectionSubscribers).toHaveBeenCalledTimes(1);
    expect(mockCloseConnection).toHaveBeenCalledTimes(1);
  });

  it.each([
    { rowCount: 0, batchChecks: 0 },
    { rowCount: 50, batchChecks: 0 },
    { rowCount: 51, batchChecks: 1 },
    { rowCount: 200, batchChecks: 3 },
  ])(
    'checks the connection per batch of initial rows, not per row: $rowCount rows',
    async ({ rowCount, batchChecks }) => {
      rows = Promise.resolve(
        Array.from({ length: rowCount }, (_, index) => {
          const id = index.toString(16).padStart(24, '0');
          return { _id: id, id, toJSON: () => ({ _id: id, id, modelPolicy: null }) };
        })
      );
      await invoke({ collectionName: 'projects', query: {}, initialDataAfterSubscribe: false });
      expect(sendToConnection).toHaveBeenCalledTimes(rowCount);
      // On entry, after the initial read, then before and after the registration write.
      expect(mockConnectionFindOne).toHaveBeenCalledTimes(4 + batchChecks);
      expect(mockUpsertSubscriber).toHaveBeenCalledTimes(1);
    }
  );

  it('does not load Space reach for a collection that does not read it', async () => {
    await invoke({ collectionName: 'projects', query: {}, initialDataAfterSubscribe: false });
    expect(mockWithSpaceReach).not.toHaveBeenCalled();
  });

  it('delivers every initial row when one send fails', async () => {
    rows = Promise.resolve(
      Array.from({ length: 120 }, (_, index) => {
        const id = index.toString(16).padStart(24, '0');
        return { _id: id, id, toJSON: () => ({ _id: id, id, modelPolicy: null }) };
      })
    );
    vi.mocked(sendToConnection).mockImplementationOnce(async () => {
      throw new Error('transport unavailable');
    });
    await invoke({ collectionName: 'projects', query: {}, initialDataAfterSubscribe: false });
    expect(sendToConnection).toHaveBeenCalledTimes(120);
    expect(mockUpsertSubscriber).toHaveBeenCalledTimes(1);
  });

  it('removes a registration that raced revocation before sending the initial signal', async () => {
    mockUpsertSubscriber.mockImplementationOnce(async () => {
      connectionRow = null;
    });
    await expect(invoke()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(sendToConnection).not.toHaveBeenCalled();
    expect(mockRemoveConnectionSubscribers).toHaveBeenCalledWith('conn-1');
    expect(mockCloseConnection).toHaveBeenCalled();
  });

  it('checks closure after initial delivery without writing a later registration', async () => {
    vi.mocked(sendToConnection).mockImplementationOnce(async () => {
      trace.push('send');
      connectionRow = null;
    });
    await expect(invoke()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(trace).toEqual(['find', 'upsert', 'send']);
    expect(mockUpsertSubscriber).toHaveBeenCalledTimes(1);
    expect(mockRemoveConnectionSubscribers).toHaveBeenCalledWith('conn-1');
  });

  it.each([
    { collectionName: 'users' },
    { query: {} },
    { query: { _id: orgId, name: 'broad' } },
    { query: { _id: 'invalid' } },
    { fetchInitialData: false },
    { fields: { modelPolicy: 0 } },
  ])('refuses signal ordering outside a full single-org initial subscription: %j', async overrides => {
    await expect(invoke(overrides)).rejects.toMatchObject({ statusCode: 400 });
    expect(find).not.toHaveBeenCalled();
    expect(mockUpsertSubscriber).not.toHaveBeenCalled();
  });
});

describe('dataSubscribeRequest WS handler - rotation grace window', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockVerifyToken.mockImplementation(() => {
      throw new Error('stop-after-verify: out of scope for this test');
    });
  });

  it('passes the rotated previousKey when the helper reports the rotation is within window', async () => {
    mockFindByKeyName.mockResolvedValue({ rotatedAt: new Date(), previousKey: 'prev-secret' });
    mockIsWithinGraceWindow.mockReturnValue(true);

    await expect(func(baseEvent() as any, {} as any, noopLogger as any)).rejects.toThrow('stop-after-verify');

    expect(mockVerifyToken).toHaveBeenCalledWith('token-123', 'prev-secret');
  });

  it('omits the previous secret when the helper reports the rotation is outside the window', async () => {
    mockFindByKeyName.mockResolvedValue({ rotatedAt: new Date(0), previousKey: 'prev-secret' });
    mockIsWithinGraceWindow.mockReturnValue(false);

    await expect(func(baseEvent() as any, {} as any, noopLogger as any)).rejects.toThrow('stop-after-verify');

    expect(mockVerifyToken).toHaveBeenCalledWith('token-123', undefined);
  });

  it('omits the previous secret when there is no recorded rotation', async () => {
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);

    await expect(func(baseEvent() as any, {} as any, noopLogger as any)).rejects.toThrow('stop-after-verify');

    expect(mockIsWithinGraceWindow).toHaveBeenCalledWith(undefined);
    expect(mockVerifyToken).toHaveBeenCalledWith('token-123', undefined);
  });
});

/**
 * Regression for cgtorniado's 5th review: the quests-collection returnValue/error exclusion
 * applied unconditionally, including to the session's own OWNER - and the client cache merges a
 * WS update as a top-level spread, so the owner's cached tool output vanished the moment any live
 * update landed. These drive the handler past auth into the actual field-scoping logic (previous
 * describe block stops at verifyToken) to prove the owner/sharee split, and cover the
 * drop-inclusions-on-collision branch this same review flagged as untested.
 */
describe('dataSubscribeRequest WS handler - quest field scoping', () => {
  const questEvent = (overrides: Record<string, unknown> = {}) => ({
    requestContext: { connectionId: 'conn-1' },
    body: JSON.stringify({
      action: 'subscribe_query',
      accessToken: 'token-123',
      subscriptionId: 'sub-1',
      collectionName: 'quests',
      query: { sessionId: 'sess-1' },
      fields: {},
      fetchInitialData: false,
      ...overrides,
    }),
  });

  const fakeCollection = () => {
    const find = vi.fn().mockReturnValue({ setOptions: vi.fn().mockReturnValue({ cast: () => ({}) }) });
    return { find };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'caller-1' });
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'caller-1', tokenVersion: undefined });
    mockUpsertSubscriber.mockResolvedValue({ id: 'sub-doc-1' });
  });

  it('does not exclude returnValue/error when the caller owns the requested session', async () => {
    mockSessionFind.mockResolvedValue([{ _id: 'sess-1', userId: 'caller-1' }]);
    const collection = fakeCollection();
    mockFindModelByCollectionName.mockReturnValue(collection);

    await func(questEvent() as any, {} as any, noopLogger as any);

    const scopedFields = collection.find.mock.calls[0][1];
    expect(scopedFields).not.toHaveProperty('promptMeta.functionCalls.returnValue');
    expect(scopedFields).not.toHaveProperty('promptMeta.functionCalls.error');
    // The callback belongs to whichever API key armed it, possibly a collaborator's.
    expect(scopedFields).toEqual(serverOnlyQuestExclusions);
    expect(noopLogger.warn).not.toHaveBeenCalled();
    expect(mockWithSpaceReach).toHaveBeenCalledWith(expect.objectContaining({ id: 'caller-1' }));
  });

  it('still excludes returnValue/error when the caller only has a share on the requested session', async () => {
    // A different owner on the SAME accessible session id - accessibleBy already scoped it in,
    // but it isn't the caller's own.
    mockSessionFind.mockResolvedValue([{ _id: 'sess-1', userId: 'someone-else' }]);
    const collection = fakeCollection();
    mockFindModelByCollectionName.mockReturnValue(collection);

    await func(questEvent() as any, {} as any, noopLogger as any);

    const scopedFields = collection.find.mock.calls[0][1];
    expect(scopedFields).toMatchObject(expectedQuestExclusions);
  });

  it('drops inclusion fields and keeps the exclusion instead of throwing, when a caller mixes the two', async () => {
    mockSessionFind.mockResolvedValue([{ _id: 'sess-1', userId: 'someone-else' }]);
    const collection = fakeCollection();
    mockFindModelByCollectionName.mockReturnValue(collection);

    await func(questEvent({ fields: { reply: 1 } }) as any, {} as any, noopLogger as any);

    const scopedFields = collection.find.mock.calls[0][1];
    expect(scopedFields).toEqual(expectedQuestExclusions);
    expect(noopLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Dropping inclusion fields'), {
      fields: { reply: 1 },
    });
  });

  it('skips a session without an _id and still subscribes the caller to their own session', async () => {
    // The bad record comes first so the ownership check would have to step over it.
    mockSessionFind.mockResolvedValue([
      { _id: null, userId: 'caller-1' },
      { _id: 'sess-1', userId: 'caller-1' },
    ]);
    const collection = fakeCollection();
    mockFindModelByCollectionName.mockReturnValue(collection);

    await func(questEvent() as never, {} as never, noopLogger as never);

    const [scopedQuery, scopedFields] = collection.find.mock.calls[0];
    expect(scopedQuery.$and[1]).toEqual({ sessionId: { $in: ['sess-1'] } });
    expect(scopedFields).toEqual(serverOnlyQuestExclusions);
    expect(mockUpsertSubscriber).toHaveBeenCalledTimes(1);
    expect(noopLogger.warn).toHaveBeenCalledWith('[dataSubscribeRequest] Skipped sessions without an _id', {
      userId: 'caller-1',
      requestedSessionId: 'sess-1',
      droppedCount: 1,
    });
  });

  it('tells the client when the session lookup fails, and rethrows the same error', async () => {
    const error = new Error('lookup failed');
    mockSessionFind.mockRejectedValueOnce(error);

    await expect(func(questEvent() as never, {} as never, noopLogger as never)).rejects.toBe(error);

    expect(sendToConnection).toHaveBeenCalledWith('conn-1', expect.any(String), {
      action: 'data_subscribe_error',
      subscriptionId: 'sub-1',
      error: 'lookup failed',
    });
    expect(noopLogger.warn).toHaveBeenCalledWith('[dataSubscribeRequest] Session lookup failed', {
      userId: 'caller-1',
      requestedSessionId: 'sess-1',
      error,
    });
    expect(mockUpsertSubscriber).not.toHaveBeenCalled();
  });

  it('does not report a failed access filter to the client', async () => {
    const error = new Error('filter failed');
    vi.mocked(accessibleBy).mockImplementationOnce(() => {
      throw error;
    });

    await expect(func(questEvent() as never, {} as never, noopLogger as never)).rejects.toBe(error);

    expect(sendToConnection).not.toHaveBeenCalled();
    expect(mockUpsertSubscriber).not.toHaveBeenCalled();
  });
});

describe('dataSubscribeRequest WS handler - session field scoping', () => {
  const sessionEvent = (fields: Record<string, number> = {}) => ({
    requestContext: { connectionId: 'conn-1' },
    body: JSON.stringify({
      action: 'subscribe_query',
      accessToken: 'token-123',
      subscriptionId: 'sub-1',
      collectionName: 'sessions',
      query: {},
      fields,
      fetchInitialData: false,
    }),
  });
  const expectedFields = {
    ...Object.fromEntries(SERVER_OWNED_SESSION_FIELDS.map(field => [field, false])),
    ...Object.fromEntries(SERVER_OWNED_SESSION_ORIGIN_FIELDS.map(field => [`origin.${field}`, false])),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    connectionRow = { userId: 'caller-1' };
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'caller-1' });
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      _id: 'caller-1',
      id: 'caller-1',
      tokenVersion: undefined,
    });
    mockUpsertSubscriber.mockResolvedValue({ id: 'sub-doc-1' });
  });

  it.each(['owner', 'sharee'])('uses and persists the same exclusions for a session %s', async viewer => {
    const scope = { userId: viewer === 'owner' ? 'caller-1' : 'someone-else' };
    vi.mocked(accessibleBy).mockReturnValue({ ofType: vi.fn().mockReturnValue(scope) } as never);
    const find = vi.fn().mockReturnValue({
      setOptions: vi.fn().mockReturnValue({ cast: () => ({ $and: [{}, scope] }) }),
    });
    mockFindModelByCollectionName.mockReturnValue({ find });

    await func(
      sessionEvent() as Parameters<typeof func>[0],
      {} as Parameters<typeof func>[1],
      noopLogger as unknown as Parameters<typeof func>[2]
    );

    expect(find).toHaveBeenCalledWith({ $and: [{}, scope] }, expectedFields);
    expect(mockWithSpaceReach).toHaveBeenCalledWith(expect.objectContaining({ id: 'caller-1' }));
    expect(mockUpsertSubscriber).toHaveBeenCalledWith(
      expect.objectContaining({ collectionName: 'sessions', fields: expectedFields }),
      expect.anything()
    );
  });

  it('keeps exclusions when a session subscriber requests inclusion fields', async () => {
    const find = vi.fn().mockReturnValue({ setOptions: vi.fn().mockReturnValue({ cast: () => ({}) }) });
    mockFindModelByCollectionName.mockReturnValue({ find });

    await func(
      sessionEvent({ name: 1 }) as Parameters<typeof func>[0],
      {} as Parameters<typeof func>[1],
      noopLogger as unknown as Parameters<typeof func>[2]
    );

    expect(find.mock.calls[0][1]).toEqual(expectedFields);
    expect(mockUpsertSubscriber).toHaveBeenCalledWith(
      expect.objectContaining({ fields: expectedFields }),
      expect.anything()
    );
  });
});

describe('dataSubscribeRequest WS handler - organization field scoping', () => {
  const orgId = '650000000000000000000abc';
  const organizationEvent = (query: Record<string, unknown>) => ({
    requestContext: { connectionId: 'conn-1' },
    body: JSON.stringify({
      action: 'subscribe_query',
      accessToken: 'token-123',
      subscriptionId: 'sub-1',
      collectionName: 'organizations',
      query,
      fields: {},
      fetchInitialData: false,
    }),
  });
  const find = vi.fn().mockReturnValue({ setOptions: vi.fn().mockReturnValue({ cast: () => ({}) }) });

  beforeEach(() => {
    vi.clearAllMocks();
    connectionRow = { userId: 'caller-1' };
    mockFindByKeyName.mockResolvedValue(null);
    mockVerifyToken.mockReturnValue({ id: 'caller-1' });
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'caller-1', tokenVersion: undefined });
    (Organization.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      userId: 'owner-1',
      adminUserIds: ['manager-1', 'former-manager'],
      users: [{ userId: 'manager-1' }, { userId: 'caller-1' }],
    });
    mockFindModelByCollectionName.mockReturnValue({ find });
    mockUpsertSubscriber.mockResolvedValue({ id: 'sub-doc-1' });
  });

  it.each([
    ['plain member', 'caller-1', false, true],
    ['owner', 'owner-1', false, false],
    ['current manager', 'manager-1', false, false],
    ['former manager', 'former-manager', false, true],
    ['platform admin', 'admin-1', true, false],
  ])('scopes a %s subscription to the appropriate credit fields', async (_role, id, isAdmin, withheld) => {
    connectionRow = { userId: id };
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({ id, _id: id, isAdmin });
    await func(
      organizationEvent({ _id: orgId }) as Parameters<typeof func>[0],
      {} as Parameters<typeof func>[1],
      noopLogger as Parameters<typeof func>[2]
    );
    expect(Organization.findById).toHaveBeenCalledWith(orgId);
    const fields = find.mock.calls[0][1] as Record<string, boolean>;
    expect(fields['userDetails.usedCredits']).toBe(withheld ? false : undefined);
    expect(fields['userDetails.maxCredits']).toBe(withheld ? false : undefined);
    expect(fields['userDetails.lastCreditUsedAt']).toBe(withheld ? false : undefined);
    expect(fields['userDetails.periodStart']).toBe(withheld ? false : undefined);
    expect(fields.billingContact).toBe(isAdmin ? undefined : false);
    expect(mockUpsertSubscriber).toHaveBeenCalledWith(expect.objectContaining({ fields }), expect.anything());
  });

  it.each([
    ['plain member', 'caller-1', true],
    ['custom role without manageMembers or manageRoles', 'auditor-1', true],
    ['custom role with manageRoles', 'lead-1', false],
    ['co-owner', 'co-1', false],
    ['owner', 'owner-1', false],
  ])('scopes a %s subscription to the appropriate custom role fields', async (_role, id, withheld) => {
    connectionRow = { userId: id };
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({ id, _id: id });
    (Organization.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      userId: 'owner-1',
      coOwnerUserIds: ['co-1'],
      customRoles: [
        { id: 'r1', permissions: ['viewAudit'], memberUserIds: ['auditor-1'] },
        { id: 'r2', permissions: ['manageRoles'], memberUserIds: ['lead-1'] },
      ],
      users: ['co-1', 'auditor-1', 'lead-1', 'caller-1'].map(userId => ({ userId })),
    });
    await func(
      organizationEvent({ _id: orgId }) as Parameters<typeof func>[0],
      {} as Parameters<typeof func>[1],
      noopLogger as Parameters<typeof func>[2]
    );
    const fields = find.mock.calls[0][1] as Record<string, boolean>;
    for (const path of ['customRoles.description', 'customRoles.permissions', 'customRoles.memberUserIds']) {
      expect(fields[path]).toBe(withheld ? false : undefined);
    }
  });

  it.each([
    ['plain member', 'caller-1', { administers: false, credits: false }],
    ['billing manager', 'billing-1', { administers: false, credits: true }],
    ['custom role with only viewUsage', 'usage-1', { administers: false, credits: true }],
    ['custom role with only manageMembers', 'roster-1', { administers: true, credits: false }],
    ['manager', 'manager-1', { administers: true, credits: true }],
    ['co-owner', 'co-1', { administers: true, credits: true }],
    ['owner', 'owner-1', { administers: true, credits: true }],
  ])('sends a %s the same organization fields as REST', async (_role, id, { administers, credits }) => {
    const organization = {
      userId: 'owner-1',
      coOwnerUserIds: ['co-1'],
      adminUserIds: ['manager-1'],
      billingManagerUserIds: ['billing-1'],
      customRoles: [
        { id: 'r1', name: 'Usage', permissions: ['viewUsage'], memberUserIds: ['usage-1'] },
        { id: 'r2', name: 'Roster', permissions: ['manageMembers'], memberUserIds: ['roster-1'] },
      ],
      users: ['co-1', 'manager-1', 'billing-1', 'usage-1', 'roster-1', 'caller-1'].map(userId => ({ userId })),
      systemPrompt: 'prompt',
      sharingPolicy: 'policy',
      budgetAlerts: { enabled: true },
      userDetails: [{ id: 'colleague', email: 'colleague@example.test', usedCredits: 5 }],
    };
    connectionRow = { userId: id };
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({ id, _id: id });
    (Organization.findById as ReturnType<typeof vi.fn>).mockResolvedValue(organization);
    await func(
      organizationEvent({ _id: orgId }) as Parameters<typeof func>[0],
      {} as Parameters<typeof func>[1],
      noopLogger as Parameters<typeof func>[2]
    );
    const fields = find.mock.calls[0][1] as Record<string, boolean>;
    const sent = (path: string) => fields[path] !== false;
    const live = {
      systemPrompt: sent('systemPrompt'),
      sharingPolicy: sent('sharingPolicy'),
      budgetAlerts: sent('budgetAlerts'),
      email: sent('userDetails.email'),
      usedCredits: sent('userDetails.usedCredits'),
    };
    expect(live).toEqual({
      systemPrompt: administers,
      sharingPolicy: administers,
      budgetAlerts: credits,
      email: administers,
      usedCredits: credits,
    });

    const rest = toSafeOrganization(organization as never, { userId: id });
    const [colleague] = rest?.userDetails as Record<string, unknown>[];
    expect(live).toEqual({
      systemPrompt: 'systemPrompt' in rest!,
      sharingPolicy: 'sharingPolicy' in rest!,
      budgetAlerts: 'budgetAlerts' in rest!,
      email: 'email' in colleague,
      usedCredits: 'usedCredits' in colleague,
    });
  });

  it.each([
    ['a non-existent organization', orgId, null],
    ['a malformed organization id', 'not-an-object-id', null],
  ])('fails closed for %s', async (_case, id, found) => {
    connectionRow = { userId: 'owner-1' };
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'owner-1', _id: 'owner-1' });
    (Organization.findById as ReturnType<typeof vi.fn>).mockResolvedValue(found);
    await func(
      organizationEvent({ _id: id }) as Parameters<typeof func>[0],
      {} as Parameters<typeof func>[1],
      noopLogger as Parameters<typeof func>[2]
    );
    expect(find.mock.calls[0][1]['userDetails.usedCredits']).toBe(false);
  });

  it('excludes member credit details on a broad subscription even for an owner', async () => {
    connectionRow = { userId: 'owner-1' };
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'owner-1', _id: 'owner-1' });
    await func(
      organizationEvent({}) as Parameters<typeof func>[0],
      {} as Parameters<typeof func>[1],
      noopLogger as Parameters<typeof func>[2]
    );
    expect(Organization.findById).not.toHaveBeenCalled();
    expect(find.mock.calls[0][1]['userDetails.usedCredits']).toBe(false);
  });

  it('does not privilege a compound query that includes an owned organization', async () => {
    connectionRow = { userId: 'owner-1' };
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'owner-1', _id: 'owner-1' });
    await func(
      organizationEvent({ _id: orgId, $or: [{ name: 'Other team' }] }) as Parameters<typeof func>[0],
      {} as Parameters<typeof func>[1],
      noopLogger as Parameters<typeof func>[2]
    );
    expect(Organization.findById).not.toHaveBeenCalled();
    expect(find.mock.calls[0][1]['userDetails.usedCredits']).toBe(false);
  });
});

describe('dataSubscribeRequest WS handler - account state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'caller-1' });
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'caller-1', tokenVersion: undefined });
    // Set here rather than inherited from an earlier describe's mock state.
    mockSessionFind.mockResolvedValue([]);
    mockUpsertSubscriber.mockResolvedValue({ id: 'sub-doc-1' });
  });

  it.each([
    ['a banned account', { isBanned: true }, ForbiddenError],
    ['a dispute-pending account', { disputePending: true }, ForbiddenError],
    ['a moderation-suspended account', { moderation: { status: 'suspended' } }, ForbiddenError],
  ])(
    'refuses a subscribe from %s before resolving or persisting the subscription',
    async (_label, state, errorClass) => {
      (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'caller-1', ...state });

      await expect(func(baseEvent() as any, {} as any, noopLogger as any)).rejects.toBeInstanceOf(errorClass);
      expect(mockSessionFind).not.toHaveBeenCalled();
      expect(mockUpsertSubscriber).not.toHaveBeenCalled();
    }
  );
});

describe('dataSubscribeRequest WS handler - filters on withheld fields', () => {
  const inviteEvent = (query: Record<string, unknown>) => ({
    requestContext: { connectionId: 'conn-1' },
    body: JSON.stringify({
      action: 'subscribe_query',
      accessToken: 'token-123',
      subscriptionId: 'sub-1',
      collectionName: 'invites',
      query,
      fields: {},
      fetchInitialData: true,
    }),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    connectionRow = { userId: 'caller-1' };
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'caller-1' });
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'caller-1',
      email: 'caller@example.test',
      tokenVersion: undefined,
    });
    (Project as unknown as { find: unknown }).find = vi.fn(() => ({ distinct: vi.fn().mockResolvedValue([]) }));
    mockUpsertSubscriber.mockResolvedValue({ id: 'sub-doc-1' });
  });

  it.each([
    ['a range on a withheld array', { 'recipients.pending': { $elemMatch: { $gte: 'a', $lt: 'b' } } }],
    ['the bearer token', { token: { $gte: 'a' } }],
    ['a withheld field inside a combinator', { $or: [{ documentId: 'doc-1' }, { typedRecipients: 'x@y.test' }] }],
    ['a literal parent sub-document', { recipients: { pending: ['x@y.test'], accepted: [], refused: [] } }],
  ])('refuses a non-admin filter on %s before running or persisting it', async (_label, query) => {
    const find = vi.fn();
    mockFindModelByCollectionName.mockReturnValue({ find });

    await expect(func(inviteEvent(query) as any, {} as any, noopLogger as any)).rejects.toThrow(
      'Disallowed subscription filter'
    );
    expect(find).not.toHaveBeenCalled();
    expect(mockUpsertSubscriber).not.toHaveBeenCalled();
  });

  it('still accepts the filters the app sends', async () => {
    const find = vi.fn().mockReturnValue({
      setOptions: vi.fn().mockReturnValue({ cast: () => ({}), then: (r: (v: unknown[]) => void) => r([]) }),
    });
    mockFindModelByCollectionName.mockReturnValue({ find });
    vi.mocked(inviteSubscriptionScope).mockReturnValue({ $or: [] });

    await func(inviteEvent({ documentId: 'doc-1', type: 'Project' }) as any, {} as any, noopLogger as any);

    expect(find).toHaveBeenCalled();
    expect(mockUpsertSubscriber).toHaveBeenCalled();
  });
});

describe('dataSubscribeRequest - connection ended mid-subscribe', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connectionRow = { userId: 'caller-1' };
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'caller-1' });
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'caller-1',
      email: 'caller@example.test',
      tokenVersion: undefined,
    });
    (Project as unknown as { find: unknown }).find = vi.fn(() => ({ distinct: vi.fn().mockResolvedValue([]) }));
    mockFindModelByCollectionName.mockReturnValue({
      find: vi.fn().mockReturnValue({
        setOptions: vi.fn().mockReturnValue({ cast: () => ({}), then: (r: (v: unknown[]) => void) => r([]) }),
      }),
    });
    vi.mocked(inviteSubscriptionScope).mockReturnValue({ $or: [] });
    mockRemoveConnectionSubscribers.mockResolvedValue(undefined);
    mockCloseConnection.mockResolvedValue(undefined);
  });

  const inviteEvent = () => ({
    requestContext: { connectionId: 'conn-1' },
    body: JSON.stringify({
      action: 'subscribe_query',
      accessToken: 'token-123',
      subscriptionId: 'sub-1',
      collectionName: 'invites',
      query: {},
      fields: {},
      fetchInitialData: false,
    }),
  });

  it('backs out the entry it wrote and closes the socket when the row was ended after the write', async () => {
    mockUpsertSubscriber.mockImplementationOnce(async () => {
      connectionRow = null;
    });

    await expect(func(inviteEvent() as any, {} as any, noopLogger as any)).rejects.toBeInstanceOf(UnauthorizedError);

    expect(mockUpsertSubscriber).toHaveBeenCalledTimes(1);
    expect(mockRemoveConnectionSubscribers).toHaveBeenCalledWith('conn-1');
    expect(mockCloseConnection).toHaveBeenCalledWith('conn-1', expect.any(String));
  });

  const endAfterWrite = () =>
    mockUpsertSubscriber.mockImplementationOnce(async () => {
      connectionRow = null;
    });

  it('still refuses with UnauthorizedError when the close fails', async () => {
    endAfterWrite();
    mockCloseConnection.mockRejectedValueOnce(new Error('close failed'));

    await expect(func(inviteEvent() as any, {} as any, noopLogger as any)).rejects.toBeInstanceOf(UnauthorizedError);

    expect(mockRemoveConnectionSubscribers).toHaveBeenCalledWith('conn-1');
  });

  it('still closes the socket and refuses with UnauthorizedError when the subscriber pull fails', async () => {
    endAfterWrite();
    mockRemoveConnectionSubscribers.mockRejectedValueOnce(new Error('pull failed'));

    await expect(func(inviteEvent() as any, {} as any, noopLogger as any)).rejects.toBeInstanceOf(UnauthorizedError);

    expect(mockCloseConnection).toHaveBeenCalledWith('conn-1', expect.any(String));
    expect(noopLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to remove subscribers of ended connection conn-1'),
      expect.any(Error)
    );
  });

  it('keeps the entry when the row is still live after the write', async () => {
    await func(inviteEvent() as any, {} as any, noopLogger as any);

    expect(mockUpsertSubscriber).toHaveBeenCalledTimes(1);
    expect(mockRemoveConnectionSubscribers).not.toHaveBeenCalled();
  });
});

describe('dataSubscribeRequest - registered connection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connectionRow = { userId: 'caller-1' };
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'caller-1' });
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'caller-1', tokenVersion: undefined });
  });

  it('refuses to subscribe on a connection whose row was removed, and closes the socket', async () => {
    connectionRow = null;

    await expect(func(baseEvent() as any, {} as any, noopLogger as any)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(mockCloseConnection).toHaveBeenCalledWith('conn-1', expect.any(String));
    expect(mockUpsertSubscriber).not.toHaveBeenCalled();
  });

  it("refuses to subscribe on another user's connection", async () => {
    connectionRow = { userId: 'someone-else' };

    await expect(func(baseEvent() as any, {} as any, noopLogger as any)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(mockUpsertSubscriber).not.toHaveBeenCalled();
  });
});

describe('dataSubscribeRequest WS handler - admin settings scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connectionRow = { userId: 'caller-1' };
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'caller-1' });
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      _id: { toString: () => 'caller-1' },
      id: 'caller-1',
      email: 'caller@example.test',
      tokenVersion: undefined,
    });
    mockUpsertSubscriber.mockResolvedValue({ id: 'sub-doc-1' });
  });

  it('runs the adminsettings find and the persisted query through adminSettingsSubscriptionScope', async () => {
    const accessibleScope = { accessible: 'admin-settings-ability-scope' };
    const sentinelScope = { sentinel: 'admin-settings-subscription-scope' };
    vi.mocked(accessibleBy).mockReturnValue({ ofType: vi.fn().mockReturnValue(accessibleScope) } as never);
    vi.mocked(adminSettingsSubscriptionScope).mockReturnValue(sentinelScope as never);
    const scoped = { $and: [{}, sentinelScope] };
    const find = vi.fn().mockReturnValue({ setOptions: vi.fn().mockReturnValue({ cast: () => scoped }) });
    mockFindModelByCollectionName.mockReturnValue({ find });

    await func(
      {
        requestContext: { connectionId: 'conn-1' },
        body: JSON.stringify({
          action: 'subscribe_query',
          accessToken: 'token-123',
          subscriptionId: 'sub-1',
          collectionName: 'adminsettings',
          query: {},
          fields: {},
          fetchInitialData: false,
        }),
      } as any,
      {} as any,
      noopLogger as any
    );

    expect(adminSettingsSubscriptionScope).toHaveBeenCalledWith(accessibleScope);
    expect(find.mock.calls[0][0]).toEqual({ $and: [expect.anything(), sentinelScope] });
    expect(mockUpsertSubscriber).toHaveBeenCalledWith(
      expect.objectContaining({ collectionName: 'adminsettings', query: scoped }),
      expect.anything()
    );
  });

  it('refuses a subscription to the retired questmasterplans collection', async () => {
    await expect(
      func(
        {
          requestContext: { connectionId: 'conn-1' },
          body: JSON.stringify({
            action: 'subscribe_query',
            accessToken: 'token-123',
            subscriptionId: 'sub-1',
            collectionName: 'questmasterplans',
            query: {},
            fields: {},
            fetchInitialData: false,
          }),
        } as never,
        {} as never,
        noopLogger as never
      )
    ).rejects.toThrow('Invalid collectionName: questmasterplans');
    expect(mockFindModelByCollectionName).not.toHaveBeenCalled();
    expect(mockUpsertSubscriber).not.toHaveBeenCalled();
  });
});

describe('subscribe role-held admin permissions', () => {
  const ROLE_ID = 'a'.repeat(24);
  const DELETED_ROLE_ID = 'c'.repeat(24);
  const noopLogger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
  const runHandler = func as unknown as (event: unknown, context: unknown, logger: unknown) => Promise<unknown>;
  const subscribe = () =>
    runHandler(
      {
        requestContext: { connectionId: 'conn-1' },
        body: JSON.stringify({
          action: 'subscribe_query',
          accessToken: 'token-123',
          subscriptionId: 'sessions',
          collectionName: 'sessions',
          query: {},
          fields: {},
          fetchInitialData: false,
        }),
      },
      {},
      noopLogger
    ).catch(() => undefined);
  const abilityUser = () => vi.mocked(ability).mock.calls.at(-1)?.[0] as never;

  beforeEach(() => {
    vi.clearAllMocks();
    connectionRow = { userId: 'caller-1' };
    mockConnectionFindOne.mockImplementation(() => ({ lean: async () => connectionRow }));
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'caller-1' });
    vi.mocked(Organization.findById).mockResolvedValue(null);
    mockFindRoles.mockResolvedValue([{ permissions: ['settings:manage'] }]);
  });

  it('builds the ability from a user whose only grant comes from a role', async () => {
    vi.mocked(User.findById).mockResolvedValue({ _id: 'caller-1', id: 'caller-1', adminRoleIds: [ROLE_ID] } as never);

    await subscribe();

    expect(mockFindRoles).toHaveBeenCalledWith([ROLE_ID]);
    expect(hasAdminPermission(abilityUser(), 'settings:manage')).toBe(true);
  });

  it('refuses the permission on the next subscribe once the role is removed', async () => {
    vi.mocked(User.findById).mockResolvedValueOnce({
      _id: 'caller-1',
      id: 'caller-1',
      adminRoleIds: [ROLE_ID],
    } as never);
    await subscribe();
    expect(hasAdminPermission(abilityUser(), 'settings:manage')).toBe(true);

    vi.mocked(User.findById).mockResolvedValueOnce({ _id: 'caller-1', id: 'caller-1', adminRoleIds: [] } as never);
    await subscribe();
    expect(hasAdminPermission(abilityUser(), 'settings:manage')).toBe(false);
  });

  it('grants nothing for a deleted or malformed role id', async () => {
    mockFindRoles.mockResolvedValue([]);
    vi.mocked(User.findById).mockResolvedValue({
      _id: 'caller-1',
      id: 'caller-1',
      adminRoleIds: [DELETED_ROLE_ID, 'not-an-id'],
    } as never);

    await subscribe();

    expect(mockFindRoles).toHaveBeenCalledWith([DELETED_ROLE_ID]);
    expect(hasAdminPermission(abilityUser(), 'settings:manage')).toBe(false);
  });

  it('builds no ability when the role lookup throws', async () => {
    vi.mocked(User.findById).mockResolvedValue({ _id: 'caller-1', id: 'caller-1', adminRoleIds: [ROLE_ID] } as never);
    mockFindRoles.mockRejectedValue(new Error('db down'));

    await subscribe();

    expect(ability).not.toHaveBeenCalled();
  });
});
