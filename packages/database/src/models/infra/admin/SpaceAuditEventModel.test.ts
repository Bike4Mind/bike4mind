import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { SPACE_AUDIT_ACTIONS } from '@bike4mind/common';
import { connectTestDB, disconnectTestDB } from '../../../__test__/utils';
import { SPACE_AUDIT_LIST_MAX, SpaceAuditEventModel, spaceAuditRepository } from './SpaceAuditEventModel';

const base = { spaceId: 'space-1', actorUserId: 'actor', action: 'member.joined' as const };

describe('SpaceAuditEvent storage', () => {
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await connectTestDB();
  }, 30000);

  afterAll(async () => {
    await disconnectTestDB(mongoServer);
  }, 30000);

  beforeEach(async () => {
    await SpaceAuditEventModel.collection.deleteMany({});
  });

  it('exposes no update or delete on the repository', () => {
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(spaceAuditRepository)).sort()).toEqual([
      'constructor',
      'listBySpace',
      'record',
    ]);
  });

  it('refuses actions outside the closed list and unknown fields', async () => {
    await expect(spaceAuditRepository.record({ ...base, action: 'admin.internal' as never })).rejects.toThrow();
    await expect(spaceAuditRepository.record({ ...base, secret: 'no' } as never)).rejects.toThrow();
    expect(SPACE_AUDIT_ACTIONS).toHaveLength(7);
  });

  it('rejects every update and delete on the model', async () => {
    await spaceAuditRepository.record(base);
    await expect(SpaceAuditEventModel.updateOne({}, { action: 'member.removed' })).rejects.toThrow('append-only');
    await expect(SpaceAuditEventModel.deleteMany({})).rejects.toThrow('append-only');
    await expect(SpaceAuditEventModel.findOneAndDelete({})).rejects.toThrow('append-only');
  });

  it('indexes by space and newest first', () => {
    expect(SpaceAuditEventModel.schema.indexes().map(([keys]) => keys)).toContainEqual({ spaceId: 1, createdAt: -1 });
  });

  it('lists newest first, scoped to the space, and pages with before', async () => {
    for (let i = 0; i < 3; i++) {
      await spaceAuditRepository.record({ ...base, targetUserId: `u${i}` });
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await spaceAuditRepository.record({ ...base, spaceId: 'other' });

    const all = await spaceAuditRepository.listBySpace('space-1', { limit: 10 });
    expect(all.map(event => event.targetUserId)).toEqual(['u2', 'u1', 'u0']);

    const older = await spaceAuditRepository.listBySpace('space-1', { limit: 10, before: all[0].createdAt });
    expect(older.map(event => event.targetUserId)).toEqual(['u1', 'u0']);
    expect(older[0].id).toEqual(expect.any(String));
  });

  it(`caps a page at ${SPACE_AUDIT_LIST_MAX}`, async () => {
    await SpaceAuditEventModel.collection.insertMany(
      Array.from({ length: SPACE_AUDIT_LIST_MAX + 5 }, () => ({ ...base, createdAt: new Date() }))
    );
    expect(await spaceAuditRepository.listBySpace('space-1', { limit: 5000 })).toHaveLength(SPACE_AUDIT_LIST_MAX);
    expect(await spaceAuditRepository.listBySpace('space-1', { limit: 2 })).toHaveLength(2);
  });
});
