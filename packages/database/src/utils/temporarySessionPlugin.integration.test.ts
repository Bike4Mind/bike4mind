import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { ADMIN_ASSISTANT_SURFACE } from '@bike4mind/common';
import { createMongoServer } from '../__test__/createMongoServer';
import { Session, sessionRepository } from '../models/auth/SessionModel';
import { updateGrantsShare } from './temporarySessionPlugin';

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
  await Session.deleteMany({}, { hardDelete: true } as mongoose.QueryOptions);
});

const times = { firstCreated: new Date('2026-01-01'), lastUpdated: new Date('2026-01-02') };

async function seed() {
  const standard = await Session.create({ userId: 'userA', name: 'standard', ...times });
  const temporary = await Session.create({ userId: 'userA', name: 'temporary', retentionMode: 'temporary', ...times });
  return { standard, temporary };
}

describe('temporarySessionPlugin reads', () => {
  it('excludes temporary sessions from listings, counts, distinct and aggregates', async () => {
    const { standard } = await seed();

    expect((await Session.find({ userId: 'userA' })).map(s => s.id)).toEqual([standard.id]);
    expect(await Session.countDocuments({ userId: 'userA' })).toBe(1);
    expect(await Session.distinct('name', { userId: 'userA' })).toEqual(['standard']);
    expect(await Session.aggregate([{ $match: { userId: 'userA' } }])).toHaveLength(1);
  });

  it('treats an _id list as a listing', async () => {
    const { standard, temporary } = await seed();

    const found = await sessionRepository.findAllByIds([standard.id, temporary.id]);

    expect(found.map(s => s.id)).toEqual([standard.id]);
    const withTemporary = await sessionRepository.findAllByIds([standard.id, temporary.id], { includeTemporary: true });
    expect(withTemporary.map(s => s.id).sort()).toEqual([standard.id, temporary.id].sort());
  });

  it('opens one temporary session pinned by _id', async () => {
    const { temporary } = await seed();

    expect((await sessionRepository.findById(temporary.id))?.id).toBe(temporary.id);
    expect((await Session.findOne({ _id: temporary._id }))?.id).toBe(temporary.id);
  });

  it("opens the owner's temporary session for an update-access check", async () => {
    const { temporary } = await seed();

    expect(
      (await sessionRepository.shareable.findUpdateAccessById({ id: 'userA', groups: [] }, temporary.id))?.id
    ).toBe(temporary.id);
    expect(
      await sessionRepository.shareable.findUpdateAccessById({ id: 'userB', groups: [] }, temporary.id)
    ).toBeNull();
  });

  it('returns temporary sessions to a caller that opts in or names the mode', async () => {
    await seed();

    expect(await Session.find({ userId: 'userA' }).setOptions({ includeTemporary: true })).toHaveLength(2);
    expect(await Session.find({ userId: 'userA', retentionMode: 'temporary' })).toHaveLength(1);
    expect(
      await Session.aggregate([{ $match: { userId: 'userA' } }]).option({ includeTemporary: true } as never)
    ).toHaveLength(2);
  });
});

