import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { Permission } from '@bike4mind/common';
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

const grant = (key: string) => ({ key, grantedBy: 'admin-1', grantedAt: new Date('2026-01-01T00:00:00Z') });

const createOrg = async (name: string, keys: string[], overrides: Record<string, unknown> = {}) => {
  const org = await Organization.create({
    name,
    userId: `${name}-owner`,
    users: [{ userId: 'member', permissions: [Permission.read] }],
    ...overrides,
  });
  await organizationRepository.setEntitlementGrants(org.id, keys.map(grant));
  return org;
};

const keysFor = async (userId: string) =>
  (await organizationRepository.findPlanHolderEntitlementGrants(userId)).flatMap(({ keys }) => keys).sort();

describe('organization product grants', () => {
  it('resolves for the owner, a member and a manager, and for nobody else', async () => {
    const org = await createOrg('acme', ['alpha:pro'], { adminUserIds: ['manager'] });

    for (const userId of ['acme-owner', 'member', 'manager']) {
      expect(await organizationRepository.findPlanHolderEntitlementGrants(userId)).toEqual([
        { organizationId: org.id, organizationName: 'acme', keys: ['alpha:pro'] },
      ]);
    }
    expect(await keysFor('stranger')).toEqual([]);
  });

  it('covers every organization the user belongs to and skips those with no grant', async () => {
    await createOrg('first', ['alpha:pro']);
    await createOrg('second', ['beta:pro']);
    await createOrg('empty', []);

    expect(await keysFor('member')).toEqual(['alpha:pro', 'beta:pro']);
    expect(await organizationRepository.findPlanHolderEntitlementGrants('member')).toHaveLength(2);
  });

  it('stops when the member is removed or the product is taken away', async () => {
    const org = await createOrg('acme', ['alpha:pro', 'beta:pro']);

    await organizationRepository.setEntitlementGrants(org.id, [grant('beta:pro')]);
    expect(await keysFor('member')).toEqual(['beta:pro']);

    await Organization.updateOne({ _id: org.id }, { $set: { users: [] } });
    expect(await keysFor('member')).toEqual([]);
  });

  it('stays out of ordinary reads and survives an ordinary whole-document update', async () => {
    const org = await createOrg('acme', ['alpha:pro']);

    const read = await organizationRepository.findById(org.id);
    expect(read).not.toBeNull();
    expect(read).not.toHaveProperty('grantedEntitlements', expect.anything());

    await organizationRepository.update({ ...read!, name: 'renamed' });
    expect((await organizationRepository.findById(org.id))?.name).toBe('renamed');
    expect((await organizationRepository.getEntitlementGrants(org.id)).map(({ key }) => key)).toEqual(['alpha:pro']);
  });

  it('reads an organization that was never granted anything as empty', async () => {
    const org = await Organization.create({ name: 'Org', userId: 'owner' });
    expect(await organizationRepository.getEntitlementGrants(org.id)).toEqual([]);
  });
});
