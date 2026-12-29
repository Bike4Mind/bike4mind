// @vitest-environment node
/**
 * /api/v1/projects/{id}/(members|invites|system-prompts) through the REAL baseApi chain (apiKeyAuth and
 * the error handler included), so each contract's scopes reach the gate and its statuses map as
 * documented. Most cases stub shared mutations; the permission regressions below use the real
 * mutations and services, replacing only persistence and cleanup I/O.
 * Same harness shape as projectContent.scopes.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const recordUse = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordRequestFeatureUsed: recordUse }));
import { EventEmitter } from 'events';
import type { NextFunction } from 'express';
import { createMocks } from 'node-mocks-http';

const {
  mockValidate,
  mockFindUser,
  mockRateLimit,
  mockFindShareAccessById,
  mockFindInvites,
  mockFindAccessibleById,
  mockFindUpdateAccessById,
  mockUpdateProject,
  mockOutboundGate,
  mockRemoveMember,
  mockAddPrompts,
  mockRemovePrompts,
  mockSetPrompt,
  mockCreateInvite,
} = vi.hoisted(() => ({
  mockValidate: vi.fn(),
  mockFindUser: vi.fn(),
  mockRateLimit: vi.fn(),
  mockFindShareAccessById: vi.fn(),
  mockFindInvites: vi.fn(),
  mockFindAccessibleById: vi.fn(),
  mockFindUpdateAccessById: vi.fn(),
  mockUpdateProject: vi.fn(),
  mockOutboundGate: vi.fn(),
  mockRemoveMember: vi.fn(),
  mockAddPrompts: vi.fn(),
  mockRemovePrompts: vi.fn(),
  mockSetPrompt: vi.fn(),
  mockCreateInvite: vi.fn(),
}));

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
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEvent: vi.fn().mockResolvedValue(undefined),
  logEventSafe: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@server/auth/assertOutboundActionAllowed', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  assertOutboundActionAllowed: (...a: unknown[]) => mockOutboundGate(...a),
}));
vi.mock('@server/sharing/revokedFileReferences', () => ({
  projectRevokeCleanupTargets: vi.fn().mockResolvedValue([]),
  cleanUpRevokedFileReferences: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@server/projects/projectSharingMutations', () => ({
  removeProjectMember: (...a: unknown[]) => mockRemoveMember(...a),
  addProjectSystemPrompts: (...a: unknown[]) => mockAddPrompts(...a),
  removeProjectSystemPrompts: (...a: unknown[]) => mockRemovePrompts(...a),
  setProjectSystemPrompt: (...a: unknown[]) => mockSetPrompt(...a),
  createProjectInvite: (...a: unknown[]) => mockCreateInvite(...a),
}));

vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
}));

vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindUser(...a) }),
    userRepository: { findById: (...a: unknown[]) => mockFindUser(...a) },
    projectRepository: {
      shareable: {
        findShareAccessById: (...a: unknown[]) => mockFindShareAccessById(...a),
        findAccessibleById: (...a: unknown[]) => mockFindAccessibleById(...a),
        findUpdateAccessById: (...a: unknown[]) => mockFindUpdateAccessById(...a),
      },
      update: mockUpdateProject,
      updateWithUpdateAccess: mockUpdateProject,
    },
    inviteRepository: { findPageByDocumentId: (...a: unknown[]) => mockFindInvites(...a) },
    withTransaction: async <T>(operation: () => Promise<T>): Promise<T> => operation(),
  };
});
vi.mock('@bike4mind/database/connect', () => ({
  connectDB: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindUser(...a) }),
    userRepository: { findById: (...a: unknown[]) => mockFindUser(...a) },
  };
});

vi.mock('@server/auth/auth', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  auth: (_req: unknown, _res: unknown, next: NextFunction) => next(),
}));

import {
  ApiKeyScope,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  type ApiKeyExposureCeiling,
} from '@bike4mind/common';
import { CreatedProjectInviteSchema, ProjectInviteSchema, ProjectSystemPromptsResponseSchema } from '@bike4mind/common';
import memberHandler from '../members/[user_id]';
import invitesHandler from '../invites';
import promptsHandler from '../system-prompts/index';
import promptHandler from '../system-prompts/[file_id]';
import { decodeCursor, encodeCursor } from '@server/utils/cursorPagination';

const ME = 'user-1';
const PROJECT_ID = '65a000000000000000000001';
const OTHER_USER = '65c000000000000000000009';
const FILE_ID = '65b000000000000000000002';
const PROJECT = {
  id: PROJECT_ID,
  name: 'Research',
  userId: ME,
  systemPrompts: [
    { fileId: FILE_ID, enabled: false },
    { fileId: '65b000000000000000000001', enabled: true },
  ],
};

const invite = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  type: 'Project',
  documentId: PROJECT_ID,
  permissions: ['read'],
  recipients: { pending: ['teammate@example.com'], accepted: [], refused: [] },
  typedRecipients: ['teammate@example.com'],
  inviterId: ME,
  isLinkOnly: false,
  token: 'secret-token',
  remaining: 1,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  ...overrides,
});

function withScopes(scopes: ApiKeyScope[], exposureCeiling?: ApiKeyExposureCeiling) {
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: ME,
    scopes,
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    ...(exposureCeiling && { exposureCeiling }),
  });
}

type FireInit = { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; query?: object; body?: object };

async function fire(handler: typeof memberHandler, init: FireInit) {
  const { req, res } = createMocks(
    { ...init, headers: { 'x-api-key': 'sk-test-valid-key', 'content-type': 'application/json' } } as never,
    { eventEmitter: EventEmitter }
  );
  await handler(req as unknown as Parameters<typeof handler>[0], res as unknown as Parameters<typeof handler>[1]);
  return res;
}

const base = `/api/v1/projects/${PROJECT_ID}`;
const calls = {
  removeMember: (userId = OTHER_USER, id = PROJECT_ID) =>
    fire(memberHandler, { method: 'DELETE', url: `${base}/members/${userId}`, query: { id, user_id: userId } }),
  listInvites: (query: Record<string, string> = {}) =>
    fire(invitesHandler, { method: 'GET', url: `${base}/invites`, query: { id: PROJECT_ID, ...query } }),
  createInvite: (body: object = { permissions: ['read'], recipients: ['teammate@example.com'] }) =>
    fire(invitesHandler, { method: 'POST', url: `${base}/invites`, query: { id: PROJECT_ID }, body }),
  addPrompts: (body: object = { file_ids: [FILE_ID] }) =>
    fire(promptsHandler, { method: 'POST', url: `${base}/system-prompts`, query: { id: PROJECT_ID }, body }),
  updatePrompt: (body: object = { enabled: true }) =>
    fire(promptHandler, {
      method: 'PATCH',
      url: `${base}/system-prompts/${FILE_ID}`,
      query: { id: PROJECT_ID, file_id: FILE_ID },
      body,
    }),
  removePrompt: () =>
    fire(promptHandler, {
      method: 'DELETE',
      url: `${base}/system-prompts/${FILE_ID}`,
      query: { id: PROJECT_ID, file_id: FILE_ID },
    }),
};

const READS = [() => calls.listInvites()];
const WRITES = [
  () => calls.removeMember(),
  () => calls.createInvite(),
  () => calls.addPrompts(),
  () => calls.updatePrompt(),
  () => calls.removePrompt(),
];
const WRITE_HELPERS = [mockRemoveMember, mockCreateInvite, mockAddPrompts, mockSetPrompt, mockRemovePrompts];

beforeEach(() => {
  vi.clearAllMocks();
  mockFindUser.mockResolvedValue({ id: ME, _id: ME, groups: [], isBanned: false, disputePending: false });
  mockRateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: {} });
  mockFindShareAccessById.mockResolvedValue(PROJECT);
  mockFindInvites.mockResolvedValue([invite('65d000000000000000000001')]);
  mockOutboundGate.mockResolvedValue(undefined);
  mockRemoveMember.mockResolvedValue(PROJECT);
  mockAddPrompts.mockResolvedValue(PROJECT);
  mockRemovePrompts.mockResolvedValue(PROJECT);
  mockSetPrompt.mockResolvedValue(PROJECT);
  mockCreateInvite.mockImplementation(async () => {
    const { token: _token, typedRecipients: _typed, ...view } = invite('65d000000000000000000002');
    return { view, link: 'https://app.example.test/share/secret-token' };
  });
});

describe('scope enforcement', () => {
  it.each([[ApiKeyScope.READ_PROJECTS], [ApiKeyScope.WRITE_PROJECTS]])('a %s key can list invites', async scope => {
    withScopes([scope]);
    for (const read of READS) expect((await read())._getStatusCode()).toBe(200);
  });

  it('a read-only key cannot change anything (403) and no write helper runs', async () => {
    withScopes([ApiKeyScope.READ_PROJECTS]);
    for (const write of WRITES) {
      const res = await write();
      expect(res._getStatusCode()).toBe(403);
      expect(res._getJSONData().required_scopes).toEqual([ApiKeyScope.WRITE_PROJECTS]);
    }
    for (const helper of WRITE_HELPERS) expect(helper).not.toHaveBeenCalled();
  });

  it('a write key can make every change', async () => {
    withScopes([ApiKeyScope.WRITE_PROJECTS]);
    expect((await calls.removeMember())._getStatusCode()).toBe(204);
    expect((await calls.createInvite())._getStatusCode()).toBe(200);
    expect((await calls.addPrompts())._getStatusCode()).toBe(200);
    expect((await calls.updatePrompt())._getStatusCode()).toBe(200);
    expect((await calls.removePrompt())._getStatusCode()).toBe(204);
  });

  it('a key without a project scope can do none of it (403)', async () => {
    withScopes([ApiKeyScope.READ_NOTEBOOKS]);
    for (const call of [...READS, ...WRITES]) expect((await call())._getStatusCode()).toBe(403);
    expect(mockFindShareAccessById).not.toHaveBeenCalled();
    for (const helper of WRITE_HELPERS) expect(helper).not.toHaveBeenCalled();
  });

  it('an invalid key is refused (401) before any handler runs', async () => {
    mockValidate.mockResolvedValue({ isValid: false });
    for (const call of [...READS, ...WRITES]) expect((await call())._getStatusCode()).toBe(401);
    expect(mockFindShareAccessById).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/v1/projects/{id}/members/{user_id}', () => {
  beforeEach(() => withScopes([ApiKeyScope.WRITE_PROJECTS]));

  it('removes another user as the owner', async () => {
    expect((await calls.removeMember(OTHER_USER))._getStatusCode()).toBe(204);
    expect(mockRemoveMember).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.anything() }),
      PROJECT_ID,
      OTHER_USER
    );
  });

  it('canonicalizes an uppercase member id before removal', async () => {
    expect((await calls.removeMember(OTHER_USER.toUpperCase()))._getStatusCode()).toBe(204);
    expect(mockRemoveMember).toHaveBeenCalledWith(expect.anything(), PROJECT_ID, OTHER_USER);
  });

  it('recognizes an uppercase self id as leaving rather than removing another member', async () => {
    mockValidate.mockResolvedValue({
      isValid: true,
      keyId: 'k1',
      userId: OTHER_USER,
      scopes: [ApiKeyScope.WRITE_PROJECTS],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    });
    mockFindUser.mockResolvedValue({
      id: OTHER_USER,
      _id: OTHER_USER,
      groups: [],
      isBanned: false,
      disputePending: false,
    });
    expect((await calls.removeMember(OTHER_USER.toUpperCase()))._getStatusCode()).toBe(204);
    expect(mockRemoveMember).toHaveBeenCalledWith(expect.anything(), PROJECT_ID, undefined);
  });

  it('leaves the project when the caller names themselves', async () => {
    expect((await calls.removeMember(ME))._getStatusCode()).toBe(204);
    expect(mockRemoveMember).toHaveBeenCalledWith(expect.anything(), PROJECT_ID, undefined);
  });

  it("answers the service's 401 refusals as 403", async () => {
    mockRemoveMember.mockRejectedValue(new UnauthorizedError('Only project owner can remove members'));
    expect((await calls.removeMember())._getStatusCode()).toBe(403);
  });

  it('answers 404 for a project it cannot see, a non-member and a malformed id', async () => {
    mockRemoveMember.mockRejectedValue(new NotFoundError('User not found in project'));
    expect((await calls.removeMember())._getStatusCode()).toBe(404);
    expect((await calls.removeMember(OTHER_USER, 'not-an-id'))._getStatusCode()).toBe(404);
  });
});

describe('/api/v1/projects/{id}/invites', () => {
  beforeEach(() => withScopes([ApiKeyScope.WRITE_PROJECTS]));

  it('lists invites without the token, in the public shape', async () => {
    const res = await calls.listInvites();

    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(body.next_cursor).toBeNull();
    expect(body.data).toHaveLength(1);
    expect(ProjectInviteSchema.strict().safeParse(body.data[0]).success).toBe(true);
    expect(body.data[0].recipients.pending).toEqual(['teammate@example.com']);
    expect(JSON.stringify(body)).not.toMatch(/secret-token|typedRecipients|inviterId/);
  });

  it('requests bounded keyset pages with the recipient status filter', async () => {
    const firstId = '65d000000000000000000001';
    const secondId = '65d000000000000000000002';
    mockFindInvites.mockResolvedValueOnce([invite(firstId), invite(secondId)]);

    const first = (await calls.listInvites({ limit: '1', status: 'pending' }))._getJSONData();
    expect(first.data.map((item: { id: string }) => item.id)).toEqual([firstId]);
    expect(decodeCursor(first.next_cursor, 'v1.projects.invites')).toBe(firstId);
    expect(mockFindInvites).toHaveBeenLastCalledWith(PROJECT_ID, {
      type: 'Project',
      status: 'pending',
      afterId: undefined,
      limit: 2,
    });

    mockFindInvites.mockResolvedValueOnce([invite(secondId)]);
    const second = (
      await calls.listInvites({ limit: '1', status: 'pending', cursor: first.next_cursor })
    )._getJSONData();
    expect(second.data.map((item: { id: string }) => item.id)).toEqual([secondId]);
    expect(second.next_cursor).toBeNull();
    expect(mockFindInvites).toHaveBeenLastCalledWith(PROJECT_ID, {
      type: 'Project',
      status: 'pending',
      afterId: firstId,
      limit: 2,
    });
  });

  it('rejects malformed cursor ids before querying invites', async () => {
    const cursor = encodeCursor('v1.projects.invites', 'not-an-object-id');
    expect((await calls.listInvites({ cursor }))._getStatusCode()).toBe(422);
    expect(mockFindInvites).not.toHaveBeenCalled();
  });

  it('reports a failed invite query as an error rather than an empty page', async () => {
    mockFindInvites.mockRejectedValueOnce(new Error('Invite lookup unavailable'));
    expect((await calls.listInvites())._getStatusCode()).toBe(500);
  });

  it('answers 404 for a project the caller cannot share, and 422 for an unknown status', async () => {
    mockFindShareAccessById.mockResolvedValue(null);
    expect((await calls.listInvites())._getStatusCode()).toBe(404);
    expect(mockFindInvites).not.toHaveBeenCalled();

    mockFindShareAccessById.mockResolvedValue(PROJECT);
    expect((await calls.listInvites({ status: 'refused' }))._getStatusCode()).toBe(422);
  });

  it('creates an invite and returns its link once', async () => {
    const res = await calls.createInvite({
      permissions: ['read', 'update'],
      recipients: ['teammate@example.com'],
      description: 'hello',
      expires_at: '2999-01-01T00:00:00.000Z',
    });

    expect(res._getStatusCode()).toBe(200);
    expect(CreatedProjectInviteSchema.strict().safeParse(res._getJSONData()).success).toBe(true);
    expect(mockOutboundGate).toHaveBeenCalledTimes(1);
    expect(mockCreateInvite).toHaveBeenCalledWith(expect.anything(), PROJECT_ID, {
      permissions: ['read', 'update'],
      recipients: ['teammate@example.com'],
      description: 'hello',
      expiresAt: new Date('2999-01-01T00:00:00.000Z'),
    });
  });

  it('refuses an account the outbound gate blocks (403) before creating anything', async () => {
    mockOutboundGate.mockRejectedValue(new ForbiddenError('Outbound actions are restricted'));
    expect((await calls.createInvite())._getStatusCode()).toBe(403);
    expect(mockCreateInvite).not.toHaveBeenCalled();
  });

  it('refuses an invite from a key whose exposure ceiling is private (403) before creating anything', async () => {
    withScopes([ApiKeyScope.WRITE_PROJECTS], 'private');
    const res = await calls.createInvite();
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData()).toMatchObject({
      errorCode: 'exposure_ceiling_exceeded',
      exposure_ceiling: 'private',
      audience: 'organization',
    });
    expect(mockCreateInvite).not.toHaveBeenCalled();
  });

  it.each([['organization' as const], ['public' as const]])(
    'creates an invite for a key whose exposure ceiling is %s',
    async ceiling => {
      withScopes([ApiKeyScope.WRITE_PROJECTS], ceiling);
      expect((await calls.createInvite())._getStatusCode()).toBe(200);
      expect(mockCreateInvite).toHaveBeenCalledTimes(1);
    }
  );

  it('lets a private-ceiling key list invites', async () => {
    withScopes([ApiKeyScope.WRITE_PROJECTS], 'private');
    expect((await calls.listInvites())._getStatusCode()).toBe(200);
  });

  it('answers 422 for a past expiry, a camelCase field or no permissions', async () => {
    for (const body of [
      { permissions: ['read'], recipients: ['teammate@example.com'], expires_at: '2000-01-01T00:00:00.000Z' },
      { permissions: ['read'], recipients: ['teammate@example.com'], expiresAt: '2999-01-01T00:00:00.000Z' },
      { permissions: [], recipients: ['teammate@example.com'] },
      { permissions: ['read'] },
      { permissions: ['read'], recipients: [] },
    ]) {
      expect((await calls.createInvite(body))._getStatusCode()).toBe(422);
    }
    expect(mockCreateInvite).not.toHaveBeenCalled();
  });
});

describe('/api/v1/projects/{id}/system-prompts', () => {
  beforeEach(() => withScopes([ApiKeyScope.WRITE_PROJECTS]));

  it('adds prompts and returns them in order', async () => {
    const res = await calls.addPrompts();

    expect(res._getStatusCode()).toBe(200);
    expect(ProjectSystemPromptsResponseSchema.strict().safeParse(res._getJSONData()).success).toBe(true);
    expect(res._getJSONData().system_prompts).toEqual([
      { file_id: FILE_ID, enabled: false },
      { file_id: '65b000000000000000000001', enabled: true },
    ]);
    expect(mockAddPrompts).toHaveBeenCalledWith(expect.anything(), PROJECT_ID, [FILE_ID]);
  });

  it('sets the enabled state rather than flipping it', async () => {
    expect((await calls.updatePrompt({ enabled: false }))._getStatusCode()).toBe(200);
    expect(mockSetPrompt).toHaveBeenCalledWith(expect.anything(), PROJECT_ID, FILE_ID, false);
  });

  it('removes one prompt', async () => {
    expect((await calls.removePrompt())._getStatusCode()).toBe(204);
    expect(mockRemovePrompts).toHaveBeenCalledWith(expect.anything(), PROJECT_ID, [FILE_ID]);
  });

  it('answers 404 for a file that is not a prompt', async () => {
    mockSetPrompt.mockRejectedValue(new NotFoundError('System prompt not found'));
    expect((await calls.updatePrompt())._getStatusCode()).toBe(404);
  });

  it('answers 422 for the SPA spelling or a missing state', async () => {
    expect((await calls.addPrompts({ fileIds: [FILE_ID] }))._getStatusCode()).toBe(422);
    expect((await calls.updatePrompt({}))._getStatusCode()).toBe(422);
    expect(mockAddPrompts).not.toHaveBeenCalled();
    expect(mockSetPrompt).not.toHaveBeenCalled();
  });
});

// Keep the real shared mutations and services here: a write scope does not grant project ownership
// or update access. Only persistence and cleanup I/O are substituted.
describe('project permissions through the real mutation and service gates', () => {
  beforeEach(() => {
    withScopes([ApiKeyScope.WRITE_PROJECTS]);
    mockUpdateProject.mockReset();
    mockFindAccessibleById.mockReset();
    mockFindUpdateAccessById.mockReset();
  });

  it('rejects a non-owner removing another member with 403', async () => {
    const mutations = await vi.importActual<typeof import('@server/projects/projectSharingMutations')>(
      '@server/projects/projectSharingMutations'
    );
    mockRemoveMember.mockImplementationOnce(mutations.removeProjectMember);
    mockFindAccessibleById.mockResolvedValue({ ...PROJECT, userId: OTHER_USER, users: [{ userId: ME }] });

    expect((await calls.removeMember())._getStatusCode()).toBe(403);
    expect(mockFindAccessibleById).toHaveBeenCalledWith(expect.objectContaining({ id: ME }), PROJECT_ID);
    expect(mockUpdateProject).not.toHaveBeenCalled();
  });

  it('rejects a read-only sharee setting a prompt with 404 and no write', async () => {
    const mutations = await vi.importActual<typeof import('@server/projects/projectSharingMutations')>(
      '@server/projects/projectSharingMutations'
    );
    mockSetPrompt.mockImplementationOnce(mutations.setProjectSystemPrompt);
    mockFindUpdateAccessById.mockResolvedValue(null);

    expect((await calls.updatePrompt({ enabled: false }))._getStatusCode()).toBe(404);
    expect(mockFindUpdateAccessById).toHaveBeenCalledWith(expect.objectContaining({ id: ME }), PROJECT_ID);
    expect(mockUpdateProject).not.toHaveBeenCalled();
  });
});

describe('/api/v1/projects/{id}/invites - feature use', () => {
  beforeEach(() => withScopes([ApiKeyScope.WRITE_PROJECTS]));

  it('records project_shared once the invite exists', async () => {
    await calls.createInvite();
    expect(recordUse).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'project_shared');
  });

  it('records nothing when the invite fails', async () => {
    mockCreateInvite.mockRejectedValue(new NotFoundError('Project not found'));
    expect((await calls.createInvite())._getStatusCode()).toBe(404);
    expect(recordUse).not.toHaveBeenCalled();
  });
});