describe('temporarySessionPlugin writes', () => {
  it('makes an admin-assistant session temporary however it is created', async () => {
    const created = await Session.create({ userId: 'userA', name: 'x', surface: ADMIN_ASSISTANT_SURFACE, ...times });

    expect(created.retentionMode).toBe('temporary');
  });

  it('leaves other sessions without a retention mode', async () => {
    const created = await Session.create({ userId: 'userA', name: 'x', ...times });

    expect(created.retentionMode).toBeUndefined();
  });

  it('refuses to share a temporary session by update', async () => {
    const { temporary } = await seed();

    await expect(
      Session.updateOne({ _id: temporary._id }, { $set: { users: [{ userId: 'userB', permissions: ['read'] }] } })
    ).rejects.toMatchObject({ additionalInfo: { reason: 'temporary_session', action: 'share' } });
    await expect(Session.updateOne({ _id: temporary._id }, { $set: { isGlobalRead: true } })).rejects.toThrow(
      'temporary chat'
    );
  });

  it('refuses a Space share on a temporary session', async () => {
    const { temporary } = await seed();
    const share = { spaceId: 'space-1', permissions: ['read'] };

    await expect(Session.updateOne({ _id: temporary._id }, { $push: { spaces: share } })).rejects.toThrow(
      'temporary chat'
    );
    temporary.set('spaces', [share]);
    await expect(temporary.save()).rejects.toThrow('temporary chat');
  });

  it('refuses to share a temporary session by replace', async () => {
    const { temporary } = await seed();
    const replacement = { userId: 'userA', name: 'temporary', retentionMode: 'temporary', isGlobalRead: true };

    await expect(Session.replaceOne({ _id: temporary._id }, replacement)).rejects.toThrow('temporary chat');
    await expect(Session.findOneAndReplace({ _id: temporary._id }, replacement)).rejects.toThrow('temporary chat');
  });

  it('refuses to save a shared temporary session', async () => {
    const { temporary } = await seed();
    temporary.isGlobalRead = true;

    await expect(temporary.save()).rejects.toThrow('temporary chat');
  });

  it('still shares a standard session', async () => {
    const { standard } = await seed();

    await Session.updateOne({ _id: standard._id }, { $set: { isGlobalRead: true } });

    expect((await Session.findById(standard._id))?.isGlobalRead).toBe(true);
  });

  it('cannot promote a temporary session to standard', async () => {
    const { temporary } = await seed();

    await Session.updateOne({ _id: temporary._id }, { $set: { retentionMode: 'standard' } });

    expect((await Session.findById(temporary._id))?.retentionMode).toBe('temporary');
  });
});

describe('temporary session repository selectors', () => {
  async function insertTemporary(createdAt: Date, extra: Record<string, unknown> = {}) {
    const _id = new mongoose.Types.ObjectId();
    await Session.collection.insertOne({
      _id,
      userId: 'userA',
      name: 'temporary',
      surface: ADMIN_ASSISTANT_SURFACE,
      retentionMode: 'temporary',
      createdAt,
      deletedAt: null,
      ...extra,
    });
    return String(_id);
  }

  it('never selects a held session for the expiry sweep', async () => {
    const expired = await insertTemporary(new Date('2026-01-01'));
    await insertTemporary(new Date('2026-01-02'), { legalHold: true });

    const cutoffs = {
      createdBefore: new Date('2026-02-01'),
      idleBefore: new Date('2026-02-01'),
      closedBefore: new Date('2026-02-01'),
    };
    expect(await sessionRepository.findExpiredTemporarySessionIds(cutoffs, 10)).toEqual([expired]);
  });

  it('skips the ids a sweep run could not erase, so it reaches the ones after them', async () => {
    const stuck = await insertTemporary(new Date('2026-01-01'));
    const next = await insertTemporary(new Date('2026-01-02'));

    const cutoffs = {
      createdBefore: new Date('2026-02-01'),
      idleBefore: new Date('2026-02-01'),
      closedBefore: new Date('2026-02-01'),
    };
    expect(await sessionRepository.findExpiredTemporarySessionIds({ ...cutoffs, excludeIds: [stuck] }, 1)).toEqual([
      next,
    ]);
  });

  it('hands out the latest conversation only when it was created after the bound', async () => {
    const latest = await insertTemporary(new Date('2026-01-10'));
    await insertTemporary(new Date('2026-01-05'));

    const found = (bound: Date) =>
      sessionRepository.findLatestTemporaryByUserAndSurface('userA', ADMIN_ASSISTANT_SURFACE, bound);
    expect((await found(new Date('2026-01-01')))?.id).toBe(latest);
    expect(await found(new Date('2026-01-10'))).toBeNull();
  });
});

describe('updateGrantsShare', () => {
  it.each([
    [{ $set: { isGlobalWrite: true } }, true],
    [{ $push: { spaces: { spaceId: 's' } } }, true],
    [{ $pull: { spaces: { spaceId: 's' } } }, false],
    [{ $addToSet: { groups: { groupId: 'g' } } }, true],
    [{ $set: { 'users.0.permissions': ['read'] } }, true],
    [{ $set: { users: [] } }, false],
    [{ $set: { isGlobalRead: false } }, false],
    [{ $pull: { users: { userId: 'userB' } } }, false],
    [{ $set: { name: 'renamed' } }, false],
  ])('%j -> %s', (update, expected) => {
    expect(updateGrantsShare(update)).toBe(expected);
  });
});
