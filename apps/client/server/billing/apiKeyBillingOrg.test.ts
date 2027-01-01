import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CreditHolderType, type IUserDocument } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';

const { mockFindById, mockResolveBillingOrgId, mockRecordNonMember } = vi.hoisted(() => ({
  mockFindById: vi.fn(),
  mockResolveBillingOrgId: vi.fn(),
  mockRecordNonMember: vi.fn(),
}));

vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findById: mockFindById },
}));
vi.mock('@bike4mind/server-utils/utils/orgAccess', () => ({ resolveBillingOrgId: mockResolveBillingOrgId }));
vi.mock('@bike4mind/server-utils/utils/orgBillingAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/orgBillingAudit')>()),
  recordAdminNonMemberBilling: mockRecordNonMember,
}));

import { resolveApiKeyBillingOrg, resolveRequestBillingOrgId } from './apiKeyBillingOrg';
import { resolveMediaBillingOrgId } from './resolveMediaBillingOrgId';

const KEY_ORG = '64b000000000000000000001';
const OTHER_ORG = '64b000000000000000000002';

const HOME_ORG = '64b000000000000000000003';
const user = { id: 'u1', isAdmin: false, organizationId: HOME_ORG } as unknown as IUserDocument;
const logger = { warn: vi.fn() } as unknown as Logger;
const orgWithMembers = (...userIds: string[]) => ({
  id: KEY_ORG,
  userId: 'owner',
  users: userIds.map(userId => ({ userId })),
});

const orgKeyRequest = {
  user,
  logger,
  apiKeyInfo: { billingOwnerType: CreditHolderType.Organization, organizationId: KEY_ORG },
};

describe('resolveRequestBillingOrgId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindById.mockResolvedValue(orgWithMembers('u1'));
    mockResolveBillingOrgId.mockResolvedValue('resolved-by-session-rules');
  });

  describe('an org-billed API key', () => {
    it.each([
      ['no organization', undefined],
      ["the key's own organization", KEY_ORG],
    ])("bills the key's organization when the body names %s", async (_label, requested) => {
      await expect(resolveRequestBillingOrgId(orgKeyRequest, requested)).resolves.toBe(KEY_ORG);
      expect(mockResolveBillingOrgId).not.toHaveBeenCalled();
      expect(mockFindById).toHaveBeenCalledWith(KEY_ORG);
    });

    it.each([
      ['another organization', OTHER_ORG],
      ['personal credits (null)', null],
    ])('refuses a body naming %s with a 403 billing_organization_mismatch', async (_label, requested) => {
      await expect(resolveRequestBillingOrgId(orgKeyRequest, requested)).rejects.toMatchObject({
        statusCode: 403,
        additionalInfo: { errorCode: 'billing_organization_mismatch' },
      });
      expect(mockFindById).not.toHaveBeenCalled();
    });

    it('refuses with a 400 when the organization no longer exists', async () => {
      mockFindById.mockResolvedValue(null);

      await expect(resolveRequestBillingOrgId(orgKeyRequest, undefined)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/no longer exists/),
      });
      expect(mockFindById).toHaveBeenCalledWith(KEY_ORG);
    });

    it("refuses with a 400 when the key's holder has left the organization", async () => {
      mockFindById.mockResolvedValue(orgWithMembers());

      await expect(resolveRequestBillingOrgId(orgKeyRequest, undefined)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/no longer a member/),
      });
      expect(mockFindById).toHaveBeenCalledWith(KEY_ORG);
    });

    it("admits a platform admin off the roster, who mints org keys on a customer org's behalf", async () => {
      mockFindById.mockResolvedValue(orgWithMembers());
      const adminRequest = { ...orgKeyRequest, user: { id: 'admin', isAdmin: true } as IUserDocument };

      await expect(resolveRequestBillingOrgId(adminRequest, undefined)).resolves.toBe(KEY_ORG);
    });
  });

  it.each([
    ['a user-billed API key', { billingOwnerType: CreditHolderType.User }],
    ['an org-billed key with no organization id', { billingOwnerType: CreditHolderType.Organization }],
    ['a session caller', undefined],
  ])('leaves %s on the session billing rules', async (_label, apiKeyInfo) => {
    const req = { user, logger, apiKeyInfo };

    await expect(resolveRequestBillingOrgId(req, OTHER_ORG)).resolves.toBe('resolved-by-session-rules');
    expect(mockResolveBillingOrgId).toHaveBeenCalledWith(req, OTHER_ORG);
    expect(mockFindById).not.toHaveBeenCalled();
  });

  describe('a platform admin naming an organization', () => {
    const adminUser = { id: 'admin', isAdmin: true } as unknown as IUserDocument;
    const fullRequest = { user: adminUser, logger, headers: {}, url: '/api/v1/image-generations' };

    beforeEach(() => {
      mockResolveBillingOrgId.mockResolvedValue(OTHER_ORG);
    });

    it('records the billing before returning the payer', async () => {
      await expect(resolveRequestBillingOrgId(fullRequest, OTHER_ORG)).resolves.toBe(OTHER_ORG);
      expect(mockRecordNonMember).toHaveBeenCalledWith(fullRequest, OTHER_ORG);
    });

    it('fails the request when the audit write fails', async () => {
      mockRecordNonMember.mockRejectedValue(new Error('audit down'));
      await expect(resolveRequestBillingOrgId(fullRequest, OTHER_ORG)).rejects.toThrow('audit down');
    });

    it('refuses a caller that cannot supply the request to audit against', async () => {
      await expect(resolveRequestBillingOrgId({ user: adminUser, logger }, OTHER_ORG)).rejects.toThrow(
        'needs the full request to audit'
      );
      expect(mockRecordNonMember).not.toHaveBeenCalled();
    });

    it.each([
      ['no organization', undefined],
      ['personal credits (null)', null],
    ])('does not audit a request naming %s', async (_label, requested) => {
      mockResolveBillingOrgId.mockResolvedValue(HOME_ORG);
      await resolveRequestBillingOrgId(fullRequest, requested);
      expect(mockRecordNonMember).not.toHaveBeenCalled();
    });

    it('does not audit a lookup that opts out, or a caller who is not an admin', async () => {
      await resolveRequestBillingOrgId(fullRequest, OTHER_ORG, { audit: false });
      await resolveRequestBillingOrgId({ ...fullRequest, user }, OTHER_ORG);
      expect(mockRecordNonMember).not.toHaveBeenCalled();
    });
  });

  describe('the account selected in the web client', () => {
    const selecting = (account: string, over: Record<string, unknown> = {}) => ({
      user,
      logger,
      headers: { 'x-billing-account': account },
      ...over,
    });

    it.each([
      ['Personal', 'personal', null],
      ['an organization', OTHER_ORG, OTHER_ORG],
    ])('pays when the body names no payer: %s', async (_label, account, payer) => {
      mockResolveBillingOrgId.mockImplementation(async (_req, requested) => requested ?? HOME_ORG);
      await expect(resolveRequestBillingOrgId(selecting(account), undefined)).resolves.toBe(payer);
    });

    it.each([
      ['an organization', KEY_ORG],
      ['personal credits (null)', null],
    ])('loses to a body naming %s', async (_label, requested) => {
      mockResolveBillingOrgId.mockImplementation(async (_req, id) => id);
      await expect(resolveRequestBillingOrgId(selecting(OTHER_ORG), requested)).resolves.toBe(requested);
      expect(mockResolveBillingOrgId).toHaveBeenCalledExactlyOnceWith(expect.anything(), requested);
    });

    it('is not read for a user-billed API key', async () => {
      const req = selecting('personal', { apiKeyInfo: { billingOwnerType: CreditHolderType.User } });
      await expect(resolveRequestBillingOrgId(req, undefined)).resolves.toBe('resolved-by-session-rules');
      expect(mockResolveBillingOrgId).toHaveBeenCalledExactlyOnceWith(req, undefined);
    });
  });

  it('is the function the media routes import under their own name', () => {
    expect(resolveMediaBillingOrgId).toBe(resolveRequestBillingOrgId);
  });
});

