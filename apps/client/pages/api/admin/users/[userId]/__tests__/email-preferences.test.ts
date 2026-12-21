import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ForbiddenError,
  meetsAdminPermissionRequirement,
  missingAdminPermissionMessage,
  type AdminPermissionId,
  type AdminPermissionRequirement,
} from '@bike4mind/common';

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
type AdminIdentity = { isAdmin?: boolean; adminPermissions?: AdminPermissionId[] };

const h = vi.hoisted(() => ({
  options: null as null | { auth?: unknown; adminPermissions: Record<string, unknown> },
  handlers: {} as Record<string, Handler>,
  findById: vi.fn(),
  findByEmail: vi.fn(),
  clearGlobalUnsubscribe: vi.fn(),
  resubscribeToCategory: vi.fn(),
  unsubscribeFromCategory: vi.fn(),
  globalUnsubscribe: vi.fn(),
  inTransaction: false,
  writesInTransaction: [] as boolean[],
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: { adminPermissions: Partial<Record<string, AdminPermissionRequirement>> }) => {
    h.options = options;
    const gated =
      (method: string, fn: Handler): Handler =>
      async (req, res) => {
        const requirement = options.adminPermissions[method];
        if (requirement && !meetsAdminPermissionRequirement((req as { user?: AdminIdentity }).user, requirement)) {
          throw new ForbiddenError(missingAdminPermissionMessage(requirement));
        }
        return fn(req, res);
      };
    const chain = {
      use: () => chain,
      get: (fn: Handler) => ((h.handlers.GET = gated('GET', fn)), chain),
      post: (fn: Handler) => ((h.handlers.POST = gated('POST', fn)), chain),
    };
    return chain;
  },
}));
// Records whether each write ran inside the transaction callback; a thrown callback rejects, as the real one does.
vi.mock('@bike4mind/db-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/db-core')>()),
  withTransaction: async <T>(fn: () => Promise<T>): Promise<T> => {
    h.inTransaction = true;
    try {
      return await fn();
    } finally {
      h.inTransaction = false;
    }
  },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: { findById: h.findById } }));
vi.mock('@bike4mind/database/models/infra/email/EmailPreferencesModel', () => ({
  emailPreferencesRepository: {
    findByEmail: h.findByEmail,
    clearGlobalUnsubscribe: h.clearGlobalUnsubscribe,
    resubscribeToCategory: h.resubscribeToCategory,
    unsubscribeFromCategory: h.unsubscribeFromCategory,
    globalUnsubscribe: h.globalUnsubscribe,
  },
}));
// parseAdminActionReason stays real so a missing reason is the route's own 400.
vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: vi.fn().mockResolvedValue(null),
}));

import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';

await import('../email-preferences');

const REASON = 'User asked support to get emails again';

const makeReq = (body?: unknown, user: AdminIdentity & { id: string } = { id: 'admin-1', isAdmin: true }) => ({
  query: { userId: 'user-1' },
  body,
  user: { username: 'admin', ...user },
  headers: {},
  logger: { info: vi.fn(), error: vi.fn() },
});

const makeRes = () => {
  const res = { body: undefined as unknown, json: vi.fn() };
  res.json.mockImplementation((payload: unknown) => ((res.body = payload), res));
  return res;
};

const call = async (method: 'GET' | 'POST', body?: unknown, user?: AdminIdentity & { id: string }) => {
  const res = makeRes();
  await h.handlers[method](makeReq(body, user), res);
  return res;
};

describe('/api/admin/users/[userId]/email-preferences', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.findById.mockResolvedValue({ id: 'user-1', email: 'reader@example.com', username: 'reader' });
    h.findByEmail.mockResolvedValue({
      email: 'reader@example.com',
      unsubscribedCategories: ['newsletter'],
      globalUnsubscribe: true,
    });
    h.clearGlobalUnsubscribe.mockResolvedValue({ ok: true });
    h.writesInTransaction = [];
    const track = () => (h.writesInTransaction.push(h.inTransaction), Promise.resolve());
    h.resubscribeToCategory.mockImplementation(track);
    h.unsubscribeFromCategory.mockImplementation(track);
    vi.mocked(recordAdminActionFromRequest).mockImplementation(async () => (track(), null));
  });

  it('is JWT-only, and gates GET on support:read and POST on users:moderate', () => {
    expect(h.options).toMatchObject({ auth: 'jwtOnly' });
    expect(h.options?.adminPermissions).toEqual({ GET: 'support:read', POST: 'users:moderate' });
  });

  it("GET returns the user's preferences, defaulting to subscribed when no record exists", async () => {
    expect((await call('GET')).body).toEqual({
      data: { email: 'reader@example.com', unsubscribedCategories: ['newsletter'], globalUnsubscribe: true },
    });

    h.findByEmail.mockResolvedValue(null);
    expect((await call('GET')).body).toEqual({
      data: { email: 'reader@example.com', unsubscribedCategories: [], globalUnsubscribe: false },
    });
  });

  it('POST resubscribe clears the global flag and the chosen categories, and audits the reason', async () => {
    await call('POST', { action: 'resubscribe', categories: ['newsletter'], global: true, reason: REASON });

    expect(h.clearGlobalUnsubscribe).toHaveBeenCalledWith('reader@example.com');
    expect(h.resubscribeToCategory).toHaveBeenCalledWith('reader@example.com', 'newsletter');
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'user.email_preferences.reset', reason: REASON })
    );
  });

  it('POST unsubscribe (the Undo) puts the unsubscribes back', async () => {
    await call('POST', { action: 'unsubscribe', categories: ['newsletter'], global: true, reason: REASON });

    expect(h.unsubscribeFromCategory).toHaveBeenCalledWith('reader@example.com', 'newsletter');
    expect(h.globalUnsubscribe).toHaveBeenCalledWith('reader@example.com');
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'user.email_preferences.restored' })
    );
  });

  it('POST refuses to clear a suppressed address with a 409 and records nothing', async () => {
    h.clearGlobalUnsubscribe.mockResolvedValue({ ok: false, reason: 'suppressed' });

    await expect(
      call('POST', { action: 'resubscribe', categories: [], global: true, reason: REASON })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('POST rejects account emails, an empty change and a missing reason', async () => {
    await expect(
      call('POST', { action: 'resubscribe', categories: ['transactional'], global: false, reason: REASON })
    ).rejects.toThrow();
    await expect(
      call('POST', { action: 'resubscribe', categories: [], global: false, reason: REASON })
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(call('POST', { action: 'resubscribe', categories: ['newsletter'], global: false })).rejects.toThrow();
    expect(h.resubscribeToCategory).not.toHaveBeenCalled();
  });

  it('POST is refused without users:moderate', async () => {
    await expect(
      call(
        'POST',
        { action: 'resubscribe', categories: ['newsletter'], global: false, reason: REASON },
        { id: 'admin-2', adminPermissions: ['support:read'] }
      )
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('POST runs the preference writes and the audit entry in one transaction', async () => {
    await call('POST', {
      action: 'resubscribe',
      categories: ['newsletter', 'marketing'],
      global: false,
      reason: REASON,
    });
    expect(h.writesInTransaction).toEqual([true, true, true]);
  });

  it('POST fails when the audit write fails, so the transaction rolls the reset back', async () => {
    vi.mocked(recordAdminActionFromRequest).mockRejectedValueOnce(new Error('audit down'));
    await expect(
      call('POST', { action: 'resubscribe', categories: ['newsletter'], global: false, reason: REASON })
    ).rejects.toThrow('audit down');
  });
});
