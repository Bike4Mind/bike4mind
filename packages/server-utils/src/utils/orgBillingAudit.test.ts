import { beforeEach, describe, expect, it, vi } from 'vitest';

const { recordAdminActionFromRequest, findMembershipOrgIds, findById } = vi.hoisted(() => ({
  recordAdminActionFromRequest: vi.fn(),
  findMembershipOrgIds: vi.fn(async (): Promise<string[]> => []),
  findById: vi.fn(),
}));
vi.mock('./adminAudit', () => ({ recordAdminActionFromRequest }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findMembershipOrgIds, findById },
}));

import {
  auditRequestFor,
  isAuditRequest,
  recordAdminNonMemberBilling,
  type BillingAuditTransport,
} from './orgBillingAudit';
import type { AuditRequest } from './adminAudit';

const adminRequest = { user: { id: 'admin1', isAdmin: true } } as unknown as AuditRequest;

describe('recordAdminNonMemberBilling', () => {
  beforeEach(() => {
    recordAdminActionFromRequest.mockReset();
    findMembershipOrgIds.mockReset().mockResolvedValue([]);
    findById.mockReset().mockResolvedValue({ id: 'org1', name: 'Acme' });
  });

  it('writes nothing for a caller who is not a platform admin', async () => {
    await recordAdminNonMemberBilling({ user: { id: 'u1', isAdmin: false } } as unknown as AuditRequest, 'org1');
    expect(findMembershipOrgIds).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('writes nothing when the admin belongs to the organization', async () => {
    findMembershipOrgIds.mockResolvedValue(['org1']);
    await recordAdminNonMemberBilling(adminRequest, 'org1');
    expect(findMembershipOrgIds).toHaveBeenCalledWith('admin1');
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('records one entry targeting the organization when the admin is not a member', async () => {
    findMembershipOrgIds.mockResolvedValue(['own']);
    await recordAdminNonMemberBilling(adminRequest, 'org1');
    expect(recordAdminActionFromRequest).toHaveBeenCalledTimes(1);
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(adminRequest, {
      action: 'org.billing.admin_non_member',
      target: { kind: 'organization', id: 'org1', displayName: 'Acme' },
      organizationId: 'org1',
      summary: 'named organization Acme as payer as a non-member admin',
    });
  });

  it('falls back to the id when the organization has no name', async () => {
    findById.mockResolvedValue({ id: 'org1' });
    await recordAdminNonMemberBilling(adminRequest, 'org1');
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      adminRequest,
      expect.objectContaining({ target: { kind: 'organization', id: 'org1', displayName: 'org1' } })
    );
  });

  it('propagates a failed audit write so the request fails before the spend', async () => {
    recordAdminActionFromRequest.mockRejectedValue(new Error('audit down'));
    await expect(recordAdminNonMemberBilling(adminRequest, 'org1')).rejects.toThrow('audit down');
  });
});

describe('auditRequestFor', () => {
  it('layers the resolved user and key over the transport without losing its headers', () => {
    const transport = {
      headers: { 'user-agent': 'ua' },
      url: '/api/v1/completions',
    } as unknown as BillingAuditTransport;
    const req = auditRequestFor(transport, { id: 'u1', username: 'u', name: 'U', isAdmin: true }, { keyId: 'k1' });
    expect(req.user?.id).toBe('u1');
    expect(req.apiKeyInfo).toEqual({ keyId: 'k1' });
    expect(req.headers['user-agent']).toBe('ua');
    expect(req.url).toBe('/api/v1/completions');
  });
});

describe('isAuditRequest', () => {
  it('accepts a request with headers and url and rejects a bare caller', () => {
    expect(isAuditRequest({ headers: {}, url: '/x' })).toBe(true);
    expect(isAuditRequest({ user: { id: 'u1' } })).toBe(false);
  });
});