describe('resolveApiKeyBillingOrg', () => {
  const orgKey = { billingOwnerType: CreditHolderType.Organization, organizationId: KEY_ORG };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindById.mockResolvedValue(orgWithMembers('u1'));
  });

  it.each([
    ['no key', undefined],
    ['a user-billed key', { billingOwnerType: CreditHolderType.User }],
  ])('reports not_org_billed for %s without reading the org', async (_label, apiKeyInfo) => {
    await expect(resolveApiKeyBillingOrg({ apiKeyInfo, user, requestedOrgId: OTHER_ORG })).resolves.toEqual({
      kind: 'not_org_billed',
    });
    expect(mockFindById).not.toHaveBeenCalled();
  });

  it.each([
    ['omitted', undefined],
    ["the key's own id", KEY_ORG],
  ])('bills the key org when the request names %s', async (_label, requestedOrgId) => {
    await expect(resolveApiKeyBillingOrg({ apiKeyInfo: orgKey, user, requestedOrgId })).resolves.toEqual({
      kind: 'org',
      organizationId: KEY_ORG,
    });
  });

  it.each([
    ['another org', OTHER_ORG],
    ['null', null],
  ])('reports mismatch when the request names %s', async (_label, requestedOrgId) => {
    await expect(resolveApiKeyBillingOrg({ apiKeyInfo: orgKey, user, requestedOrgId })).resolves.toMatchObject({
      kind: 'mismatch',
    });
    expect(mockFindById).not.toHaveBeenCalled();
  });

  it('reports stale when the key org no longer exists', async () => {
    mockFindById.mockResolvedValue(null);

    await expect(
      resolveApiKeyBillingOrg({ apiKeyInfo: orgKey, user, requestedOrgId: undefined })
    ).resolves.toMatchObject({ kind: 'stale', message: expect.stringMatching(/no longer exists/) });
  });

  it('reports stale when a non-admin holder has left the org', async () => {
    mockFindById.mockResolvedValue(orgWithMembers());

    await expect(
      resolveApiKeyBillingOrg({ apiKeyInfo: orgKey, user, requestedOrgId: undefined })
    ).resolves.toMatchObject({ kind: 'stale', message: expect.stringMatching(/no longer a member/) });
  });

  it('does not report an off-roster admin holder as stale', async () => {
    mockFindById.mockResolvedValue(orgWithMembers());

    await expect(
      resolveApiKeyBillingOrg({ apiKeyInfo: orgKey, user: { id: 'admin', isAdmin: true }, requestedOrgId: undefined })
    ).resolves.toEqual({ kind: 'org', organizationId: KEY_ORG });
  });
});
