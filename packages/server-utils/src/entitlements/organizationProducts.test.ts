import { beforeEach, describe, expect, it, vi } from 'vitest';

const { findPlanHolderEntitlementGrants, getEntitlementGrants, warn } = vi.hoisted(() => ({
  findPlanHolderEntitlementGrants: vi.fn(),
  getEntitlementGrants: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findPlanHolderEntitlementGrants, getEntitlementGrants },
}));
vi.mock('@bike4mind/observability', () => ({ Logger: { globalInstance: { warn } } }));

import { PAID_PLAN_ENTITLEMENT_KEY } from '@bike4mind/common';
import { getOrganizationProductKeys, getOrganizationProductsForUser } from './organizationProducts';

beforeEach(() => vi.clearAllMocks());

describe('organization products', () => {
  it('names each organization and drops a stored reserved key', async () => {
    findPlanHolderEntitlementGrants.mockResolvedValue([
      { organizationId: 'o1', organizationName: 'Acme', keys: ['alpha:pro', PAID_PLAN_ENTITLEMENT_KEY] },
    ]);
    expect(await getOrganizationProductsForUser('u1')).toEqual([
      { organizationId: 'o1', organizationName: 'Acme', keys: ['alpha:pro'] },
    ]);
  });

  it('logs and resolves to nothing when the read fails', async () => {
    findPlanHolderEntitlementGrants.mockRejectedValue(new Error('db down'));
    expect(await getOrganizationProductsForUser('u1')).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('throws a failed read to a strict caller', async () => {
    findPlanHolderEntitlementGrants.mockRejectedValue(new Error('db down'));
    await expect(getOrganizationProductsForUser('u1', { strict: true })).rejects.toThrow('db down');
  });

  it("gives a service account its own organization's keys, reserved ones excluded", async () => {
    getEntitlementGrants.mockResolvedValue([{ key: 'alpha:pro' }, { key: PAID_PLAN_ENTITLEMENT_KEY }]);
    expect(await getOrganizationProductKeys('o1')).toEqual(['alpha:pro']);
  });
});
