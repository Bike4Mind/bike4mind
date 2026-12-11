import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiKeyScope, ForbiddenError } from '@bike4mind/common';

const mocks = vi.hoisted(() => ({
  findUser: vi.fn(),
  findOrg: vi.fn(),
  findAccessibleById: vi.fn(),
  recordNonMember: vi.fn(),
}));

vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: { findById: mocks.findUser } }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: {
    findById: mocks.findOrg,
    shareable: { findAccessibleById: mocks.findAccessibleById },
  },
}));

vi.mock('@bike4mind/server-utils/utils/orgBillingAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/orgBillingAudit')>()),
  recordAdminNonMemberBilling: mocks.recordNonMember,
}));

import { resolveCompletionBillingOrgId } from './resolveCompletionBillingOrgId';

const ORG_ID = '64b7f0c2a1b2c3d4e5f60718';
const audit = { headers: { 'user-agent': 'ua' }, url: '/api/v1/completions' } as never;

describe('resolveCompletionBillingOrgId - a platform admin naming an organization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUser.mockImplementation(async () => ({ id: 'admin-1', isAdmin: true }));
    mocks.findOrg.mockResolvedValue({ id: ORG_ID });
    mocks.findAccessibleById.mockResolvedValue(null);
  });

  it('requires membership when the key does not hold admin:*', async () => {
    await expect(
      resolveCompletionBillingOrgId({
        apiKeyInfo: { scopes: [ApiKeyScope.AI_CHAT] },
        requestedOrgId: ORG_ID,
        userId: 'admin-1',
        audit,
      })
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(mocks.findAccessibleById).toHaveBeenCalled();
  });

  it('lets a member bill the organization through a key without admin:*', async () => {
    mocks.findAccessibleById.mockResolvedValue({ id: ORG_ID });

    await expect(
      resolveCompletionBillingOrgId({
        apiKeyInfo: { scopes: [ApiKeyScope.AI_CHAT] },
        requestedOrgId: ORG_ID,
        userId: 'admin-1',
        audit,
      })
    ).resolves.toBe(ORG_ID);
  });

  it('keeps the admin role for a key holding admin:*', async () => {
    await expect(
      resolveCompletionBillingOrgId({
        apiKeyInfo: { scopes: [ApiKeyScope.ADMIN] },
        requestedOrgId: ORG_ID,
        userId: 'admin-1',
        audit,
      })
    ).resolves.toBe(ORG_ID);
    expect(mocks.findAccessibleById).not.toHaveBeenCalled();
  });

  it('keeps the admin role for a signed-in caller', async () => {
    await expect(
      resolveCompletionBillingOrgId({ apiKeyInfo: undefined, requestedOrgId: ORG_ID, userId: 'admin-1', audit })
    ).resolves.toBe(ORG_ID);
  });
  it('audits an admin naming an organization, with the key id when a key with admin:* made the call', async () => {
    await resolveCompletionBillingOrgId({
      apiKeyInfo: { keyId: 'key-1', scopes: [ApiKeyScope.ADMIN] },
      requestedOrgId: ORG_ID,
      userId: 'admin-1',
      audit,
    });
    expect(mocks.recordNonMember).toHaveBeenCalledTimes(1);
    const [req, orgId] = mocks.recordNonMember.mock.calls[0];
    expect(orgId).toBe(ORG_ID);
    expect(req.user.id).toBe('admin-1');
    expect(req.apiKeyInfo).toEqual({ keyId: 'key-1' });
  });

  it('audits a signed-in admin with no key', async () => {
    await resolveCompletionBillingOrgId({ apiKeyInfo: undefined, requestedOrgId: ORG_ID, userId: 'admin-1', audit });
    expect(mocks.recordNonMember).toHaveBeenCalledTimes(1);
    expect(mocks.recordNonMember.mock.calls[0][0].apiKeyInfo).toBeUndefined();
  });

  it('does not audit a member the admin role was withheld from, or a request naming no organization', async () => {
    mocks.findAccessibleById.mockResolvedValue({ id: ORG_ID });
    await resolveCompletionBillingOrgId({
      apiKeyInfo: { scopes: [ApiKeyScope.AI_CHAT] },
      requestedOrgId: ORG_ID,
      userId: 'admin-1',
      audit,
    });
    await resolveCompletionBillingOrgId({ apiKeyInfo: undefined, requestedOrgId: undefined, userId: 'admin-1', audit });
    expect(mocks.recordNonMember).not.toHaveBeenCalled();
  });

  it('does not audit a read that passes no audit request', async () => {
    await expect(
      resolveCompletionBillingOrgId({ apiKeyInfo: undefined, requestedOrgId: ORG_ID, userId: 'admin-1', audit: null })
    ).resolves.toBe(ORG_ID);
    expect(mocks.recordNonMember).not.toHaveBeenCalled();
  });

  it('fails the request when the audit write fails, before any payer is returned', async () => {
    mocks.recordNonMember.mockRejectedValue(new Error('audit down'));
    await expect(
      resolveCompletionBillingOrgId({ apiKeyInfo: undefined, requestedOrgId: ORG_ID, userId: 'admin-1', audit })
    ).rejects.toThrow('audit down');
  });
});
