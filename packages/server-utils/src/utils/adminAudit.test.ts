import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

const h = vi.hoisted(() => ({
  append: vi.fn(),
  findById: vi.fn(),
  findOrganizationById: vi.fn(),
  organizationAudit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@bike4mind/database/models/infra/admin/AdminAuditLogModel', () => ({
  adminAuditLogRepository: { append: h.append },
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({
  adminSettingsRepository: { findAll: async () => [], findBySettingNames: async () => [] },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findById: h.findOrganizationById },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: { findById: h.findById } }));
vi.mock('./organizationAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('./organizationAudit')>()),
  recordOrganizationAuditEvent: h.organizationAudit,
}));

import {
  CreditBalanceCapExceededError,
  CreditHolderType,
  ORG_CREDIT_BALANCE_CAP,
  USER_CREDIT_BALANCE_CAP,
} from '@bike4mind/common';
import {
  ADMIN_ACTION_REASON_MISSING_MESSAGE,
  auditBalanceCapRefusal,
  denySelfAdminAction,
  parseAdminActionReason,
  recordAdminActionFromRequest,
  resolveAdminAuditFromRequest,
  systemAuditActor,
  userAuditTarget,
  type RecordAdminActionFromRequestInput,
} from './adminAudit';

type RequestOverrides = {
  user?: Record<string, unknown>;
  apiKeyInfo?: { keyId: string };
  url?: string;
};

// recordAdminActionFromRequest's own request type: a structural slice of the client's Express
// augmentation, which this package's typecheck does not load.
type AuditRequest = Parameters<typeof recordAdminActionFromRequest>[0] & { logger: { error: Mock } };

const buildRequest = (overrides: RequestOverrides = {}): AuditRequest =>
  ({
    user: {
      id: 'admin-1',
      username: 'admin-user',
      name: 'Admin One',
      email: 'admin@example.com',
      isAdmin: true,
    },
    headers: { 'user-agent': 'vitest-agent', 'cloudfront-viewer-address': '203.0.113.7:4711' },
    socket: { remoteAddress: '198.51.100.1' },
    requestId: 'req-1',
    url: '/api/admin/users/u1/credits',
    logger: { error: vi.fn() },
    ...overrides,
  }) as unknown as AuditRequest;

const baseInput: RecordAdminActionFromRequestInput = {
  action: 'user.credits.adjusted',
  target: { kind: 'user', id: 'u1', displayName: 'Target User' },
  summary: 'Granted credits',
};

const appended = () => h.append.mock.calls[0][0];

