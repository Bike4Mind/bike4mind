import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import {
  ApiKeyScope,
  type AdminApproval,
  CreditBalanceCapExceededError,
  CreditHolderType,
  ORG_CREDIT_BALANCE_CAP,
} from '@bike4mind/common';

// Captures the config so a test can assert requiredScopes: the scope gate lives in
// apiKeyAuth (real middleware, not exercised here), so asserting the handler is
// registered with it is the only guard available at this level.
vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (config?: unknown) => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => h[(req as { method?: string }).method ?? 'POST']?.(req, res),
      {
        use: () => chain,
        post: (fn: (req: unknown, res: unknown) => unknown) => ((h.POST = fn), chain),
        _config: config,
      }
    );
    return chain;
  },
}));

vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (fn: (req: unknown, res: unknown) => unknown) => fn,
}));

vi.mock('@bike4mind/server-utils/utils/errors', () => ({
  ForbiddenError: class ForbiddenError extends Error {},
}));

const mockAddCredits = vi.fn();
vi.mock('@bike4mind/services', () => ({
  creditService: {
    addCreditsWithLedgerRow: (...a: unknown[]) => mockAddCredits(...a),
    // The route distinguishes a replayed key from a real failure by type, so this has to be the
    // class the route reads, not a stand-in.
    DuplicateCreditTransactionError: class DuplicateCreditTransactionError extends Error {},
  },
}));

let inTransaction = false;
let insideTransactionAtAudit: boolean | undefined;
const mockOrgFindById = vi.fn();
const mockTxFindOne = vi.fn();
const mockUserFindById = vi.fn();
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  organizationRepository: (await import('@bike4mind/database')).organizationRepository,
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  userRepository: (await import('@bike4mind/database')).userRepository,
}));
vi.mock('@bike4mind/database', () => ({
  creditLotRepository: {},
  userRepository: { findById: (...a: unknown[]) => mockUserFindById(...a) },
  creditTransactionRepository: { findOne: (...a: unknown[]) => mockTxFindOne(...a) },
  organizationRepository: { findById: (...a: unknown[]) => mockOrgFindById(...a) },
  withTransaction: async (fn: (session: unknown) => Promise<unknown>) => {
    inTransaction = true;
    try {
      return await fn(undefined);
    } finally {
      inTransaction = false;
    }
  },
}));

vi.mock('@bike4mind/server-utils/websocket/utils', () => ({ sendToClient: vi.fn() }));
// parseAdminActionReason stays real so the reason 400s come from the route itself.
vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: vi.fn(async () => {
    insideTransactionAtAudit = inTransaction;
    return null;
  }),
  auditBalanceCapRefusal: vi.fn(async () => {
    insideTransactionAtAudit = inTransaction;
  }),
}));
vi.mock('sst', () => ({ Resource: { websocket: { managementEndpoint: 'ws-endpoint' } } }));

