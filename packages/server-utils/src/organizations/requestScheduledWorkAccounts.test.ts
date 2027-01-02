import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ payer: vi.fn(), working: vi.fn(), members: vi.fn() }));
vi.mock('../billing/resolveRequestPayer', () => ({ resolveRequestPayer: h.payer }));
vi.mock('./requestWorkingOrganization', () => ({ requestWorkingOrganizationId: h.working }));
vi.mock('../dataLakes/requestMembership', () => ({ getRequestMembershipOrgIds: h.members }));

import { requestScheduledWorkAccounts } from './requestScheduledWorkAccounts';

const save = (user: Record<string, unknown> = {}) =>
  requestScheduledWorkAccounts({ headers: {}, user: { id: 'u1', ...user } } as never);

beforeEach(() => {
  h.payer.mockResolvedValue(undefined);
  h.working.mockResolvedValue(undefined);
  h.members.mockResolvedValue(['org-1']);
});

describe('requestScheduledWorkAccounts', () => {
  it('stores personal credits and no organization explicitly, so a later saved payer never applies', async () => {
    await expect(save()).resolves.toEqual({ payerOrganizationId: null, workingOrganizationId: null });
  });

  it('stores the payer and the working organization separately', async () => {
    h.working.mockResolvedValue('org-1');
    await expect(save()).resolves.toEqual({ payerOrganizationId: null, workingOrganizationId: 'org-1' });
  });

  it.each([
    ['a former member', {}],
    ['a platform admin outside the organization', { isAdmin: true }],
  ])('refuses %s', async (_label, user) => {
    h.payer.mockResolvedValue('org-left');
    await expect(save(user)).rejects.toMatchObject({ name: 'ForbiddenError' });
  });
});
