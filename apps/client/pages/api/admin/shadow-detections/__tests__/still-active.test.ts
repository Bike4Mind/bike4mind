import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ApiKeyScope } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  handlers: {} as Record<string, (req: unknown, res: unknown) => Promise<void>>,
  options: [] as unknown[],
  findConfirmedStillActive: vi.fn(),
  keep: vi.fn(),
  undo: vi.fn(),
  findUser: vi.fn(),
  userWrite: vi.fn(),
  record: vi.fn(),
  inTransaction: false,
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    h.options.push(options);
    const chain = {
      use: () => chain,
      get: (fn: (req: unknown, res: unknown) => Promise<void>) => {
        h.handlers.get = fn;
        return chain;
      },
      post: (fn: (req: unknown, res: unknown) => Promise<void>) => {
        h.handlers.post = fn;
        return chain;
      },
    };
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  shadowDetectionRepository: { findConfirmedStillActive: h.findConfirmedStillActive },
  detectionKeepActiveRepository: { keep: h.keep, undo: h.undo },
  userRepository: { findById: h.findUser, update: h.userWrite, updateOne: h.userWrite },
  withTransaction: async (run: () => Promise<unknown>) => {
    h.inTransaction = true;
    try {
      return await run();
    } finally {
      h.inTransaction = false;
    }
  },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: h.record,
}));

import '@pages/api/admin/shadow-detections/still-active';
import '@pages/api/admin/shadow-detections/keep-active';

const ADMIN_ID = 'a'.repeat(24);
const USER_ID = 'b'.repeat(24);
const REASON = 'Known partner account';

const call = async (method: 'GET' | 'POST', body?: Record<string, unknown>) => {
  const { req, res } = createMocks({ method, body });
  Object.assign(req, { user: { id: ADMIN_ID, isAdmin: true }, logger: { error: vi.fn(), warn: vi.fn() } });
  await h.handlers[method === 'GET' ? 'get' : 'post'](req, res);
  return res;
};

beforeEach(() => {
  vi.clearAllMocks();
  h.findUser.mockResolvedValue({ id: USER_ID, name: 'Sample User' });
  h.keep.mockResolvedValue(true);
  h.undo.mockResolvedValue(true);
  h.record.mockImplementation(async () => expect(h.inTransaction).toBe(true));
});

it('reads with the support permission and changes "Keep active" with the moderation permission', () => {
  expect(h.options).toEqual([
    { auth: 'jwtOnly', requiredScopes: [ApiKeyScope.ADMIN], adminPermissions: { GET: 'support:read' } },
    { auth: 'jwtOnly', requiredScopes: [ApiKeyScope.ADMIN], adminPermissions: { POST: 'users:moderate' } },
  ]);
});

it('GET still-active returns the accounts, their cases and the kept ones', async () => {
  const stillActive = {
    userIds: [USER_ID],
    cases: [{ detectionId: 'd1', detector: 'accountCampaign', userIds: [USER_ID] }],
    kept: [{ userId: 'c'.repeat(24), keptByName: 'Sample Admin', keptAt: new Date('2026-12-01T00:00:00Z') }],
  };
  h.findConfirmedStillActive.mockResolvedValue(stillActive);

  const res = await call('GET');

  expect(res._getStatusCode()).toBe(200);
  expect(res._getJSONData()).toEqual(JSON.parse(JSON.stringify(stillActive)));
});

describe('POST keep-active', () => {
  it('keeps the account active and audits the reason in the same transaction, changing no account', async () => {
    const res = await call('POST', { action: 'keep', userId: USER_ID.toUpperCase(), reason: REASON });

    expect(res._getJSONData()).toEqual({ changed: true });
    expect(h.keep).toHaveBeenCalledWith(USER_ID, ADMIN_ID);
    expect(h.record).toHaveBeenCalledTimes(1);
    expect(h.record.mock.calls[0][1]).toMatchObject({
      action: 'security.detection.account_kept_active',
      target: { kind: 'user', id: USER_ID, displayName: 'Sample User' },
      reason: REASON,
    });
    expect(h.userWrite).not.toHaveBeenCalled();
  });

  it('undoes without a reason and audits that', async () => {
    const res = await call('POST', { action: 'undo', userId: USER_ID });

    expect(res._getJSONData()).toEqual({ changed: true });
    expect(h.undo).toHaveBeenCalledWith(USER_ID);
    expect(h.record.mock.calls[0][1]).toMatchObject({ action: 'security.detection.account_kept_active_undone' });
  });

  it('writes no audit entry when nothing changed', async () => {
    h.keep.mockResolvedValue(false);

    expect((await call('POST', { action: 'keep', userId: USER_ID, reason: REASON }))._getJSONData()).toEqual({
      changed: false,
    });
    expect(h.record).not.toHaveBeenCalled();
  });

  it('fails when the audit entry cannot be written, so the decision rolls back with it', async () => {
    h.record.mockRejectedValue(new Error('audit down'));

    await expect(call('POST', { action: 'keep', userId: USER_ID, reason: REASON })).rejects.toThrow('audit down');
  });

  it.each([
    ['a missing reason', { action: 'keep', userId: USER_ID, reason: '' }, 400],
    ['an invalid account id', { action: 'keep', userId: 'nope', reason: REASON }, 400],
    ['an unknown action', { action: 'suspend', userId: USER_ID, reason: REASON }, 400],
    ["the admin's own account", { action: 'keep', userId: ADMIN_ID, reason: REASON }, 403],
  ])('rejects %s', async (_case, body, statusCode) => {
    await expect(call('POST', body)).rejects.toMatchObject({ statusCode });
    expect(h.keep).not.toHaveBeenCalled();
  });

  it('answers an unknown account with 404', async () => {
    h.findUser.mockResolvedValue(null);

    await expect(call('POST', { action: 'undo', userId: USER_ID })).rejects.toMatchObject({ statusCode: 404 });
    expect(h.undo).not.toHaveBeenCalled();
  });
});
