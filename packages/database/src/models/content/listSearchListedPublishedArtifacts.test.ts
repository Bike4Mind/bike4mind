import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { Organization } from '../infra/admin/OrganizationModel';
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
    expect(rows[0]).toMatchObject({ tier: 'user', scopeId: 'owner1', slug: 'ok', source: { kind: 'bundle' } });
    expect(rows[0].publicId).toMatch(/^pub-/);
    expect(rows[0].publishedAt).toBeInstanceOf(Date);
  });

  it('lists replies and files with their publicId and source kind', async () => {
    await make('reply', { source: { kind: 'reply', sessionId: 's1' } });
    await make('file', { source: { kind: 'fabfile', fabFileId: 'f1' } });

    const rows = await listSearchListedPublishedArtifacts();

    expect(rows.map(r => r.source.kind).sort()).toEqual(['fabfile', 'reply']);
    expect(rows.every(r => r.publicId.startsWith('pub-'))).toBe(true);
  });

  it('excludes everything that is not search-indexable', async () => {
    await make('ok');
    await make('private', { visibility: 'private' });
    await make('org', { visibility: 'organization' });
    await make('project', { visibility: 'project' });
    await make('gated', { accessGate: { kind: 'passphrase', passphraseHash: 'x' } });
    await make('owner-only', { ownerOnly: true });
    await make('not-discoverable', { discoverable: false });
    await make('default-discoverable', { discoverable: undefined });
    await make('deleted', { deletedAt: new Date() });
    await make('taken-down', { moderationStatus: 'taken_down' });

    expect(await slugs()).toEqual(['ok']);
  });

  it('lists an official post only while its org has official publishing on', async () => {
    const org = (enabled: boolean, over: Record<string, unknown> = {}) => {
      const _id = new mongoose.Types.ObjectId();
      return Organization.collection
        .insertOne({ _id, name: String(_id), userId: 'u', officialPublishing: { enabled }, deletedAt: null, ...over })
        .then(() => String(_id));
    };
    const official = (slug: string, scopeId: string) =>
      make(slug, { tier: 'organization', scopeId, publishedAs: 'organization' });
    await official('on', await org(true));
    await official('off', await org(false));
    await official('deleted-org', await org(true, { deletedAt: new Date() }));
    await official('personal-org', await org(true, { personal: true }));

    expect(await slugs()).toEqual(['on']);
  });

  it('respects the limit and returns the newest publish first, ignoring view-driven updatedAt', async () => {
    await make('old', { publishedAt: new Date('2026-01-01') });
    await make('mid', { publishedAt: new Date('2026-02-01') });
    await make('recent', { publishedAt: new Date('2026-03-01') });
    await PublishedArtifact.updateOne({ slug: 'old' }, { $inc: { viewCount: 1 } });

    expect(await slugs()).toEqual(['recent', 'mid', 'old']);
    expect(await slugs(2)).toEqual(['recent', 'mid']);
  });
});
