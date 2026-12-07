import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { PublishedArtifact } from './PublishedArtifactModel';
import { listSearchListedPublishedArtifacts } from './listSearchListedPublishedArtifacts';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

let seq = 0;
const make = (slug: string, over: Record<string, unknown> = {}) => {
  seq += 1;
  return PublishedArtifact.create({
    publicId: `pub-${seq}`,
    tier: 'user',
    scopeId: 'owner1',
    slug,
    title: 'T',
    ownerId: 'owner1',
    visibility: 'public',
    discoverable: true,
    source: { kind: 'bundle' },
    ...over,
  });
};

const slugs = async (limit?: number) => (await listSearchListedPublishedArtifacts(limit)).map(a => a.slug);

describe('listSearchListedPublishedArtifacts', () => {
  it('lists a public, discoverable, ungated, live artifact', async () => {
    await make('ok');

    const rows = await listSearchListedPublishedArtifacts();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tier: 'user', scopeId: 'owner1', slug: 'ok' });
    expect(rows[0].updatedAt).toBeInstanceOf(Date);
  });

  it('excludes everything that is not search-indexable', async () => {
    await make('ok');
    await make('private', { visibility: 'private' });
    await make('org', { visibility: 'organization' });
    await make('project', { visibility: 'project' });
    await make('gated', { accessGate: { kind: 'passphrase', passphraseHash: 'x' } });
    await make('not-discoverable', { discoverable: false });
    await make('default-discoverable', { discoverable: undefined });
    await make('deleted', { deletedAt: new Date() });
    await make('taken-down', { moderationStatus: 'taken_down' });

    expect(await slugs()).toEqual(['ok']);
  });

  it('respects the limit and returns the newest first', async () => {
    const old = await make('old');
    const mid = await make('mid');
    const recent = await make('recent');
    await PublishedArtifact.collection.updateOne({ _id: old._id }, { $set: { updatedAt: new Date('2026-01-01') } });
    await PublishedArtifact.collection.updateOne({ _id: mid._id }, { $set: { updatedAt: new Date('2026-02-01') } });
    await PublishedArtifact.collection.updateOne({ _id: recent._id }, { $set: { updatedAt: new Date('2026-03-01') } });

    expect(await slugs()).toEqual(['recent', 'mid', 'old']);
    expect(await slugs(2)).toEqual(['recent', 'mid']);
  });
});
