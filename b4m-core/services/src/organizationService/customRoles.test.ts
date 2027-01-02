import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ORG_PERMISSIONS,
  type IOrganizationDocument,
  type IUserDocument,
  type OrgCustomRole,
  type OrgPermission,
} from '@bike4mind/common';
import { createCustomRole, deleteCustomRole, updateCustomRole } from './customRoles';

const user = (id: string, isAdmin = false) => ({ id, isAdmin }) as IUserDocument;
const owner = user('owner1');
const lead = user('lead1');

const role = (id: string, name: string, permissions: OrgPermission[], memberUserIds: string[] = []): OrgCustomRole => ({
  id,
  name,
  description: '',
  permissions,
  memberUserIds,
});

const freshOrg = (over: Partial<IOrganizationDocument> = {}) =>
  ({
    id: 'org1',
    name: 'Team',
    userId: 'owner1',
    personal: false,
    users: ['co1', 'manager1', 'lead1', 'auditor1', 'member1'].map(userId => ({ userId, permissions: ['read'] })),
    coOwnerUserIds: ['co1'],
    adminUserIds: ['manager1'],
    customRoles: [
      role('r-lead', 'Team lead', ['manageRoles', 'viewUsage'], ['lead1', 'former1']),
      role('r-audit', 'Auditor', ['viewAudit'], ['auditor1']),
      role('r-free', 'Unused', ['viewUsage'], ['former1']),
      role('r-keys', 'Keys', ['manageKeys']),
    ],
    ...over,
  }) as IOrganizationDocument;

