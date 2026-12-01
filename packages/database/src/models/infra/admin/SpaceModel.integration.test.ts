import { describe, it, expect, beforeEach } from 'vitest';
import { ISpaceMember } from '@bike4mind/common';
import { Space, spaceRepository } from './SpaceModel';
import { setupMongoTest } from '../../../__test__/utils';

const OWNER = 'owner-1';

const member = (userId: string, role: ISpaceMember['role'] = 'member'): ISpaceMember => ({
  userId,
  role,
  joinedVia: 'invite',
  joinedAt: new Date(),
});

const createSpace = (overrides: Record<string, unknown> = {}) =>
  spaceRepository.create({ name: 'Team', ownerUserId: OWNER, members: [], removedUserIds: [], ...overrides });

describe('SpaceModel', () => {
  setupMongoTest();

  beforeEach(async () => {
    await Space.deleteMany({}, { hardDelete: true });
    await Space.syncIndexes();
  });

  describe('findIdsForUser / findIdsAdministeredBy', () => {
    it('returns live Spaces the user owns or belongs to, and only admin-held ones for the admin query', async () => {
      const owned = await createSpace();
      const asMember = await createSpace({ ownerUserId: 'other', members: [member('u1')] });
      const asAdmin = await createSpace({ ownerUserId: 'other', members: [member('u1', 'admin')] });
      await createSpace({ ownerUserId: 'other', members: [member('u2', 'admin')] });
      const gone = await createSpace({ ownerUserId: 'other', members: [member('u1', 'admin')] });
      await spaceRepository.softDelete(String(gone.id), 'other');

      expect((await spaceRepository.findIdsForUser('u1')).sort()).toEqual(
        [String(asMember.id), String(asAdmin.id)].sort()
      );
      expect(await spaceRepository.findIdsForUser(OWNER)).toEqual([String(owned.id)]);
      expect(await spaceRepository.findIdsAdministeredBy('u1')).toEqual([String(asAdmin.id)]);
      expect(await spaceRepository.findIdsAdministeredBy(OWNER)).toEqual([String(owned.id)]);
      expect(await spaceRepository.findIdsForUser('stranger')).toEqual([]);
    });
  });

  describe('searchAll', () => {
    it('matches the name case-insensitively and treats the term literally', async () => {
      await createSpace({ name: 'Robotics Lab' });
      await createSpace({ name: 'Design' });
      await createSpace({ name: 'a.c' });
      await createSpace({ name: 'abc' });
      const byName = await spaceRepository.searchAll({ search: 'robotics', page: 1, limit: 10, sort: 'name' });
      expect(byName.data.map(s => s.name)).toEqual(['Robotics Lab']);
      const literal = await spaceRepository.searchAll({ search: 'a.c', page: 1, limit: 10, sort: 'name' });
      expect(literal.data.map(s => s.name)).toEqual(['a.c']);
    });

    it('matches the owner ids the caller resolved', async () => {
      await createSpace({ name: 'One', ownerUserId: 'owner-a' });
      await createSpace({ name: 'Two', ownerUserId: 'owner-b' });
      const result = await spaceRepository.searchAll({
        search: 'ada@example.com',
        ownerUserIds: ['owner-a'],
        page: 1,
        limit: 10,
        sort: 'name',
      });
      expect(result.data.map(s => s.name)).toEqual(['One']);
      expect(result.total).toBe(1);
    });

    it('skips deleted Spaces, pages, counts and sorts', async () => {
      const gone = await createSpace({ name: 'Gone' });
      await spaceRepository.softDelete(String(gone.id), OWNER);
      for (const name of ['Bravo', 'Alpha', 'Charlie']) await createSpace({ name });

      const first = await spaceRepository.searchAll({ page: 1, limit: 2, sort: 'name' });
      expect(first.total).toBe(3);
      expect(first.data.map(s => s.name)).toEqual(['Alpha', 'Bravo']);
      const second = await spaceRepository.searchAll({ page: 2, limit: 2, sort: 'name' });
      expect(second.data.map(s => s.name)).toEqual(['Charlie']);
      const newest = await spaceRepository.searchAll({ page: 1, limit: 3, sort: 'createdAt' });
      expect(newest.data.map(s => s.name)).toEqual(['Charlie', 'Alpha', 'Bravo']);
    });
  });

  describe('removeMember without an actor', () => {
    it('removes a member of any role, blocks them, and never the owner', async () => {
      const space = await createSpace({ members: [member('u1', 'admin')] });
      const id = String(space.id);
      const after = await spaceRepository.removeMember(id, 'u1', { block: true });
      expect(after?.members).toHaveLength(0);
      expect(after?.removedUserIds).toEqual(['u1']);
      expect(await spaceRepository.removeMember(id, OWNER, { block: true })).toBeNull();
    });
  });

  describe('addMember', () => {
    it('respects the cap', async () => {
      const space = await createSpace();
      const id = String(space.id);
      expect(await spaceRepository.addMember(id, member('u1'), { cap: 2, clearRemoved: false })).not.toBeNull();
      expect(await spaceRepository.addMember(id, member('u2'), { cap: 2, clearRemoved: false })).not.toBeNull();
      expect(await spaceRepository.addMember(id, member('u3'), { cap: 2, clearRemoved: false })).toBeNull();
    });

    it('never overshoots the cap under concurrent adds', async () => {
      const space = await createSpace();
      const id = String(space.id);
      await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          spaceRepository.addMember(id, member(`u${i}`), { cap: 5, clearRemoved: false })
        )
      );
      const after = await spaceRepository.findLiveById(id);
      expect(after?.members).toHaveLength(5);
    });

    it('refuses the owner and an existing member', async () => {
      const space = await createSpace({ members: [member('u1')] });
      const id = String(space.id);
      expect(await spaceRepository.addMember(id, member(OWNER), { cap: 10, clearRemoved: true })).toBeNull();
      expect(await spaceRepository.addMember(id, member('u1'), { cap: 10, clearRemoved: true })).toBeNull();
      expect((await spaceRepository.findLiveById(id))?.members).toHaveLength(1);
    });

    it('refuses a deleted Space', async () => {
      const space = await createSpace();
      const id = String(space.id);
      expect(await spaceRepository.softDelete(id, OWNER)).toBe(true);
      expect(await spaceRepository.addMember(id, member('u1'), { cap: 10, clearRemoved: true })).toBeNull();
    });

    it('refuses a removed user unless clearRemoved, which also lifts the block', async () => {
      const space = await createSpace({ removedUserIds: ['u1'] });
      const id = String(space.id);
      expect(await spaceRepository.addMember(id, member('u1'), { cap: 10, clearRemoved: false })).toBeNull();
      const joined = await spaceRepository.addMember(id, member('u1'), { cap: 10, clearRemoved: true });
      expect(joined?.members.map(m => m.userId)).toEqual(['u1']);
      expect(joined?.removedUserIds).toEqual([]);
    });
  });

  describe('removeMember', () => {
    it('never removes the owner', async () => {
      const space = await createSpace({ members: [member('u1')] });
      expect(await spaceRepository.removeMember(String(space.id), OWNER, { block: true })).toBeNull();
      expect((await spaceRepository.findLiveById(String(space.id)))?.ownerUserId).toBe(OWNER);
    });

    it('adds to removedUserIds only when blocking', async () => {
      const space = await createSpace({ members: [member('u1'), member('u2')] });
      const id = String(space.id);
      const left = await spaceRepository.removeMember(id, 'u1', { block: false });
      expect(left?.removedUserIds).toEqual([]);
      const removed = await spaceRepository.removeMember(id, 'u2', { block: true });
      expect(removed?.members).toHaveLength(0);
      expect(removed?.removedUserIds).toEqual(['u2']);
    });

    describe('with an actor', () => {
      const adminActor = { userId: 'a1', isOwner: false };

      it('lets an admin remove a plain member and the owner remove an admin', async () => {
        const space = await createSpace({ members: [member('a1', 'admin'), member('u1'), member('a2', 'admin')] });
        const id = String(space.id);
        expect(await spaceRepository.removeMember(id, 'u1', { block: true, actor: adminActor })).not.toBeNull();
        const ownerActor = { userId: OWNER, isOwner: true };
        expect(await spaceRepository.removeMember(id, 'a2', { block: true, actor: ownerActor })).not.toBeNull();
      });

      it('refuses an admin when the target was promoted after the read', async () => {
        const space = await createSpace({ members: [member('a1', 'admin'), member('u1', 'admin')] });
        const id = String(space.id);
        expect(await spaceRepository.removeMember(id, 'u1', { block: true, actor: adminActor })).toBeNull();
        expect((await spaceRepository.findLiveById(id))?.members).toHaveLength(2);
      });

      it('refuses a caller who was demoted after the read', async () => {
        const space = await createSpace({ members: [member('a1', 'member'), member('u1')] });
        const id = String(space.id);
        expect(await spaceRepository.removeMember(id, 'u1', { block: true, actor: adminActor })).toBeNull();
        expect((await spaceRepository.findLiveById(id))?.members).toHaveLength(2);
      });

      it('refuses an owner actor who no longer owns the Space', async () => {
        const space = await createSpace({ members: [member('u1')] });
        const stale = { userId: 'former-owner', isOwner: true };
        expect(await spaceRepository.removeMember(String(space.id), 'u1', { block: true, actor: stale })).toBeNull();
      });
    });
  });

  describe('setMemberRole', () => {
    it('changes a member role and never the owner', async () => {
      const space = await createSpace({ members: [member('u1')] });
      const id = String(space.id);
      const promoted = await spaceRepository.setMemberRole(id, 'u1', 'admin');
      expect(promoted?.members[0].role).toBe('admin');
      expect(await spaceRepository.setMemberRole(id, OWNER, 'admin')).toBeNull();
    });
  });

  describe('transferOwnership', () => {
    it('fails unless the target is an admin', async () => {
      const space = await createSpace({ members: [member('u1')] });
      expect(await spaceRepository.transferOwnership(String(space.id), OWNER, 'u1', { clearParent: false })).toBeNull();
    });

    it('fails unless the caller is the owner', async () => {
      const space = await createSpace({ members: [member('u1', 'admin')] });
      expect(
        await spaceRepository.transferOwnership(String(space.id), 'other', 'u1', { clearParent: false })
      ).toBeNull();
    });

    it('swaps owner and admin row, and clears the parent on request', async () => {
      const space = await createSpace({
        members: [member('u1', 'admin'), member('u2')],
        parentOrganizationId: 'org-1',
      });
      const id = String(space.id);
      const after = await spaceRepository.transferOwnership(id, OWNER, 'u1', { clearParent: true });
      expect(after?.ownerUserId).toBe('u1');
      expect(after?.members.find(m => m.userId === 'u1')).toBeUndefined();
      expect(after?.members.find(m => m.userId === OWNER)).toMatchObject({ role: 'admin' });
      expect(after?.members.find(m => m.userId === 'u2')).toMatchObject({ role: 'member' });
      expect(after?.parentOrganizationId).toBeNull();
    });
  });

  describe('soft-deleted Spaces', () => {
    it('are skipped by listForUser and findLiveById', async () => {
      const space = await createSpace({ members: [member('u1')] });
      const id = String(space.id);
      expect(await spaceRepository.listForUser('u1')).toHaveLength(1);
      expect(await spaceRepository.softDelete(id, OWNER)).toBe(true);
      expect(await spaceRepository.listForUser('u1')).toHaveLength(0);
      expect(await spaceRepository.listForUser(OWNER)).toHaveLength(0);
      expect(await spaceRepository.findLiveById(id)).toBeNull();
      expect(await spaceRepository.countOwned(OWNER)).toBe(0);
    });

    it('only the owner can delete', async () => {
      const space = await createSpace();
      expect(await spaceRepository.softDelete(String(space.id), 'u1')).toBe(false);
    });
  });
});