describe('recordAdminActionFromRequest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.append.mockImplementation(async (entry: Record<string, unknown>) => ({ id: 'entry-1', ...entry }));
  });

  it('records a plain admin as the actor', async () => {
    await recordAdminActionFromRequest(buildRequest(), baseInput);

    expect(appended().actor).toEqual({
      kind: 'user',
      scope: 'platform',
      userId: 'admin-1',
      email: 'admin@example.com',
      name: 'Admin One',
      wasAdmin: true,
    });
    expect(appended().context).toMatchObject({
      userAgent: 'vitest-agent',
      requestId: 'req-1',
      route: '/api/admin/users/u1/credits',
      source: 'admin_ui',
    });
    expect(appended().context.ip).toBe('203.0.113.7');
    expect(h.findById).not.toHaveBeenCalled();
  });

  it('honours actorScope and falls back to username when name is empty', async () => {
    const req = buildRequest({ user: { id: 'a', username: 'fallback', name: '', email: null, isAdmin: true } });
    await recordAdminActionFromRequest(req, { ...baseInput, actorScope: 'organization' });

    expect(appended().actor).toMatchObject({ scope: 'organization', name: 'fallback', email: undefined });
  });

  it('attributes an impersonated request to the real admin', async () => {
    h.findById.mockResolvedValue({
      id: 'real-admin',
      username: 'real',
      name: 'Real Admin',
      email: 'real@example.com',
      isAdmin: true,
    });
    const req = buildRequest({
      user: {
        id: 'customer-1',
        username: 'cust',
        name: 'Customer',
        email: 'c@example.com',
        isAdmin: false,
        impersonatedBy: 'real-admin',
      },
    });

    await recordAdminActionFromRequest(req, baseInput);

    expect(h.findById).toHaveBeenCalledWith('real-admin');
    expect(appended().actor).toEqual({
      kind: 'user',
      scope: 'platform',
      userId: 'real-admin',
      email: 'real@example.com',
      name: 'Real Admin',
      wasAdmin: true,
      impersonatedUserId: 'customer-1',
    });
  });

  it.each([true, false])(
    'keeps the real admin on an organization event when platform auditing fails (lookup %s)',
    async found => {
      h.findById.mockResolvedValue(
        found ? { id: 'real-admin', username: 'real', name: 'Real Admin', isAdmin: true } : null
      );
      h.append.mockRejectedValueOnce(new Error('platform audit unavailable'));
      const req = buildRequest({
        user: { id: 'member', username: 'member', name: 'Member', isAdmin: false, impersonatedBy: 'real-admin' },
      });
      const entry = await recordAdminActionFromRequest(req, {
        action: 'org.admins.updated',
        actorScope: 'organization',
        target: { kind: 'organization', id: 'org', displayName: 'Team' },
        summary: 'Updated managers',
      });
      expect(entry).toBeNull();
      expect(h.findById).toHaveBeenCalledExactlyOnceWith('real-admin');
      expect(h.organizationAudit).toHaveBeenCalledExactlyOnceWith({
        organizationId: 'org',
        actorUserId: 'real-admin',
        action: 'member.role_changed',
      });
    }
  );

  describe('when the organization audit event fails', () => {
    const input = {
      action: 'org.admins.updated' as const,
      actorScope: 'organization' as const,
      target: { kind: 'organization' as const, id: 'org', displayName: 'Team' },
      summary: 'Updated managers',
    };

    it('swallows the failure by default', async () => {
      h.organizationAudit.mockRejectedValueOnce(new Error('event write failed'));
      await expect(recordAdminActionFromRequest(buildRequest(), input)).resolves.toBeDefined();
    });

    it('rethrows it with strictOrganizationEvent', async () => {
      const failure = new Error('event write failed');
      h.organizationAudit.mockRejectedValueOnce(failure);
      await expect(recordAdminActionFromRequest(buildRequest(), input, { strictOrganizationEvent: true })).rejects.toBe(
        failure
      );
    });
  });

  it('mirrors a member role change into the team audit trail as member.role_changed', async () => {
    await recordAdminActionFromRequest(buildRequest(), {
      action: 'org.member.role_changed',
      actorScope: 'organization',
      organizationId: 'org',
      target: { kind: 'organization', id: 'org', displayName: 'Team' },
      summary: 'changed organization role to manager',
    });
    expect(h.organizationAudit).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org', action: 'member.role_changed' })
    );
  });

  it('falls back to an unknown admin when the impersonator cannot be found', async () => {
    h.findById.mockResolvedValue(null);
    const req = buildRequest({
      user: { id: 'customer-1', username: 'cust', name: 'Customer', isAdmin: false, impersonatedBy: 'ghost-admin' },
    });

    await recordAdminActionFromRequest(req, baseInput);

    expect(appended().actor).toMatchObject({
      kind: 'user',
      userId: 'ghost-admin',
      name: 'Unknown admin',
      impersonatedUserId: 'customer-1',
    });
  });

  it('records an API-key caller as an apiKey actor with api_key source', async () => {
    await recordAdminActionFromRequest(buildRequest({ apiKeyInfo: { keyId: 'key-9' } }), baseInput);

    expect(appended().actor).toMatchObject({ kind: 'apiKey', apiKeyId: 'key-9', userId: 'admin-1' });
    expect(appended().context.source).toBe('api_key');
  });

  it('writes the fallback actor and logs when the impersonator lookup rejects', async () => {
    h.findById.mockRejectedValue(new Error('db down'));
    const req = buildRequest({
      user: { id: 'customer-1', username: 'cust', name: 'Customer', isAdmin: false, impersonatedBy: 'real-admin' },
    });

    const entry = await recordAdminActionFromRequest(req, baseInput);

    expect(entry).not.toBeNull();
    expect(appended().actor).toMatchObject({
      userId: 'real-admin',
      name: 'Unknown admin',
      impersonatedUserId: 'customer-1',
    });
    expect(req.logger.error).toHaveBeenCalledWith(
      '[ADMIN_AUDIT_ACTOR_LOOKUP_FAILED]',
      expect.objectContaining({ impersonatedBy: 'real-admin' })
    );
  });

  it('combines impersonation with an API key', async () => {
    h.findById.mockResolvedValue({
      id: 'real-admin',
      username: 'real',
      name: 'Real Admin',
      email: null,
      isAdmin: true,
    });
    const req = buildRequest({
      user: { id: 'customer-1', username: 'cust', name: 'C', isAdmin: false, impersonatedBy: 'real-admin' },
      apiKeyInfo: { keyId: 'key-9' },
    });

    await recordAdminActionFromRequest(req, baseInput);

    expect(appended().actor).toMatchObject({
      kind: 'apiKey',
      apiKeyId: 'key-9',
      userId: 'real-admin',
      impersonatedUserId: 'customer-1',
    });
    expect(appended().context.source).toBe('api_key');
  });

  it('throws when the request is unauthenticated', async () => {
    const req = buildRequest();
    delete req.user;

    await expect(recordAdminActionFromRequest(req, baseInput)).rejects.toThrow(/authenticated/);
    expect(h.append).not.toHaveBeenCalled();
  });

  it('strips the query string from the route', async () => {
    await recordAdminActionFromRequest(buildRequest({ url: '/api/admin/x?token=secret&a=1' }), baseInput);

    expect(appended().context.route).toBe('/api/admin/x');
  });
});

