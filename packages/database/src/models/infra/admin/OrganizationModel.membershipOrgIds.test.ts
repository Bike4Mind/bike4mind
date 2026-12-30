import { describe, it, expect } from 'vitest';
import { orgAclRowConfersMembership } from '@bike4mind/common';
import { Organization, organizationRepository } from './OrganizationModel';
import { setupMongoTest } from '../../../__test__/utils';

const makeOrg = (name: string, extra: Record<string, unknown> = {}) =>
  Organization.create({ name, userId: 'someone-else', users: [], groups: [], ...extra });

describe('OrganizationRepository.findMembershipOrgIds', () => {
  setupMongoTest();

  it('returns orgs where the user is the owner', async () => {
    const owned = await makeOrg('owned', { userId: 'u1' });
    await makeOrg('other');
    expect(await organizationRepository.findMembershipOrgIds('u1')).toEqual([String(owned._id)]);
  });

  it('returns orgs where the user is in the users[] ACL with read permission', async () => {
    const member = await makeOrg('member-org', {
      users: [{ userId: 'u1', permissions: ['read'] }],
    });
    expect(await organizationRepository.findMembershipOrgIds('u1')).toEqual([String(member._id)]);
  });

  it('excludes an ACL row without read/write permission', async () => {
    await makeOrg('share-only', { users: [{ userId: 'u1', permissions: ['share'] }] });
    expect(await organizationRepository.findMembershipOrgIds('u1')).toEqual([]);
  });

  it('returns [] for a user in no org, and both arms together deduplicated', async () => {
    expect(await organizationRepository.findMembershipOrgIds('nobody')).toEqual([]);
    const both = await makeOrg('own-and-listed', {
      userId: 'u1',
      users: [{ userId: 'u1', permissions: ['read'] }],
    });
    expect(await organizationRepository.findMembershipOrgIds('u1')).toEqual([String(both._id)]);
  });

  it('excludes a soft-deleted org even though the user is still a member', async () => {
    const deleted = await makeOrg('soft-deleted', { users: [{ userId: 'u1', permissions: ['read'] }] });
    // Mirrors softDeletePlugin's own mechanism (raw-driver updateOne, see mongo.ts) rather than
    // calling a model method, so this test exercises the plugin's `pre('find')` filter, not its
    // own delete statics.
    await Organization.collection.updateOne({ _id: deleted._id }, { $set: { deletedAt: new Date() } });
    expect(await organizationRepository.findMembershipOrgIds('u1')).toEqual([]);
  });
});

describe('OrganizationRepository.findPlanHolderOrgIds', () => {
  setupMongoTest();

  it('adds co-owned orgs without a member row, while findMembershipOrgIds stays narrow', async () => {
    const coOwned = await makeOrg('co-owned', { coOwnerUserIds: ['u1'] });
    await makeOrg('unrelated', { coOwnerUserIds: ['u3'] });
    expect(await organizationRepository.findPlanHolderOrgIds('u1')).toEqual([String(coOwned._id)]);
    expect(await organizationRepository.findMembershipOrgIds('u1')).toEqual([]);
  });

  it('adds admin orgs without a member row, while findMembershipOrgIds stays narrow', async () => {
    const owned = await makeOrg('owned', { userId: 'u1' });
    const member = await makeOrg('member', { users: [{ userId: 'u1', permissions: ['read'] }] });
    const administered = await makeOrg('administered', { adminUserIds: ['u1'] });
    await makeOrg('unrelated', { adminUserIds: ['u3'] });

    const ids = (await organizationRepository.findPlanHolderOrgIds('u1')).sort();
    expect(ids).toEqual([owned, member, administered].map(o => String(o._id)).sort());
    expect((await organizationRepository.findMembershipOrgIds('u1')).sort()).toEqual(
      [owned, member].map(o => String(o._id)).sort()
    );
  });

  it('returns each org once and excludes soft-deleted orgs', async () => {
    const all = await makeOrg('all-arms', { userId: 'u1', adminUserIds: ['u1'] });
    const deleted = await makeOrg('deleted', { adminUserIds: ['u1'] });
    await Organization.collection.updateOne({ _id: deleted._id }, { $set: { deletedAt: new Date() } });
    expect(await organizationRepository.findPlanHolderOrgIds('u1')).toEqual([String(all._id)]);
  });
});

