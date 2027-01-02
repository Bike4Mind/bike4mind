import type { IUserDocument } from '@bike4mind/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ findAccessibleById: vi.fn(), findMembershipOrgIds: vi.fn() }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: {
    findMembershipOrgIds: h.findMembershipOrgIds,
    shareable: { findAccessibleById: h.findAccessibleById },
  },
}));

import { requestWorkingOrganization, requestWorkingOrganizationId } from './requestWorkingOrganization';

const A = 'a'.repeat(24);
const B = 'b'.repeat(24);
const request = (account?: string, savedPayer: string | null = A) => ({
  user: { id: 'u1', organizationId: savedPayer } as unknown as IUserDocument,
  headers: account === undefined ? {} : { 'x-billing-account': account },
});

beforeEach(() => {
  vi.resetAllMocks();
  h.findMembershipOrgIds.mockResolvedValue([A, B]);
  h.findAccessibleById.mockImplementation(async (_user, id) => ({ id }));
});

describe('requestWorkingOrganization', () => {
  it('uses the selected organization, else the saved payer', async () => {
    await expect(requestWorkingOrganizationId(request(B))).resolves.toBe(B);
    await expect(requestWorkingOrganizationId(request())).resolves.toBe(A);
  });

  it('is unclear with Personal selected and several organizations, and uses the only one otherwise', async () => {
    await expect(requestWorkingOrganization(request('personal'))).resolves.toEqual({ status: 'ask' });
    h.findMembershipOrgIds.mockResolvedValue([B]);
    await expect(requestWorkingOrganizationId(request('personal'))).resolves.toBe(B);
  });

  it('refuses an owning organization the caller left instead of using the selected one', async () => {
    h.findMembershipOrgIds.mockResolvedValue([B]);
    await expect(requestWorkingOrganization(request(B), { owningOrgId: A })).resolves.toEqual({
      status: 'not_member',
      organizationId: A,
    });
  });

  it('does not work in a selected organization reachable only through a group share', async () => {
    h.findMembershipOrgIds.mockResolvedValue([]);
    await expect(requestWorkingOrganization(request(B))).resolves.toEqual({ status: 'none' });
  });
});
