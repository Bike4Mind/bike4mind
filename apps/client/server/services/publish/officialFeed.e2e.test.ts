// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import { Organization, PublishedArtifact, User } from '@bike4mind/database';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import { FEED_PAGE_SIZE, listOfficialFeedEntries, loadOfficialFeed } from './officialFeed';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const ORG = '65000000000000000000000a';
const OTHER_ORG = '65000000000000000000000b';
const AUTHOR = '650000000000000000000003';
const BANNED = '650000000000000000000004';

let mongo: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const addOrg = (id: string, slug: string, over: Record<string, unknown> = {}) =>
  Organization.collection.insertOne({
    _id: new Types.ObjectId(id),
    name: 'Acme',
    slug,
    description: ' Notes from the team ',
    userId: AUTHOR,
    officialPublishing: { enabled: true },
    deletedAt: null,
    ...over,
  });
const setOrg = (set: Record<string, unknown>) =>
  Organization.collection.updateOne({ _id: new Types.ObjectId(ORG) }, { $set: set });

let sequence = 0;
const post = (slug: string, over: Record<string, unknown> = {}) => {
  sequence += 1;
  return PublishedArtifact.create({
    publicId: `pub-${String(sequence).padStart(3, '0')}`,
    tier: 'organization',
    scopeId: ORG,
    slug,
    title: slug,
    ownerId: AUTHOR,
    visibility: 'public',
    publishedAs: 'organization',
    source: { kind: 'bundle' },
    publishedAt: new Date(Date.UTC(2026, 0, 1, 0, sequence)),
    ...over,
  });
};
const titles = async (page?: number) => (await loadOfficialFeed('acme', page))?.posts.map(p => p.title);

beforeEach(async () => {
  sequence = 0;
  await Promise.all([User.deleteMany({}), PublishedArtifact.deleteMany({}), Organization.collection.deleteMany({})]);
  await User.collection.insertMany([
    { _id: new Types.ObjectId(AUTHOR), username: 'ada', name: 'Ada Lovelace' },
    { _id: new Types.ObjectId(BANNED), username: 'bob', name: 'Bob', isBanned: true },
  ]);
  await addOrg(ORG, 'acme');
});

describe('loadOfficialFeed', () => {
  it('lists official posts newest first, with who wrote them and where they live', async () => {
    await post('first', { description: 'The first one' });
    await post('second');
    expect(await loadOfficialFeed(' ACME ')).toMatchObject({
      slug: 'acme',
      organizationName: 'Acme',
      description: 'Notes from the team',
      page: 1,
      hasOlder: false,
      posts: [
        { title: 'second', authorName: 'Ada Lovelace', path: `/p/o/${ORG}/second` },
        { title: 'first', description: 'The first one' },
      ],
    });
  });

  it('shows only posts anyone can open, and never a page that is not official', async () => {
    await post('shown');
    await post('unlisted-in-search', { discoverable: false });
    await post('owner-only', { ownerOnly: true });
    await post('private', { visibility: 'private' });
    await post('team-only', { visibility: 'organization' });
    await post('gated', { accessGate: { kind: 'passphrase', passphraseHash: 'x' } });
    await post('deleted', { deletedAt: new Date() });
    await post('taken-down', { moderationStatus: 'taken_down' });
    await post('member-page', { publishedAs: undefined });
    await post('personal', { tier: 'user', scopeId: AUTHOR, publishedAs: undefined });
    await post('other-org', { scopeId: OTHER_ORG });
    expect(await titles()).toEqual(['unlisted-in-search', 'shown']);
  });

  it('leaves the author out when their account is not live', async () => {
    await post('hello', { ownerId: BANNED });
    expect((await loadOfficialFeed('acme'))?.posts[0]).toMatchObject({ title: 'hello', authorName: undefined });
  });

  it('pages through older posts and ends after the last one', async () => {
    for (let i = 1; i <= FEED_PAGE_SIZE + 1; i += 1) await post(`post-${i}`);
    const first = await loadOfficialFeed('acme');
    expect(first?.posts).toHaveLength(FEED_PAGE_SIZE);
    expect(first?.hasOlder).toBe(true);
    expect(await loadOfficialFeed('acme', 2)).toMatchObject({ page: 2, hasOlder: false, posts: [{ title: 'post-1' }] });
    expect(await loadOfficialFeed('acme', 3)).toBeNull();
  });

  it('has an empty feed for a verified organization with no posts', async () => {
    expect((await loadOfficialFeed('acme'))?.posts).toEqual([]);
  });

  it.each([
    ['official publishing is off', { 'officialPublishing.enabled': false }],
    ['the organization is deleted', { deletedAt: new Date() }],
    ['it is a personal organization', { personal: true }],
  ])('has no feed when %s', async (_label, change) => {
    await post('hello');
    await setOrg(change);
    expect(await loadOfficialFeed('acme')).toBeNull();
    expect(await listOfficialFeedEntries()).toEqual([]);
  });

  it('has no feed for an unknown or malformed address', async () => {
    expect(await loadOfficialFeed('nobody')).toBeNull();
    expect(await loadOfficialFeed('../acme')).toBeNull();
  });
});

describe('listOfficialFeedEntries', () => {
  it('lists feeds with something to read, dated by their newest post', async () => {
    await addOrg(OTHER_ORG, 'quiet');
    await post('old');
    const newest = await post('new');
    await post('hidden', { visibility: 'private' });
    await post('owner-only', { ownerOnly: true });
    expect(await listOfficialFeedEntries()).toEqual([{ path: '/o/acme', lastmod: newest.publishedAt }]);
  });
});
