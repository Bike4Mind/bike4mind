import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { PublishedArtifact } from './PublishedArtifactModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await PublishedArtifact.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  await PublishedArtifact.deleteMany({});
});

const base = {
  tier: 'user',
  scopeId: 'scope1',
  title: 'T',
  ownerId: 'owner1',
  sha256Index: 'a'.repeat(64),
};

// The single-page GET reports source.artifactType (publishedPageResource.ts), so it must survive every write path.
describe('PublishedArtifact source.artifactType', () => {
  it('survives create', async () => {
    await PublishedArtifact.create({
      ...base,
      publicId: 'pub-1',
      slug: 'one',
      source: { kind: 'bundle', artifactId: 'a1', artifactType: 'react' },
    });
    const doc = await PublishedArtifact.findOne({ publicId: 'pub-1' }).lean();
    expect(doc?.source).toMatchObject({ kind: 'bundle', artifactId: 'a1', artifactType: 'react' });
  });

  it('survives an upsert and a $set', async () => {
    await PublishedArtifact.updateOne(
      { publicId: 'pub-2' },
      { $set: { ...base, slug: 'two', source: { kind: 'bundle', artifactId: 'a2', artifactType: 'html' } } },
      { upsert: true }
    );
    expect((await PublishedArtifact.findOne({ publicId: 'pub-2' }).lean())?.source).toMatchObject({
      artifactType: 'html',
    });
    await PublishedArtifact.updateOne(
      { publicId: 'pub-2' },
      { $set: { source: { kind: 'bundle', artifactId: 'a2', artifactType: 'svg' } } }
    );
    expect((await PublishedArtifact.findOne({ publicId: 'pub-2' }).lean())?.source).toMatchObject({
      artifactType: 'svg',
    });
  });
});
