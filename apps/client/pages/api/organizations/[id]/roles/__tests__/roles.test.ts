import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks, type RequestMethod } from 'node-mocks-http';

type Handler = (req: unknown, res: unknown) => unknown;
const refs = vi.hoisted(() => ({ handlers: {} as Record<string, Handler>, options: [] as unknown[] }));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    refs.options.push(options);
    const chain: Record<string, (fn: Handler) => unknown> = {};
    for (const method of ['get', 'post', 'patch', 'delete']) {
      chain[method] = fn => {
        refs.handlers[method] = fn;
        return chain;
      };
    }
    return chain;
  },
}));
const service = vi.hoisted(() => ({
  getOrganizationToManageRoles: vi.fn(),
  createCustomRole: vi.fn(),
  updateCustomRole: vi.fn(),
  deleteCustomRole: vi.fn(),
}));
vi.mock('@bike4mind/services', () => ({ organizationService: service }));
vi.mock('@bike4mind/database/infra', () => ({ organizationRepository: {} }));
const transaction = vi.hoisted(() => ({ open: false }));
vi.mock('@bike4mind/database', () => ({
  withTransaction: async <T>(fn: () => Promise<T>) => {
    transaction.open = true;
    try {
      return await fn();
    } finally {
      transaction.open = false;
    }
  },
}));
const record = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: record }));

import '@pages/api/organizations/[id]/roles/index';
import '@pages/api/organizations/[id]/roles/[roleId]';

const role = {
  id: 'r1',
  name: 'Auditor',
  description: '',
  permissions: ['viewAudit'],
  memberUserIds: ['u1'],
};
const organization = {
  id: 'org1',
  name: 'Acme',
  userId: 'owner1',
  users: [{ userId: 'u1' }],
  customRoles: [role],
  stripeCustomerId: 'cus_secret',
};
const view = {
  builtInCounts: { owner: 1, coOwner: 0, manager: 0, billingManager: 0, member: 0 },
  customRoles: [{ id: 'r1', name: 'Auditor', description: '', permissions: ['viewAudit'], memberCount: 1 }],
};

const call = async (method: RequestMethod, body?: Record<string, unknown>, roleId?: string) => {
  const { req, res } = createMocks({ method, query: { id: 'org1', ...(roleId && { roleId }) }, body });
  Object.assign(req, { user: { id: 'owner1' } });
  await refs.handlers[method.toLowerCase()](req, res);
  return res;
};

describe('/api/organizations/[id]/roles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    record.mockImplementation(async () => {
      expect(transaction.open).toBe(true);
    });
  });

  it('is first-party only (jwtOnly) on both routes', () => {
    expect(refs.options).toEqual([{ auth: 'jwtOnly' }, { auth: 'jwtOnly' }]);
  });

  it('lists the roles without holder ids or the rest of the organization', async () => {
    service.getOrganizationToManageRoles.mockResolvedValue(organization);
    expect((await call('GET'))._getJSONData()).toEqual(view);
  });

  it('creates a role and audits it in the transaction', async () => {
    service.createCustomRole.mockResolvedValue({ organization, role });
    const res = await call('POST', { name: 'Auditor', permissions: ['viewAudit'] });
    expect(res._getStatusCode()).toBe(201);
    expect(res._getJSONData()).toEqual(view);
    expect(record.mock.calls[0][1]).toMatchObject({
      action: 'org.role.created',
      actorScope: 'organization',
      changes: [{ field: 'permissions', before: [], after: ['viewAudit'] }],
      details: { roleId: 'r1', roleName: 'Auditor' },
    });
    expect(record.mock.calls[0][2]).toEqual({ strictOrganizationEvent: true });
  });

  it.each([
    { name: '', permissions: ['viewAudit'] },
    { name: 'X', permissions: [] },
    { name: 'X', permissions: ['x'] },
  ])('refuses the body %j before the service', async body => {
    await expect(call('POST', body)).rejects.toThrow();
    expect(service.createCustomRole).not.toHaveBeenCalled();
  });

  it('audits an edit with what changed and how many people it affects', async () => {
    service.updateCustomRole.mockResolvedValue({
      organization,
      previousRole: { ...role, permissions: ['viewUsage'] },
      role,
      changed: true,
      holderCount: 1,
    });
    await call('PATCH', { permissions: ['viewAudit'] }, 'r1');
    expect(service.updateCustomRole.mock.calls[0][1]).toEqual({
      organizationId: 'org1',
      roleId: 'r1',
      permissions: ['viewAudit'],
    });
    expect(record.mock.calls[0][1]).toMatchObject({
      action: 'org.role.updated',
      changes: [{ field: 'permissions', before: ['viewUsage'], after: ['viewAudit'] }],
      details: { affectedMembers: 1 },
    });
  });

  it('does not audit an edit that changed nothing', async () => {
    service.updateCustomRole.mockResolvedValue({ organization, previousRole: role, role, changed: false });
    await call('PATCH', { name: 'Auditor' }, 'r1');
    expect(record).not.toHaveBeenCalled();
  });

  it('deletes and audits', async () => {
    service.deleteCustomRole.mockResolvedValue({ organization: { ...organization, customRoles: [] }, role });
    expect((await call('DELETE', undefined, 'r1'))._getJSONData().customRoles).toEqual([]);
    expect(record.mock.calls[0][1]).toMatchObject({ action: 'org.role.deleted', details: { roleName: 'Auditor' } });
  });

  it('surfaces a failed audit, so the change rolls back', async () => {
    service.deleteCustomRole.mockResolvedValue({ organization, role });
    record.mockRejectedValue(new Error('audit down'));
    await expect(call('DELETE', undefined, 'r1')).rejects.toThrow('audit down');
  });
});