describe('parseAdminActionReason', () => {
  it('points at a reload when no reason key was sent', () => {
    expect(() => parseAdminActionReason(undefined)).toThrow(ADMIN_ACTION_REASON_MISSING_MESSAGE);
    expect(ADMIN_ACTION_REASON_MISSING_MESSAGE).toMatch(/reload/i);
  });

  it('keeps the field-level message for an explicitly sent null', () => {
    expect(() => parseAdminActionReason(null)).toThrow('A reason is required');
  });

  it.each(['', '   ', 'abc'])('keeps the field-level message when a reason was sent but is unusable (%j)', value => {
    expect(() => parseAdminActionReason(value)).toThrow('A reason of at least 5 characters is required');
  });

  it('returns a trimmed valid reason', () => {
    expect(parseAdminActionReason('  Reproducing a ticket  ')).toBe('Reproducing a ticket');
  });
});

describe('systemAuditActor', () => {
  it('builds a platform system actor', () => {
    expect(systemAuditActor('cron')).toEqual({ kind: 'system', scope: 'platform', name: 'cron', wasAdmin: false });
  });
});

describe('denySelfAdminAction', () => {
  const denied = { action: 'user.mfa.denied', attempted: 'user.mfa.reset', target: baseInput.target } as const;

  beforeEach(() => {
    vi.clearAllMocks();
    h.append.mockImplementation(async (entry: Record<string, unknown>) => ({ id: 'entry-1', ...entry }));
  });

  it('throws the generic 403 message by default', async () => {
    await expect(denySelfAdminAction(buildRequest(), denied)).rejects.toThrow(
      'Admins cannot perform this action on their own account.'
    );
  });

  it('throws a caller-supplied message', async () => {
    await expect(denySelfAdminAction(buildRequest(), { ...denied, message: 'Use settings.' })).rejects.toThrow(
      'Use settings.'
    );
  });
});

describe('userAuditTarget', () => {
  beforeEach(() => h.findById.mockReset());

  it('labels the target with the email, then the username, then the id', async () => {
    h.findById.mockResolvedValueOnce({ email: 'a@example.com', username: 'a' });
    expect(await userAuditTarget('u1')).toEqual({ kind: 'user', id: 'u1', displayName: 'a@example.com' });
    h.findById.mockResolvedValueOnce({ username: 'a' });
    expect((await userAuditTarget('u1')).displayName).toBe('a');
    h.findById.mockResolvedValueOnce(null);
    expect((await userAuditTarget('u1')).displayName).toBe('u1');
  });
});