import { auditBalanceCapRefusal, recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { sendToClient } from '@bike4mind/server-utils/websocket/utils';
import { creditService } from '@bike4mind/services';
import { creditLotRepository, creditTransactionRepository, organizationRepository } from '@bike4mind/database';
const approvalMocks = vi.hoisted(() => ({
  policy: vi.fn(async (_credits: number): Promise<unknown> => null),
  request: vi.fn(),
  gateOptions: vi.fn(),
}));
const DISABLED_POLICY = { enabled: false, bulkUserThreshold: 25, creditThreshold: 10, expiryHours: 24 };
vi.mock('@server/admin/creditGrants/gate', () => ({
  // Like the real gate, a held self-grant gets the policy even with approvals disabled.
  creditGrantNeedsApproval: async (credits: number, _actorId: string, opts?: { heldSelfGrant?: boolean }) => {
    approvalMocks.gateOptions(opts);
    const policy = await approvalMocks.policy(credits);
    if (opts?.heldSelfGrant) return { policy: policy ?? DISABLED_POLICY };
    return policy ? { policy } : { policy: null, release: async () => undefined };
  },
}));
vi.mock('@server/admin/approvals/service', () => ({
  requestApproval: (...a: unknown[]) => approvalMocks.request(...a),
}));
const POLICY = { enabled: true, bulkUserThreshold: 25, creditThreshold: 10, expiryHours: 24 };
const PENDING = { approvalId: 'approval-1', status: 'pending' };

import handler from '../top-up';
import type { Request } from 'express';
import { topUpOrg } from '@server/admin/creditGrants/topUpOrg';

const BODY = { credits: 100, idempotencyKey: 'idem-key-12345', reason: 'Support goodwill top-up' };

function call(options: { isAdmin?: boolean; impersonated?: boolean; body?: object; id?: string }) {
  const { req, res } = createMocks({
    method: 'POST',
    query: { id: options.id ?? 'org-1' },
    body: options.body ?? BODY,
  });
  (req as unknown as { user: { isAdmin: boolean; id: string; username: string; impersonatedBy?: string } }).user = {
    isAdmin: options.isAdmin ?? true,
    ...(options.impersonated && { impersonatedBy: 'admin-2' }),
    id: 'admin-1',
    username: 'admin',
  };
  (req as unknown as { logger: unknown }).logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { res, run: () => (handler as unknown as (rq: unknown, rs: unknown) => Promise<unknown>)(req, res) };
}

describe('POST /api/admin/organizations/[id]/top-up', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockOrgFindById.mockResolvedValue({ id: 'org-1', userId: 'owner-1' });
    mockAddCredits.mockResolvedValue({ creditHolder: {}, creditTransactionId: 'tx-topup' });
    mockTxFindOne.mockResolvedValue(null);
  });

  it('requires the ADMIN scope so an under-scoped admin-owned key is 403d by apiKeyAuth', () => {
    // Pins the whole config object, not just requiredScopes - a sibling `auth: false`
    // would skip baseApi's entire api-key chain (baseApi.ts's `if (resolvedOptions.auth)`)
    // and disable this gate while leaving requiredScopes untouched.
    const config = (handler as unknown as { _config?: unknown })._config;
    expect(config).toEqual({ requiredScopes: [ApiKeyScope.ADMIN], adminPermissions: { POST: 'credits:adjust' } });
  });

  it('grants credits to the organization for an admin', async () => {
    const { res, run } = call({});
    await run();
    expect(mockAddCredits).toHaveBeenCalled();
    expect(res._getJSONData()).toMatchObject({ organizationId: 'org-1', creditsAdded: 100 });
  });

  it('still answers success when the post-commit cache push fails', async () => {
    vi.mocked(sendToClient).mockRejectedValueOnce(new Error('socket down'));
    const { res, run } = call({});
    await run();
    expect(sendToClient).toHaveBeenCalled();
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ organizationId: 'org-1', creditsAdded: 100 });
  });

  it('records org.credits.topped_up against the organization, inside the transaction', async () => {
    const { run } = call({});
    await run();
    expect(insideTransactionAtAudit).toBe(true);
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'org.credits.topped_up',
        target: expect.objectContaining({ kind: 'organization', id: 'org-1' }),
        reason: 'Support goodwill top-up',
        related: { creditTransactionId: 'tx-topup' },
      })
    );
  });

  it('omits related when the ledger write reports no row (idempotent retry)', async () => {
    mockAddCredits.mockResolvedValue({ creditHolder: {}, creditTransactionId: undefined });
    const { run } = call({});
    await run();
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ related: undefined })
    );
  });

  it('fails the request when the strict audit write fails, so the transaction rolls back', async () => {
    vi.mocked(recordAdminActionFromRequest).mockRejectedValueOnce(new Error('audit down'));
    const { res, run } = call({});
    await expect(run()).rejects.toThrow('audit down');
    expect(res._isEndCalled()).toBe(false);
  });

  it.each([
    ['missing', undefined],
    ['under five characters', ' abc '],
    ['over 500 characters', 'x'.repeat(501)],
  ])('answers 400 and adds no credits when the reason is %s', async (_label, reason) => {
    const { run } = call({ body: { ...BODY, reason } });
    await expect(run()).rejects.toMatchObject({ statusCode: 400 });
    expect(mockAddCredits).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/organizations/[id]/top-up credit kind', () => {
  const body = { credits: 100, idempotencyKey: 'idem-key-12345', reason: 'Support goodwill top-up' };
  const dedupeKey = 'admin_topup_org-1_idem-key-12345';
  const refundKey = 'admin_refund_org-1_idem-key-12345';

  beforeEach(() => {
    vi.clearAllMocks();
    mockOrgFindById.mockResolvedValue({ id: 'org-1', userId: 'owner-1', name: 'Org One' });
    mockAddCredits.mockResolvedValue({ creditHolder: {}, creditTransactionId: undefined });
    mockTxFindOne.mockResolvedValue(null);
  });

  it('defaults to a subscription grant, unchanged', async () => {
    const { res, run } = call({ body });
    await run();
    expect(mockAddCredits).toHaveBeenCalledTimes(1);
    expect(mockAddCredits.mock.calls[0][0]).toEqual({
      ownerId: 'org-1',
      ownerType: 'Organization',
      credits: 100,
      type: 'subscription',
      stripePaymentIntentId: dedupeKey,
      metadata: { adminUserId: 'admin-1', reason: 'Support goodwill top-up', source: 'admin_topup' },
    });
    expect(mockTxFindOne).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'org.credits.topped_up',
        summary: 'topped up 100 credits',
        details: { credits: 100, ownerId: 'owner-1', selfGrant: false },
      })
    );
    expect(res._getJSONData()).toEqual({ organizationId: 'org-1', creditsAdded: 100 });
  });

  it('treats an explicit top_up like the default', async () => {
    const { run } = call({ body: { ...body, kind: 'top_up' } });
    await run();
    expect(mockAddCredits.mock.calls[0][0]).toMatchObject({ type: 'subscription', stripePaymentIntentId: dedupeKey });
  });

  it('keeps the free-text reason as the audit note, not the refund switch', async () => {
    const { run } = call({ body: { ...body, reason: 'refund' } });
    await run();
    expect(mockAddCredits.mock.calls[0][0]).toMatchObject({
      type: 'subscription',
      metadata: { reason: 'refund', source: 'admin_topup' },
    });
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: 'refund' })
    );
  });

  it('writes a refund as generic_add with reason refund to the organization, keyed on the idempotency key', async () => {
    const { res, run } = call({ body: { ...body, kind: 'refund', reason: 'invoice dispute' } });
    await run();
    expect(mockAddCredits).toHaveBeenCalledTimes(1);
    const [params, adapters] = mockAddCredits.mock.calls[0];
    expect(params).toEqual({
      ownerId: 'org-1',
      ownerType: 'Organization',
      credits: 100,
      type: 'generic_add',
      reason: 'refund',
      description: 'Admin refund',
      transactionId: refundKey,
      metadata: { adminUserId: 'admin-1', reason: 'invoice dispute', source: 'admin_refund' },
    });
    expect(adapters.creditHolderMethods).toBe(organizationRepository);
    expect(adapters.db).toEqual({ creditTransactions: creditTransactionRepository, creditLots: creditLotRepository });
    // A refund must not re-read the aborted session after the swallowed duplicate.
    expect(adapters.duplicateTransactionId).toBe('throw');
    // A refund is free-form admin input, so it is capped and refused like a top-up.
    expect(adapters.balanceCap).toBe('enforce');
    expect(adapters.onBalanceCapExceeded).toBe('refuse');
    expect(res._getJSONData()).toEqual({ organizationId: 'org-1', creditsAdded: 100 });
  });

  it('caps a top-up and refuses rather than clamps one that would cross the cap', async () => {
    const { run } = call({ body });
    await run();
    expect(mockAddCredits.mock.calls[0][1]).toMatchObject({ balanceCap: 'enforce', onBalanceCapExceeded: 'refuse' });
  });

  it('answers a top-up past the cap with the room left and audits the refusal outside the transaction', async () => {
    const refusal = new CreditBalanceCapExceededError({
      ownerType: CreditHolderType.Organization,
      ownerId: 'org-1',
      balance: 16_600_000,
      cap: ORG_CREDIT_BALANCE_CAP,
      requestedCredits: 100_000,
    });
    mockAddCredits.mockRejectedValueOnce(refusal);
    insideTransactionAtAudit = undefined;

    const { run } = call({ body: { ...body, credits: 100_000 } });

    await expect(run()).rejects.toThrow(
      "This organization's balance is 16,600,000. The maximum is 16,670,000, so you can grant up to 70,000."
    );
    expect(auditBalanceCapRefusal).toHaveBeenCalledWith(expect.anything(), refusal, 'org.credits.topped_up');
    expect(insideTransactionAtAudit).toBe(false);
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('refuses a refund past the cap and audits it as a refund outside the transaction', async () => {
    const refusal = new CreditBalanceCapExceededError({
      ownerType: CreditHolderType.Organization,
      ownerId: 'org-1',
      balance: 16_600_000,
      cap: ORG_CREDIT_BALANCE_CAP,
      requestedCredits: 100_000,
    });
    mockAddCredits.mockRejectedValueOnce(refusal);
    insideTransactionAtAudit = undefined;

    const { run } = call({ body: { ...body, kind: 'refund', credits: 100_000, reason: 'invoice dispute' } });

    await expect(run()).rejects.toThrow(
      "This organization's balance is 16,600,000. The maximum is 16,670,000, so you can grant up to 70,000."
    );
    expect(auditBalanceCapRefusal).toHaveBeenCalledWith(expect.anything(), refusal, 'org.credits.refunded');
    expect(insideTransactionAtAudit).toBe(false);
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('audits a refund as its own action inside the same transaction as the credit write', async () => {
    insideTransactionAtAudit = undefined;
    const { run } = call({ body: { ...body, kind: 'refund', reason: 'invoice dispute' } });
    await run();
    expect(insideTransactionAtAudit).toBe(true);
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'org.credits.refunded',
        target: expect.objectContaining({ kind: 'organization', id: 'org-1' }),
        summary: 'refunded 100 credits',
        reason: 'invoice dispute',
        details: { credits: 100, ownerId: 'owner-1', kind: 'refund' },
      })
    );
  });

  it('answers 400 for a refund with no reason, before any lookup or credit write', async () => {
    const { reason: _omitted, ...noReason } = body;
    const { run } = call({ body: { ...noReason, kind: 'refund' } });
    await expect(run()).rejects.toMatchObject({ statusCode: 400 });
    expect(mockTxFindOne).not.toHaveBeenCalled();
    expect(mockAddCredits).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('keys a refund apart from a top-up submitted with the same idempotency key', async () => {
    // They dedupe on different fields, so a shared key would be caught by neither index.
    await call({ body }).run();
    await call({ body: { ...body, kind: 'refund' } }).run();
    expect(mockAddCredits.mock.calls[0][0].stripePaymentIntentId).toBe(dedupeKey);
    expect(mockAddCredits.mock.calls[1][0].transactionId).toBe(refundKey);
  });

  it('answers a replayed refund as idempotent without crediting or auditing twice', async () => {
    mockTxFindOne.mockResolvedValue({ id: 'tx-1' });
    const { res, run } = call({ body: { ...body, kind: 'refund' } });
    await run();
    expect(mockTxFindOne).toHaveBeenCalledWith({ transactionId: refundKey });
    expect(mockAddCredits).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
    expect(res._getJSONData()).toEqual({ organizationId: 'org-1', creditsAdded: 100, idempotent: true });
  });

  it('answers a refund that lost a concurrent race idempotently instead of failing the request', async () => {
    mockAddCredits.mockRejectedValue(new creditService.DuplicateCreditTransactionError());
    const { res, run } = call({ body: { ...body, kind: 'refund' } });
    await run();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ organizationId: 'org-1', creditsAdded: 100, idempotent: true });
  });

  it('rethrows a refund failure that is not a duplicate', async () => {
    const boom = new Error('boom');
    mockAddCredits.mockRejectedValue(boom);
    const { res, run } = call({ body: { ...body, kind: 'refund' } });
    await expect(run()).rejects.toBe(boom);
    expect(res._isEndCalled()).toBe(false);
  });

  it('does not look for a winning row when a non-refund top-up fails with a non-11000 error', async () => {
    mockAddCredits.mockRejectedValue(new Error('boom'));
    const { run } = call({ body });
    await expect(run()).rejects.toThrow('boom');
    expect(mockTxFindOne).not.toHaveBeenCalled();
  });

  it('rejects an unknown kind before touching credits', async () => {
    const { run } = call({ body: { ...body, kind: 'gift' } });
    await expect(run()).rejects.toThrow();
    expect(mockAddCredits).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/organizations/[id]/top-up - approval gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockOrgFindById.mockResolvedValue({ id: 'org-1', userId: 'owner-1', name: 'Acme' });
    mockAddCredits.mockResolvedValue({ creditHolder: {}, creditTransactionId: 'tx-topup' });
    mockTxFindOne.mockResolvedValue(null);
    approvalMocks.request.mockResolvedValue(PENDING);
  });

  it('answers 202 over the threshold with the idempotency key stored, and writes no ledger row', async () => {
    approvalMocks.policy.mockResolvedValueOnce(POLICY);
    const { res, run } = call({});
    await run();
    expect(approvalMocks.policy).toHaveBeenCalledWith(BODY.credits);
    expect(res._getStatusCode()).toBe(202);
    expect(approvalMocks.request).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'org.credits.top_up',
        requiredPermission: 'credits:adjust',
        requiresFullAdmin: false,
        params: {
          organizationId: 'org-1',
          credits: BODY.credits,
          kind: 'top_up',
          idempotencyKey: BODY.idempotencyKey,
          reason: BODY.reason,
        },
      }),
      POLICY
    );
    expect(mockAddCredits).not.toHaveBeenCalled();
  });

  it('holds a top-up to an organization the admin belongs to for credits:approve_self_grant', async () => {
    approvalMocks.policy.mockResolvedValueOnce(POLICY);
    mockOrgFindById.mockResolvedValue({ id: 'org-1', userId: 'admin-1', name: 'Acme' });
    const { res, run } = call({ impersonated: true });
    await run();
    expect(res._getStatusCode()).toBe(202);
    expect(approvalMocks.request).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'org.credits.top_up',
        requiredPermission: 'credits:approve_self_grant',
        requiresFullAdmin: false,
      }),
      POLICY
    );
  });

  it.each([
    ['only the owner', { userId: 'admin-1' }],
    ['only a billing manager', { userId: 'owner-1', billingManagerUserIds: ['admin-1'] }],
    ['only a member', { userId: 'owner-1', users: [{ userId: 'admin-1' }] }],
    ['only an admin', { userId: 'owner-1', adminUserIds: ['admin-1'] }],
  ])('holds a top-up with approvals disabled when the admin is %s', async (_label, org) => {
    mockOrgFindById.mockResolvedValue({ id: 'org-1', name: 'Acme', ...org });
    const { res, run } = call({ impersonated: true });
    await run();
    expect(approvalMocks.gateOptions).toHaveBeenCalledWith({ heldSelfGrant: true });
    expect(res._getStatusCode()).toBe(202);
    expect(approvalMocks.request).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ requiredPermission: 'credits:approve_self_grant', requiresFullAdmin: false }),
      DISABLED_POLICY
    );
    expect(mockAddCredits).not.toHaveBeenCalled();
  });

  it('runs a Super Admin top-up to their own organization at once, since they hold credits:self_grant', async () => {
    mockOrgFindById.mockResolvedValue({ id: 'org-1', name: 'Acme', userId: 'admin-1' });
    const { res, run } = call({});
    await run();
    expect(approvalMocks.gateOptions).toHaveBeenCalledWith({ heldSelfGrant: false });
    expect(res._getStatusCode()).toBe(200);
    expect(approvalMocks.request).not.toHaveBeenCalled();
    expect(mockAddCredits).toHaveBeenCalled();
  });

  it('holds an impersonated self-grant even when the account holds credits:self_grant', async () => {
    mockOrgFindById.mockResolvedValue({ id: 'org-1', name: 'Acme', userId: 'admin-1' });
    const { req, res } = createMocks({ method: 'POST', query: { id: 'org-1' }, body: BODY });
    (req as unknown as { user: unknown }).user = {
      isAdmin: true,
      id: 'admin-1',
      adminPermissions: ['credits:self_grant'],
      impersonatedBy: 'admin-2',
    };
    (req as unknown as { logger: unknown }).logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    await (handler as unknown as (rq: unknown, rs: unknown) => Promise<unknown>)(req, res);
    expect(res._getStatusCode()).toBe(202);
    expect(approvalMocks.request).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ requiredPermission: 'credits:approve_self_grant', requiresFullAdmin: false }),
      DISABLED_POLICY
    );
  });

  it('runs an unrelated admin top-up straight through with approvals disabled', async () => {
    const { res, run } = call({});
    await run();
    expect(approvalMocks.gateOptions).toHaveBeenCalledWith({ heldSelfGrant: false });
    expect(res._getStatusCode()).toBe(200);
    expect(approvalMocks.request).not.toHaveBeenCalled();
  });

  it('404s an unknown organization before storing a request', async () => {
    approvalMocks.policy.mockResolvedValueOnce(POLICY);
    mockOrgFindById.mockResolvedValueOnce(null);
    await expect(call({}).run()).rejects.toThrow('Organization not found');
    expect(approvalMocks.request).not.toHaveBeenCalled();
  });

  it('replays an approved top-up as idempotent: the stored key dedupes the second run', async () => {
    const params = {
      organizationId: 'org-1',
      credits: 100,
      kind: 'top_up' as const,
      idempotencyKey: 'idem-key-12345',
      reason: 'r',
    };
    const approverReq = { user: { id: 'admin-2', isAdmin: true }, logger: { info: vi.fn() } } as unknown as Request;
    expect(await topUpOrg(approverReq, params)).toEqual({ organizationId: 'org-1', creditsAdded: 100 });
    mockAddCredits.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 11000 }));
    expect(await topUpOrg(approverReq, params)).toMatchObject({ idempotent: true });
  });

  describe('approved self-grant', () => {
    const params = {
      organizationId: 'org-1',
      credits: 100,
      kind: 'top_up' as const,
      idempotencyKey: 'idem-key-12345',
      reason: 'r',
    };
    const approval = {
      id: 'approval-1',
      requiredPermission: 'credits:approve_self_grant',
      requestedBy: { id: 'admin-1', name: 'Ada', selfIds: ['admin-1'] },
    } as unknown as AdminApproval;
    const approverReq = (user: Record<string, unknown>) => ({ user, logger: { info: vi.fn() } }) as unknown as Request;
    const delegateApprover = { id: 'admin-2', isAdmin: false, adminPermissions: ['credits:approve_self_grant'] };

    it('lets a delegate approver outside the organization execute it without the delegate target check', async () => {
      mockOrgFindById.mockResolvedValue({ id: 'org-1', userId: 'admin-1', name: 'Acme' });
      mockUserFindById.mockResolvedValue({ id: 'admin-1', isAdmin: true });

      await expect(topUpOrg(approverReq(delegateApprover), params)).rejects.toThrow('Only full administrators');
      expect(await topUpOrg(approverReq(delegateApprover), params, approval)).toEqual({
        organizationId: 'org-1',
        creditsAdded: 100,
      });
    });

    it.each([
      ['a delegate', delegateApprover],
      ['a full admin', { id: 'admin-2', isAdmin: true }],
    ])('refuses %s approver who belongs to the organization and writes no ledger row', async (_label, approver) => {
      mockOrgFindById.mockResolvedValue({
        id: 'org-1',
        userId: 'owner-1',
        users: [{ userId: 'admin-1' }, { userId: 'admin-2' }],
        name: 'Acme',
      });

      await expect(topUpOrg(approverReq(approver), params, approval)).rejects.toThrow(
        'You cannot approve credits for an organization you belong to'
      );
      expect(mockAddCredits).not.toHaveBeenCalled();
      expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
    });
  });
});

