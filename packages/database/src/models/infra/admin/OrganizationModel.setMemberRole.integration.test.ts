import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { Permission, type OrgPermission } from '@bike4mind/common';
import { createMongoServer } from '../../../__test__/createMongoServer';
import { Organization, organizationRepository } from './OrganizationModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
}, 60000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, 60000);

afterEach(async () => {
  await Organization.deleteMany({}, { hardDelete: true } as mongoose.QueryOptions);
});

const member = (userId: string) => ({ userId, permissions: [Permission.read] });

const roleLists = async (id: string) => {
  const after = await Organization.findById(id).lean();
  return { managers: after!.adminUserIds, billingManagers: after!.billingManagerUserIds };
};

describe('OrganizationModel.setMemberRole', () => {
  it('makes a member a manager without touching the sitting managers', async () => {
    const created = await Organization.create({
      name: 'Org',
      userId: 'owner',
      users: [member('a'), member('b')],
      adminUserIds: ['a'],
    });

    expect(await organizationRepository.setMemberRole(created.id, 'b', 'manager')).toBe(true);

    expect(await roleLists(created.id)).toEqual({ managers: ['a', 'b'], billingManagers: [] });
  });

  it('moves a manager to billing manager, keeping the lists disjoint', async () => {
    const created = await Organization.create({
      name: 'Org',
      userId: 'owner',
      users: [member('a'), member('b')],
      adminUserIds: ['a', 'b'],
    });

    expect(await organizationRepository.setMemberRole(created.id, 'a', 'billingManager')).toBe(true);

    expect(await roleLists(created.id)).toEqual({ managers: ['b'], billingManagers: ['a'] });
  });

  it('demotes to member by clearing both lists, and leaves the roster row alone', async () => {
    const created = await Organization.create({
      name: 'Org',
      userId: 'owner',
      users: [member('a'), member('b')],
      adminUserIds: ['a'],
      billingManagerUserIds: ['a', 'b'],
    });

    expect(await organizationRepository.setMemberRole(created.id, 'a', 'member')).toBe(true);

    expect(await roleLists(created.id)).toEqual({ managers: [], billingManagers: ['b'] });
    expect((await Organization.findById(created.id).lean())!.users.map(u => u.userId)).toEqual(['a', 'b']);
  });

  it('is idempotent for a role the member already holds', async () => {
    const created = await Organization.create({
      name: 'Org',
      userId: 'owner',
      users: [member('a')],
      adminUserIds: ['a'],
    });

    expect(await organizationRepository.setMemberRole(created.id, 'a', 'manager')).toBe(true);

    expect(await roleLists(created.id)).toEqual({ managers: ['a'], billingManagers: [] });
  });

  it('makes a manager a co-owner, and back, keeping them on one list', async () => {
    const created = await Organization.create({
      name: 'Org',
      userId: 'owner',
      users: [member('a'), member('b')],
      coOwnerUserIds: ['b'],
      adminUserIds: ['a'],
    });

    expect(await organizationRepository.setMemberRole(created.id, 'a', 'coOwner')).toBe(true);
    expect(await roleLists(created.id)).toEqual({ managers: [], billingManagers: [] });
    expect((await Organization.findById(created.id).lean())!.coOwnerUserIds).toEqual(['b', 'a']);

    expect(await organizationRepository.setMemberRole(created.id, 'a', 'manager')).toBe(true);
    expect(await roleLists(created.id)).toEqual({ managers: ['a'], billingManagers: [] });
    expect((await Organization.findById(created.id).lean())!.coOwnerUserIds).toEqual(['b']);
  });

  it('refuses a role for a user with no roster row', async () => {
    const created = await Organization.create({ name: 'Org', userId: 'owner', users: [member('a')] });

    expect(await organizationRepository.setMemberRole(created.id, 'outsider', 'manager')).toBe(false);
    expect(await organizationRepository.setMemberRole(created.id, 'outsider', 'billingManager')).toBe(false);

    expect(await roleLists(created.id)).toEqual({ managers: [], billingManagers: [] });
  });

  it('refuses a role for a user whose roster row confers no membership', async () => {
    const created = await Organization.create({
      name: 'Org',
      userId: 'owner',
      users: [{ userId: 'a', permissions: [] }],
    });

    expect(await organizationRepository.setMemberRole(created.id, 'a', 'manager')).toBe(false);
  });

  it('keeps both appointments when two are made back to back from the same stale read', async () => {
    const created = await Organization.create({
      name: 'Org',
      userId: 'owner',
      users: [member('a'), member('b')],
    });

    await Promise.all([
      organizationRepository.setMemberRole(created.id, 'a', 'manager'),
      organizationRepository.setMemberRole(created.id, 'b', 'billingManager'),
    ]);

    expect(await roleLists(created.id)).toEqual({ managers: ['a'], billingManagers: ['b'] });
  });

  it('succeeds on an org whose role lists are stored as null', async () => {
    const created = await Organization.create({ name: 'Org', userId: 'owner', users: [member('a')] });
    await Organization.collection.updateOne(
      { _id: created._id },
      { $set: { adminUserIds: null, billingManagerUserIds: null } }
    );

    expect(await organizationRepository.setMemberRole(created.id, 'a', 'billingManager')).toBe(true);

    const raw = await Organization.collection.findOne({ _id: created._id });
    expect(raw!.adminUserIds).toEqual([]);
    expect(raw!.billingManagerUserIds).toEqual(['a']);
  });
});