describe('OrganizationRepository.search - users[] ACL membership arm', () => {
  setupMongoTest();

  const searchByUser = async (userId: string) =>
    (
      await organizationRepository.search('', { userId }, { page: 1, limit: 10 }, { field: 'name', direction: 'asc' })
    ).data.map(d => String(d._id));

  it('a write-only ACL member finds the org (same predicate as findMembershipOrgIds)', async () => {
    // Raw insert because no app write path can produce a write-only ACL row (writers hard-code
    // ['read']) - the predicate is defensive against legacy/out-of-band data, and the schema
    // enum must stay untouched.
    const result = await Organization.collection.insertOne({
      name: 'write-only-search',
      userId: 'someone-else',
      users: [{ userId: 'u1', permissions: ['write'] }],
      groups: [],
      isGlobalRead: false,
      isGlobalWrite: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const orgId = String(result.insertedId);
    expect(await searchByUser('u1')).toEqual([orgId]);
    // The read-side set must agree - the whole point of the shared constant.
    expect(await organizationRepository.findMembershipOrgIds('u1')).toEqual([orgId]);
  });

  it('a user with no ACL entry and no ownership matches nothing', async () => {
    await makeOrg('unrelated', { users: [{ userId: 'someone', permissions: ['read'] }] });
    expect(await searchByUser('u1')).toEqual([]);
  });

  it('returns the SAME set as findMembershipOrgIds across every membership shape (#1648)', async () => {
    // search() backs the account-switcher list, which is where the data-lake write paths get the
    // org id they stamp; findMembershipOrgIds backs the read scope that decides which org lakes
    // list. An org present in one but not the other is selectable-but-unlistable - that
    // disagreement is what made a lake created in a switched-to org invisible in its creator's own
    // manager (#1648). The fixture spans all four shapes so widening one predicate's arms without
    // the other fails here rather than in the manager.
    const owned = await makeOrg('owned', { userId: 'u1' });
    const viaAcl = await makeOrg('via-acl', { users: [{ userId: 'u1', permissions: ['read'] }] });
    await makeOrg('unrelated-org');
    // Group-mediated only: absent from BOTH predicates today. The write-side validator
    // (resolveActiveOrg -> shareable.findAccessibleById) DOES accept it, so this row is what would
    // change shape first if that wider predicate ever became the read predicate too.
    await makeOrg('via-group', { groups: [{ groupId: 'g1', permissions: ['read'] }] });

    // Both sides sorted: searchByUser returns name-ordered rows, so comparing raw would pin
    // incidental ordering rather than set equality, which is what the invariant is about.
    const expected = [String(owned._id), String(viaAcl._id)].sort();
    expect((await searchByUser('u1')).sort()).toEqual(expected);
    expect((await organizationRepository.findMembershipOrgIds('u1')).sort()).toEqual(expected);
  });
});

/**
 * `orgAclRowConfersMembership` is the in-memory twin of `orgMembershipFilter`'s `$elemMatch`, used
 * wherever the rule has to be answered without issuing the Mongo query: the admin appointment route
 * and the picker that feeds it (#2005), and the access view's org-channel `holderCount`. Two
 * expressions of one rule, so drift is the whole risk: this pins them equal per ROW SHAPE rather
 * than testing the predicate against its own definition, which would pass happily while the filter
 * said something else.
 */
describe('orgAclRowConfersMembership agrees with orgMembershipFilter, per row shape', () => {
  setupMongoTest();

  // 'write' and a missing `permissions` key cannot come from any app write path (writers hard-code
  // ['read'], and the schema types the field as required), so those rows go in through the raw
  // driver - the same reason the write-only search case above does. They are exactly the shapes the
  // predicate is defensive about, so omitting them would skip the interesting half.
  const insertRaw = async (name: string, row: Record<string, unknown>) => {
    const result = await Organization.collection.insertOne({
      name,
      userId: 'someone-else',
      users: [row],
      groups: [],
      isGlobalRead: false,
      isGlobalWrite: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return String(result.insertedId);
  };

  const shapes: { label: string; permissions?: string[] }[] = [
    { label: 'read', permissions: ['read'] },
    { label: 'write (legacy/out-of-band only)', permissions: ['write'] },
    { label: 'read plus unrelated verbs', permissions: ['share', 'read'] },
    { label: 'share only', permissions: ['share'] },
    { label: 'every non-membership verb', permissions: ['create', 'update', 'delete', 'share'] },
    { label: 'empty permissions array', permissions: [] },
    { label: 'permissions key absent entirely', permissions: undefined },
  ];

  it.each(shapes)('$label: the predicate matches what the datastore admits', async ({ permissions }) => {
    const row: Record<string, unknown> = { userId: 'u1' };
    if (permissions !== undefined) row.permissions = permissions;
    const orgId = await insertRaw('shape-org', row);

    const datastoreSaysMember = (await organizationRepository.findMembershipOrgIds('u1')).includes(orgId);
    const predicateSaysMember = orgAclRowConfersMembership({ permissions });

    expect(predicateSaysMember).toBe(datastoreSaysMember);
  });
});

describe('OrganizationRepository.sharesMembership', () => {
  setupMongoTest();

  it('is true when one user owns an org the other is an ACL member of', async () => {
    await makeOrg('shared', { userId: 'u1', users: [{ userId: 'u2', permissions: ['read'] }] });
    expect(await organizationRepository.sharesMembership('u1', 'u2')).toBe(true);
    expect(await organizationRepository.sharesMembership('u2', 'u1')).toBe(true);
  });

  it('is false when the users are members of different orgs only', async () => {
    await makeOrg('one', { userId: 'u1' });
    await makeOrg('two', { users: [{ userId: 'u2', permissions: ['read'] }] });
    expect(await organizationRepository.sharesMembership('u1', 'u2')).toBe(false);
  });

  it('ignores a row that does not confer membership and a soft-deleted shared org', async () => {
    await makeOrg('share-only', { userId: 'u1', users: [{ userId: 'u2', permissions: ['share'] }] });
    const deleted = await makeOrg('deleted', { userId: 'u1', users: [{ userId: 'u2', permissions: ['read'] }] });
    await Organization.collection.updateOne({ _id: deleted._id }, { $set: { deletedAt: new Date() } });
    expect(await organizationRepository.sharesMembership('u1', 'u2')).toBe(false);
  });
});