describe('topUpOrg executor - selfGrant audit flag', () => {
  const params = {
    organizationId: 'org-1',
    credits: 100,
    kind: 'top_up' as const,
    idempotencyKey: 'idem-key-12345',
    reason: 'r',
  };
  const approverReq = (id = 'admin-2') =>
    ({ user: { id, isAdmin: true }, logger: { info: vi.fn() } }) as unknown as Request;
  const approvalBy = (...selfIds: string[]) =>
    ({
      id: 'approval-1',
      requiredPermission: 'credits:approve_self_grant',
      requestedBy: { id: selfIds[0], name: 'R', selfIds },
    }) as unknown as AdminApproval;
  const auditDetails = () => vi.mocked(recordAdminActionFromRequest).mock.calls[0][1].details;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAddCredits.mockResolvedValue({ creditHolder: {}, creditTransactionId: 'tx-topup' });
    mockTxFindOne.mockResolvedValue(null);
  });

  it.each([
    ['owner', { userId: 'requester-1' }],
    ['billing manager', { userId: 'owner-1', billingManagerUserIds: ['requester-1'] }],
    ['member', { userId: 'owner-1', users: [{ userId: 'requester-1' }] }],
  ])('flags a top-up approved by another admin when the requester is the org %s', async (_label, org) => {
    mockOrgFindById.mockResolvedValue({ id: 'org-1', name: 'Acme', ...org });
    await topUpOrg(approverReq(), params, approvalBy('requester-1'));
    expect(auditDetails()).toMatchObject({ selfGrant: true });
  });

  it('does not flag a top-up for an unrelated admin', async () => {
    mockOrgFindById.mockResolvedValue({ id: 'org-1', name: 'Acme', userId: 'owner-1' });
    await topUpOrg(approverReq('admin-1'), params);
    expect(auditDetails()).toMatchObject({ selfGrant: false });
  });

  it('leaves selfGrant off a refund', async () => {
    mockOrgFindById.mockResolvedValue({ id: 'org-1', name: 'Acme', userId: 'admin-2' });
    await topUpOrg(approverReq(), { ...params, kind: 'refund' });
    expect(auditDetails()).not.toHaveProperty('selfGrant');
    expect(auditDetails()).toMatchObject({ kind: 'refund' });
  });
});
