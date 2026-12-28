import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { attachSpaceReach, type IUserDocument } from '@bike4mind/common';
import { createMongoServer } from '../../__test__/createMongoServer';
import { Session, sessionRepository } from './SessionModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
}, 30000);
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, 30000);
afterEach(async () => {
  await Session.deleteMany({});
});

const seed = (overrides: Record<string, unknown> = {}) =>
  Session.create({ name: 'n', userId: 'owner-1', lastUpdated: new Date(), firstCreated: new Date(), ...overrides });

const member = (spaceIds: string[], organizationIds: string[] = []) =>
  attachSpaceReach({ id: 'member-1', groups: [] as string[] } as unknown as IUserDocument, {
    spaceIds,
    organizationIds,
  });

const spaceShare = (spaceId = 'space-1') => ({ spaces: [{ spaceId, permissions: ['read'] }] });

describe('Session Space shares', () => {
  it('lets a member of the Space read a personal notebook and list it as shared', async () => {
    const shared = await seed(spaceShare());
    const user = member(['space-1']);
    expect((await sessionRepository.shareable.findAccessibleById(user, shared.id))?.id).toBe(shared.id);
    expect((await sessionRepository.shareable.findAllShared(user)).map(doc => doc.id)).toEqual([shared.id]);
  });

  it('fails closed for the same user when no reader route attached Space reach', async () => {
    const shared = await seed(spaceShare());
    const plain = { id: 'member-1', groups: [] } as unknown as IUserDocument;
    expect(await sessionRepository.shareable.findAccessibleById(plain, shared.id)).toBeNull();
    expect(await sessionRepository.shareable.findAllShared(plain)).toEqual([]);
  });

  it('does not reach a notebook shared with a different Space', async () => {
    const shared = await seed(spaceShare('space-2'));
    expect(await sessionRepository.shareable.findAccessibleById(member(['space-1']), shared.id)).toBeNull();
  });

  it('reaches an org notebook only for a Space member inside that org', async () => {
    // Inserted raw: the org sharing pre-save hook would need a live Organization row.
    const { insertedId } = await Session.collection.insertOne({
      name: 'n',
      userId: 'owner-1',
      organizationId: 'org-1',
      ...spaceShare(),
    });
    const shared = { id: String(insertedId) };
    expect(await sessionRepository.shareable.findAccessibleById(member(['space-1'], ['org-2']), shared.id)).toBeNull();
    expect((await sessionRepository.shareable.findAccessibleById(member(['space-1'], ['org-1']), shared.id))?.id).toBe(
      shared.id
    );
  });

  it('grants no update, share or write through a Space share', async () => {
    const shared = await seed(spaceShare());
    const user = member(['space-1']);
    expect(await sessionRepository.shareable.findUpdateAccessById(user, shared.id)).toBeNull();
    expect(await sessionRepository.shareable.findShareAccessById(user, shared.id)).toBeNull();
  });

  it('stores only read on a Space share', async () => {
    await expect(seed({ spaces: [{ spaceId: 'space-1', permissions: ['update'] }] })).rejects.toThrow();
  });

  it('leaves the field absent on a notebook never shared with a Space', async () => {
    const plain = await seed();
    expect((await Session.findById(plain.id).lean())?.spaces).toBeUndefined();
  });
});
