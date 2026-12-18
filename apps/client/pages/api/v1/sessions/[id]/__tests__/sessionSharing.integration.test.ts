// @vitest-environment node
/**
 * /api/v1/sessions/{id}/invites[/{invite_id}] through the REAL baseApi chain (apiKeyAuth and the error
 * handler included), so each contract's scopes reach the gate and its statuses map as documented.
 * Same harness shape as ../../../projects/[id]/__tests__/projectSharing.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import type { NextFunction } from 'express';
import { createMocks } from 'node-mocks-http';

const {
  mockValidate,
  mockFindUser,
  mockRateLimit,
  mockFindShareAccessById,
  mockFindInvites,
  mockFindInviteById,
  mockMarkRevoked,
  mockCancelInviteById,
  mockOutboundGate,
  mockCreateInvite,
} = vi.hoisted(() => ({
  mockValidate: vi.fn(),
  mockFindUser: vi.fn(),
  mockRateLimit: vi.fn(),
  mockFindShareAccessById: vi.fn(),
  mockFindInvites: vi.fn(),
  mockFindInviteById: vi.fn(),
  mockMarkRevoked: vi.fn(),
  mockCancelInviteById: vi.fn(),
  mockOutboundGate: vi.fn(),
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
vi.mock('@server/managers/createDocumentInvite', () => ({
  createDocumentInvite: (...a: unknown[]) => mockCreateInvite(...a),
}));
vi.mock('@bike4mind/services', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    sharingService: {
      ...(actual.sharingService as object),
      cancelInviteById: (...a: unknown[]) => mockCancelInviteById(...a),
    },
  };
});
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
    sessionRepository: {
      shareable: { findShareAccessById: (...a: unknown[]) => mockFindShareAccessById(...a) },
    },
    inviteRepository: {
      findPageByDocumentId: (...a: unknown[]) => mockFindInvites(...a),
      findById: (...a: unknown[]) => mockFindInviteById(...a),
      markRevoked: (...a: unknown[]) => mockMarkRevoked(...a),
    },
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
  BadRequestError,
  CreatedSessionInviteSchema,
  SessionInviteSchema,
  type ApiKeyExposureCeiling,
} from '@bike4mind/common';
import invitesHandler from '../invites/index';
import inviteHandler from '../invites/[invite_id]';
import { decodeCursor } from '@server/utils/cursorPagination';

const ME = 'user-1';
const SESSION_ID = '65a000000000000000000001';
const OTHER_SESSION_ID = '65a000000000000000000002';
const INVITE_ID = '65d000000000000000000001';
const SESSION = { id: SESSION_ID, name: 'Notes', userId: ME };

const invite = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  type: 'Session',
  documentId: SESSION_ID,
  permissions: ['read'],
  recipients: { pending: [], accepted: [], refused: [] },
  typedRecipients: [],
  inviterId: ME,
  isLinkOnly: true,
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

type FireInit = { method: 'GET' | 'POST' | 'DELETE'; url: string; query?: object; body?: object };

async function fire(handler: typeof invitesHandler, init: FireInit) {
  const { req, res } = createMocks(
    { ...init, headers: { 'x-api-key': 'sk-test-valid-key', 'content-type': 'application/json' } } as never,
    { eventEmitter: EventEmitter }
  );
  await handler(req as unknown as Parameters<typeof handler>[0], res as unknown as Parameters<typeof handler>[1]);
  return res;
}

const base = `/api/v1/sessions/${SESSION_ID}`;
const calls = {
  list: (query: Record<string, string> = {}, id = SESSION_ID) =>
    fire(invitesHandler, { method: 'GET', url: `${base}/invites`, query: { id, ...query } }),
  create: (body: object = { permissions: ['read'] }, id = SESSION_ID) =>
    fire(invitesHandler, { method: 'POST', url: `${base}/invites`, query: { id }, body }),
  revoke: (inviteId = INVITE_ID, id = SESSION_ID) =>
    fire(inviteHandler, { method: 'DELETE', url: `${base}/invites/${inviteId}`, query: { id, invite_id: inviteId } }),
};

beforeEach(() => {
  vi.clearAllMocks();
  withScopes([ApiKeyScope.WRITE_NOTEBOOKS]);
  mockFindUser.mockResolvedValue({ id: ME, _id: ME, groups: [], isBanned: false, disputePending: false });
  mockRateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: {} });
  mockFindShareAccessById.mockResolvedValue(SESSION);
  mockFindInvites.mockResolvedValue([invite(INVITE_ID)]);
  mockFindInviteById.mockResolvedValue(invite(INVITE_ID));
  mockCancelInviteById.mockResolvedValue(invite(INVITE_ID, { remaining: 0 }));
  mockMarkRevoked.mockResolvedValue(invite(INVITE_ID, { remaining: 0, revokedAt: new Date() }));
  mockOutboundGate.mockResolvedValue(undefined);
  mockCreateInvite.mockImplementation(async () => {
    const { token: _token, typedRecipients: _typed, ...view } = invite('65d000000000000000000002');
    return { ...view, link: 'https://app.example.test/share/secret-token' };
  });
});

describe('scope enforcement', () => {
  it.each([[ApiKeyScope.READ_NOTEBOOKS], [ApiKeyScope.WRITE_NOTEBOOKS]])('a %s key can list invites', async scope => {
    withScopes([scope]);
    expect((await calls.list())._getStatusCode()).toBe(200);
  });

  it('a notebooks:read key can neither create nor revoke (403)', async () => {
    withScopes([ApiKeyScope.READ_NOTEBOOKS]);
    for (const write of [() => calls.create(), () => calls.revoke()]) {
      const res = await write();
      expect(res._getStatusCode()).toBe(403);
      expect(res._getJSONData().required_scopes).toEqual([ApiKeyScope.WRITE_NOTEBOOKS]);
    }
    expect(mockCreateInvite).not.toHaveBeenCalled();
    expect(mockCancelInviteById).not.toHaveBeenCalled();
    expect(mockMarkRevoked).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/sessions/{id}/invites', () => {
  it('creates a link-only share link when recipients are omitted, and returns the link once', async () => {
    const res = await calls.create();

    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(CreatedSessionInviteSchema.strict().safeParse(body).success).toBe(true);
    expect(body.link).toMatch(/\/share\/secret-token$/);
    expect(body.link_only).toBe(true);
    expect(body.revoked_at).toBeNull();
    expect(mockCreateInvite).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: 'Session',
        id: SESSION_ID,
        body: expect.objectContaining({ permissions: ['read'], recipients: [] }),
      })
    );
  });

  it('answers 404 for a session the caller cannot share and for a malformed id, creating nothing', async () => {
    mockFindShareAccessById.mockResolvedValueOnce(null);
    expect((await calls.create())._getStatusCode()).toBe(404);
    expect((await calls.create({ permissions: ['read'] }, 'not-an-id'))._getStatusCode()).toBe(404);
    expect(mockCreateInvite).not.toHaveBeenCalled();
  });

  it('answers 422 for a past expiry, a camelCase field or no permissions', async () => {
    for (const body of [
      { permissions: ['read'], expires_at: '2000-01-01T00:00:00Z' },
      { permissions: ['read'], expiresAt: '2099-01-01T00:00:00Z' },
      { permissions: [] },
    ]) {
      expect((await calls.create(body))._getStatusCode()).toBe(422);
    }
    expect(mockCreateInvite).not.toHaveBeenCalled();
  });

  const LINK_ONLY = { permissions: ['read'] };
  const TO_RECIPIENT = { permissions: ['read'], recipients: ['teammate@example.com'] };

  it.each([
    ['private' as const, LINK_ONLY, 'public'],
    ['private' as const, TO_RECIPIENT, 'organization'],
    ['organization' as const, LINK_ONLY, 'public'],
  ])(
    'refuses an invite from a key whose exposure ceiling is %s (403) before creating anything: %j',
    async (ceiling, body, audience) => {
      withScopes([ApiKeyScope.WRITE_NOTEBOOKS], ceiling);
      const res = await calls.create(body);
      expect(res._getStatusCode()).toBe(403);
      expect(res._getJSONData()).toMatchObject({
        errorCode: 'exposure_ceiling_exceeded',
        exposure_ceiling: ceiling,
        audience,
      });
      expect(mockCreateInvite).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['organization' as const, TO_RECIPIENT],
    ['public' as const, TO_RECIPIENT],
    ['public' as const, LINK_ONLY],
  ])('creates an invite for a key whose exposure ceiling is %s: %j', async (ceiling, body) => {
    withScopes([ApiKeyScope.WRITE_NOTEBOOKS], ceiling);
    expect((await calls.create(body))._getStatusCode()).toBe(200);
    expect(mockCreateInvite).toHaveBeenCalledTimes(1);
  });

  it('lets a private-ceiling key list and revoke invites', async () => {
    withScopes([ApiKeyScope.WRITE_NOTEBOOKS], 'private');
    expect((await calls.list())._getStatusCode()).toBe(200);
    expect((await calls.revoke())._getStatusCode()).toBeLessThan(300);
  });

  it('answers 400 when the service refuses a permission the caller does not hold', async () => {
    mockCreateInvite.mockRejectedValueOnce(new BadRequestError('Cannot grant permissions you do not hold: update'));
    expect((await calls.create({ permissions: ['update'] }))._getStatusCode()).toBe(400);
  });
});

describe('GET /api/v1/sessions/{id}/invites', () => {
  it('lists invites without the link or token, revoked ones with revoked_at', async () => {
    mockFindInvites.mockResolvedValueOnce([
      invite(INVITE_ID),
      invite('65d000000000000000000002', { remaining: 0, revokedAt: new Date('2026-02-01T00:00:00.000Z') }),
    ]);
    const res = await calls.list();

    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    for (const item of body.data) expect(SessionInviteSchema.strict().safeParse(item).success).toBe(true);
    expect(body.data.map((item: { revoked_at: string | null }) => item.revoked_at)).toEqual([
      null,
      '2026-02-01T00:00:00.000Z',
    ]);
    expect(JSON.stringify(body)).not.toMatch(/secret-token|"link"|typedRecipients|inviterId/);
  });

  it('pages by id with a session-scoped cursor', async () => {
    mockFindInvites.mockResolvedValueOnce([invite(INVITE_ID), invite('65d000000000000000000002')]);
    const first = (await calls.list({ limit: '1' }))._getJSONData();

    expect(decodeCursor(first.next_cursor, 'v1.sessions.invites')).toBe(INVITE_ID);
    expect(mockFindInvites).toHaveBeenLastCalledWith(SESSION_ID, {
      type: 'Session',
      status: undefined,
      afterId: undefined,
      limit: 2,
    });
  });

  it('answers 404 for a session the caller cannot share, and for a malformed id', async () => {
    mockFindShareAccessById.mockResolvedValueOnce(null);
    expect((await calls.list())._getStatusCode()).toBe(404);
    expect((await calls.list({}, 'not-an-id'))._getStatusCode()).toBe(404);
    expect(mockFindInvites).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/v1/sessions/{id}/invites/{invite_id}', () => {
  it('closes the invite and stamps revokedAt, answering 204', async () => {
    const res = await calls.revoke();

    expect(res._getStatusCode()).toBe(204);
    expect(mockCancelInviteById).toHaveBeenCalledWith(expect.anything(), { id: INVITE_ID }, expect.anything());
    expect(mockMarkRevoked).toHaveBeenCalledWith(INVITE_ID);
  });

  it('closes a named invite without stamping revokedAt, judging a pre-flag row before the cancel', async () => {
    const named = { pending: ['b@example.com'], accepted: [], refused: [] };
    mockFindInviteById.mockResolvedValueOnce(invite(INVITE_ID, { isLinkOnly: false, recipients: named }));
    expect((await calls.revoke())._getStatusCode()).toBe(204);
    mockFindInviteById.mockResolvedValueOnce(invite(INVITE_ID, { isLinkOnly: undefined, recipients: named }));
    expect((await calls.revoke())._getStatusCode()).toBe(204);

    expect(mockCancelInviteById).toHaveBeenCalledTimes(2);
    expect(mockMarkRevoked).not.toHaveBeenCalled();
  });

  it('answers 404 for an invite of another session or another type, revoking nothing', async () => {
    mockFindInviteById.mockResolvedValueOnce(invite(INVITE_ID, { documentId: OTHER_SESSION_ID }));
    expect((await calls.revoke())._getStatusCode()).toBe(404);
    mockFindInviteById.mockResolvedValueOnce(invite(INVITE_ID, { type: 'FabFile' }));
    expect((await calls.revoke())._getStatusCode()).toBe(404);
    mockFindInviteById.mockResolvedValueOnce(null);
    expect((await calls.revoke())._getStatusCode()).toBe(404);
    expect(mockCancelInviteById).not.toHaveBeenCalled();
    expect(mockMarkRevoked).not.toHaveBeenCalled();
  });

  it('answers 404 for a session the caller cannot share and for malformed ids', async () => {
    mockFindShareAccessById.mockResolvedValueOnce(null);
    expect((await calls.revoke())._getStatusCode()).toBe(404);
    expect((await calls.revoke('not-an-id'))._getStatusCode()).toBe(404);
    expect((await calls.revoke(INVITE_ID, 'not-an-id'))._getStatusCode()).toBe(404);
    expect(mockFindInviteById).not.toHaveBeenCalled();
    expect(mockMarkRevoked).not.toHaveBeenCalled();
  });
});