describe('OrganizationModel custom roles', () => {
  const role = (id: string, memberUserIds: string[] = [], permissions: OrgPermission[] = ['viewUsage']) => ({
    id,
    name: `Role ${id}`,
    description: '',
    permissions,
    memberUserIds,
  });
  const createOrg = (over: Record<string, unknown> = {}) =>
    Organization.create({ name: 'Org', userId: 'owner', users: [member('a'), member('b')], ...over });
  const holders = async (id: string) =>
    Object.fromEntries((await Organization.findById(id).lean())!.customRoles!.map(r => [r.id, r.memberUserIds]));

  it('moves a member between built-in and custom roles, keeping them on one list', async () => {
    const { id } = await createOrg({ adminUserIds: ['a'], customRoles: [role('r1', ['b']), role('r2')] });

    expect(await organizationRepository.setMemberRole(id, 'a', 'r1')).toBe(true);
    expect(await roleLists(id)).toEqual({ managers: [], billingManagers: [] });
    expect(await holders(id)).toEqual({ r1: ['b', 'a'], r2: [] });

    expect(await organizationRepository.setMemberRole(id, 'a', 'r2')).toBe(true);
    expect(await holders(id)).toEqual({ r1: ['b'], r2: ['a'] });

    expect(await organizationRepository.setMemberRole(id, 'a', 'manager')).toBe(true);
    expect(await roleLists(id)).toEqual({ managers: ['a'], billingManagers: [] });
    expect(await holders(id)).toEqual({ r1: ['b'], r2: [] });
  });

  it('keeps the rest of each role when its holders change', async () => {
    const { id } = await createOrg({ customRoles: [role('r1', [], ['viewUsage', 'viewAudit'])] });
    await organizationRepository.setMemberRole(id, 'a', 'r1');
    expect((await Organization.findById(id).lean())!.customRoles).toEqual([
      role('r1', ['a'], ['viewUsage', 'viewAudit']),
    ]);
  });

  it('refuses a role that does not exist, and a role for someone off the roster', async () => {
    const { id } = await createOrg({ adminUserIds: ['a'], customRoles: [role('r1')] });
    expect(await organizationRepository.setMemberRole(id, 'a', 'gone')).toBe(false);
    expect(await organizationRepository.setMemberRole(id, 'outsider', 'r1')).toBe(false);
    expect(await roleLists(id)).toEqual({ managers: ['a'], billingManagers: [] });
    expect(await holders(id)).toEqual({ r1: [] });
  });

  it('clears custom roles when the member is removed', async () => {
    const { id } = await createOrg({ customRoles: [role('r1', ['a', 'b'])] });
    await organizationRepository.removeMember(id, 'a');
    expect(await holders(id)).toEqual({ r1: ['b'] });
  });

  it('adds at most 20 roles', async () => {
    const { id } = await createOrg({ customRoles: Array.from({ length: 19 }, (_, i) => role(`r${i}`)) });
    expect(await organizationRepository.addCustomRole(id, role('r19'))).toBe(true);
    expect(await organizationRepository.addCustomRole(id, role('r20'))).toBe(false);
    expect((await Organization.findById(id).lean())!.customRoles).toHaveLength(20);
  });

  it('edits one role and leaves its holders and the other roles alone', async () => {
    const { id } = await createOrg({ customRoles: [role('r1', ['a']), role('r2', ['b'])] });
    const edit = { id: 'r2', name: 'Ops', description: 'Keys', permissions: ['manageKeys' as const] };
    expect(await organizationRepository.updateCustomRole(id, edit)).toBe(true);
    expect((await Organization.findById(id).lean())!.customRoles).toEqual([
      role('r1', ['a']),
      { ...edit, memberUserIds: ['b'] },
    ]);
    expect(await organizationRepository.updateCustomRole(id, { ...edit, id: 'gone' })).toBe(false);
  });

  it('does not delete a held role, but ignores a former member on its list', async () => {
    const { id } = await createOrg({ customRoles: [role('held', ['a']), role('stale', ['former'])] });
    expect(await organizationRepository.deleteCustomRole(id, 'held')).toBe(false);
    expect(await organizationRepository.deleteCustomRole(id, 'gone')).toBe(false);
    expect(await organizationRepository.deleteCustomRole(id, 'stale')).toBe(true);
    expect(Object.keys(await holders(id))).toEqual(['held']);
  });

  it('never leaves someone in a deleted role when an assignment races the delete', async () => {
    for (let round = 0; round < 10; round += 1) {
      const { id } = await createOrg({ customRoles: [role('r1')] });
      const [assigned, deleted] = await Promise.all([
        organizationRepository.setMemberRole(id, 'a', 'r1'),
        organizationRepository.deleteCustomRole(id, 'r1'),
      ]);
      expect(assigned).not.toBe(deleted);
      expect(await holders(id)).toEqual(assigned ? { r1: ['a'] } : {});
    }
  });

  it('finds the orgs a custom role administers only while the holder is on the roster', async () => {
    const managing = await createOrg({ customRoles: [role('r1', ['a', 'former'], ['manageMembers'])] });
    await createOrg({ customRoles: [role('r1', ['a'], ['viewUsage'])] });
    expect((await organizationRepository.findIdsAdministeredBy('a', 'manageMembers')).map(String)).toEqual([
      managing.id,
    ]);
    expect(await organizationRepository.findIdsAdministeredBy('former', 'manageMembers')).toEqual([]);
  });
});