describe('resolveAdminAuditFromRequest', () => {
  it('returns the same actor and context recordAdminActionFromRequest would stamp', async () => {
    vi.clearAllMocks();
    h.append.mockImplementation(async (entry: Record<string, unknown>) => ({ id: 'entry-1', ...entry }));
    const req = buildRequest();

    const resolved = await resolveAdminAuditFromRequest(req);
    await recordAdminActionFromRequest(req, baseInput);

    expect(resolved.actor).toEqual(appended().actor);
    expect(resolved.context).toEqual(appended().context);
    expect(resolved.context.route).toBe('/api/admin/users/u1/credits');
  });

  it('throws when the request is unauthenticated', async () => {
    await expect(resolveAdminAuditFromRequest(buildRequest({ user: undefined }))).rejects.toThrow(
      'requires an authenticated request'
    );
  });
});

describe('auditBalanceCapRefusal', () => {
  const refusal = (ownerType: CreditHolderType, ownerId: string | null) =>
    new CreditBalanceCapExceededError({
      ownerType,
      ownerId,
      balance: 1_600_000,
      cap: ownerType === CreditHolderType.Organization ? ORG_CREDIT_BALANCE_CAP : USER_CREDIT_BALANCE_CAP,
      requestedCredits: 100_000,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    h.append.mockImplementation(async (entry: Record<string, unknown>) => ({ id: 'entry-1', ...entry }));
  });

  it('records a refused user grant as a denied credit action against the user', async () => {
    h.findById.mockResolvedValueOnce({ email: 'target@example.com' });

    await auditBalanceCapRefusal(buildRequest(), refusal(CreditHolderType.User, 'u1'), 'user.credits.adjusted');

    expect(appended()).toMatchObject({
      action: 'user.credits.denied',
      target: { kind: 'user', id: 'u1', displayName: 'target@example.com' },
      details: {
        attemptedAction: 'user.credits.adjusted',
        requestedCredits: 100_000,
        balance: 1_600_000,
        cap: USER_CREDIT_BALANCE_CAP,
      },
    });
    // A positive `credits` would count the refused grant toward the grant thresholds.
    expect(appended().details).not.toHaveProperty('credits');
    expect(appended().details).not.toHaveProperty('heldCredits');
  });

  it("records the credits the user's agents hold when they counted toward the refusal", async () => {
    h.findById.mockResolvedValueOnce({ email: 'target@example.com' });
    const withAgents = new CreditBalanceCapExceededError({
      ownerType: CreditHolderType.User,
      ownerId: 'u1',
      balance: 600_000,
      heldCredits: 1_000_000,
      cap: USER_CREDIT_BALANCE_CAP,
      requestedCredits: 100_000,
    });

    await auditBalanceCapRefusal(buildRequest(), withAgents, 'user.credits.adjusted');

    expect(appended().details).toMatchObject({ balance: 600_000, heldCredits: 1_000_000 });
  });

  it('targets the organization for a refused org grant', async () => {
    h.findOrganizationById.mockResolvedValueOnce({ name: 'Acme' });

    await auditBalanceCapRefusal(
      buildRequest(),
      refusal(CreditHolderType.Organization, 'org-1'),
      'org.credits.topped_up'
    );

    expect(appended().target).toEqual({ kind: 'organization', id: 'org-1', displayName: 'Acme' });
  });

  it('targets the named user when the action is recorded against one', async () => {
    h.findById.mockResolvedValueOnce({ username: 'grantee' });

    await auditBalanceCapRefusal(
      buildRequest(),
      refusal(CreditHolderType.Organization, null),
      'user.subscription.granted',
      { targetUserId: 'u2' }
    );

    expect(appended().target).toEqual({ kind: 'user', id: 'u2', displayName: 'grantee' });
  });

  it('ignores every other error', async () => {
    await auditBalanceCapRefusal(buildRequest(), new Error('boom'), 'user.credits.adjusted');
    expect(h.append).not.toHaveBeenCalled();
  });

  it('never throws when the denied entry cannot be written', async () => {
    h.findById.mockRejectedValueOnce(new Error('db down'));
    await expect(
      auditBalanceCapRefusal(buildRequest(), refusal(CreditHolderType.User, 'u1'), 'user.credits.adjusted')
    ).resolves.toBeUndefined();
  });
});