describe('custom organization roles', () => {
  let org: IOrganizationDocument;
  const organizations = {
    findById: vi.fn(async (): Promise<IOrganizationDocument | null> => org),
    addCustomRole: vi.fn(async () => true),
    updateCustomRole: vi.fn(async () => true),
    deleteCustomRole: vi.fn(async () => true),
  };
  const adapters = { db: { organizations } };

  beforeEach(() => {
    vi.clearAllMocks();
    org = freshOrg();
  });

  const expectNoWrite = () => {
    expect(organizations.addCustomRole).not.toHaveBeenCalled();
    expect(organizations.updateCustomRole).not.toHaveBeenCalled();
    expect(organizations.deleteCustomRole).not.toHaveBeenCalled();
  };
  const create = (actor: IUserDocument, over: Record<string, unknown> = {}) =>
    createCustomRole(actor, { organizationId: 'org1', name: 'Support', permissions: ['viewUsage'], ...over }, adapters);
  const update = (actor: IUserDocument, roleId: string, over: Record<string, unknown>) =>
    updateCustomRole(actor, { organizationId: 'org1', roleId, ...over }, adapters);
  const remove = (actor: IUserDocument, roleId: string) =>
    deleteCustomRole(actor, { organizationId: 'org1', roleId }, adapters);

  it.each([
    ['a manager', user('manager1')],
    ['a holder without manageRoles', user('auditor1')],
    ['a plain member', user('member1')],
    ['a former holder', user('former1')],
    ['an orgs:manage delegate', { ...user('staff1'), adminPermissions: ['orgs:manage'] } as IUserDocument],
  ])('answers %s like a missing organization', async (_label, actor) => {
    await expect(create(actor)).rejects.toThrow('Organization not found');
    await expect(update(actor, 'r-free', { name: 'X' })).rejects.toThrow('Organization not found');
    await expect(remove(actor, 'r-free')).rejects.toThrow('Organization not found');
    expectNoWrite();
  });

  it('refuses a personal organization', async () => {
    org = freshOrg({ personal: true });
    await expect(create(owner)).rejects.toThrow('A personal organization has no roles');
  });

  describe('create', () => {
    it('stores each permission once, in catalogue order, with nobody in the role', async () => {
      const { role: created } = await create(owner, {
        name: ' Support ',
        permissions: ['viewUsage', 'manageKeys', 'viewUsage'],
      });
      expect(created).toEqual({
        id: expect.any(String),
        name: 'Support',
        description: '',
        permissions: ['viewUsage', 'manageKeys'],
        memberUserIds: [],
      });
      expect(organizations.addCustomRole).toHaveBeenCalledWith('org1', created);
    });

    it.each([
      ['the owner', owner],
      ['a co-owner', user('co1')],
      ['a platform admin', user('staff1', true)],
    ])('lets %s grant every permission', async (_label, actor) => {
      await expect(create(actor, { permissions: [...ORG_PERMISSIONS] })).resolves.toBeTruthy();
    });

    it('refuses a permission the actor lacks', async () => {
      await expect(create(lead)).resolves.toBeTruthy();
      organizations.addCustomRole.mockClear();
      await expect(create(lead, { permissions: ['viewUsage', 'manageBilling'] })).rejects.toThrow(
        "You can't give out a permission you don't have"
      );
      expectNoWrite();
    });

    it.each(['auditor', 'Manager', 'CO-OWNER'])('refuses the taken name %s', async name => {
      await expect(create(owner, { name })).rejects.toThrow('This team already has a role with that name');
      expectNoWrite();
    });

    it('reports the limit when the write refuses', async () => {
      organizations.addCustomRole.mockResolvedValueOnce(false);
      await expect(create(owner)).rejects.toThrow('This team has 20 custom roles');
    });
  });

  describe('update', () => {
    it('reports before, after and how many current members it affects', async () => {
      const result = await update(owner, 'r-lead', { permissions: ['viewUsage', 'viewAudit'] });
      expect(result).toMatchObject({
        changed: true,
        holderCount: 1,
        previousRole: { permissions: ['manageRoles', 'viewUsage'] },
        role: { name: 'Team lead', permissions: ['viewUsage', 'viewAudit'] },
      });
    });

    it('refuses adding a permission the actor lacks, even to their own role', async () => {
      await expect(update(lead, 'r-lead', { permissions: ['manageRoles', 'manageBilling'] })).rejects.toThrow(
        "You can't give out a permission you don't have"
      );
      expectNoWrite();
    });

    it('refuses any edit to a role holding a permission the actor lacks, including removing it', async () => {
      await expect(update(lead, 'r-audit', { name: 'Other' })).rejects.toThrow("You can't change a role");
      await expect(update(lead, 'r-audit', { permissions: ['viewUsage'] })).rejects.toThrow("You can't change a role");
      expectNoWrite();
    });

    it('lets a role keep its own name but not take another', async () => {
      await expect(update(owner, 'r-audit', { name: 'AUDITOR' })).resolves.toMatchObject({ changed: true });
      await expect(update(owner, 'r-audit', { name: 'unused' })).rejects.toThrow('already has a role with that name');
    });

    it('writes nothing when nothing differs', async () => {
      await expect(update(owner, 'r-audit', { name: 'Auditor', permissions: ['viewAudit'] })).resolves.toMatchObject({
        changed: false,
      });
      expectNoWrite();
    });

    it('answers a missing role with not found', async () => {
      await expect(update(owner, 'gone', { name: 'X' })).rejects.toThrow('Role not found');
    });
  });

  describe('delete', () => {
    it('deletes a role only former members are still listed on', async () => {
      await expect(remove(owner, 'r-free')).resolves.toMatchObject({ role: { name: 'Unused' } });
      expect(organizations.deleteCustomRole).toHaveBeenCalledWith('org1', 'r-free');
    });

    it('refuses a role someone holds', async () => {
      await expect(remove(owner, 'r-audit')).rejects.toThrow('Someone holds this role');
      expectNoWrite();
    });

    it('refuses when the role was assigned after the read', async () => {
      organizations.deleteCustomRole.mockResolvedValueOnce(false);
      await expect(remove(owner, 'r-free')).rejects.toThrow('Someone holds this role');
    });

    it('refuses a role holding a permission the actor lacks', async () => {
      await expect(remove(lead, 'r-keys')).rejects.toThrow("You can't change a role");
      expectNoWrite();
    });
  });
});
