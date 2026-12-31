import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import {
  Artifact,
  artifactContentRepository,
  artifactRepository,
  artifactVersionRepository,
  Session,
} from '@bike4mind/database';
import { ArtifactContent } from '@bike4mind/database/models/content/ArtifactContentModel';
import { b4mTools } from '@bike4mind/services/llm/tools';

vi.mock('../publish/thumbnailUrl', () => ({ signOwnerThumbnailUrl: vi.fn(async () => null) }));

import { artifactSourceReader } from './artifactListReaders';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

/**
 * The chat artifact tools against a real database, wired the way questProcessor wires them: the
 * database repositories plus the library's source reader. Proves the text search, the owner-only
 * list, the viewer's read rule for shared and private rows, and the notebook name all hold on real
 * queries rather than on the in-memory stand-in the services unit tests use.
 */

const ME = new mongoose.Types.ObjectId().toString();
const TEAMMATE = new mongoose.Types.ObjectId().toString();

let mongoServer: MongoMemoryServer;
let notebookId: string;

const db = () =>
  ({
    artifacts: artifactRepository,
    artifactContents: artifactContentRepository,
    artifactVersions: artifactVersionRepository,
    artifactSources: artifactSourceReader,
  }) as never;

const NOT_FOUND = /^No artifact with that id or identifier is visible to you/;

/** The tools as chat builds them, for `userId`. */
const call = (name: 'list_artifacts' | 'get_artifact', userId: string, input: Record<string, unknown>) =>
  b4mTools[name].implementation({ userId, db: db() } as never).toolFn(input) as Promise<string>;
const runListArtifacts = (ctx: { userId: string }, input: Record<string, unknown>) =>
  call('list_artifacts', ctx.userId, input);
const runGetArtifact = (ctx: { userId: string }, input: Record<string, unknown>) =>
  call('get_artifact', ctx.userId, input);

async function seed(id: string, over: Record<string, unknown>, body: string) {
  await Artifact.collection.insertOne({
    _id: new mongoose.Types.ObjectId(),
    id,
    type: 'html',
    description: '',
    version: 1,
    status: 'draft',
    visibility: 'private',
    permissions: { canRead: [], canWrite: [], canDelete: [], isPublic: false },
    tags: [],
    contentHash: 'h',
    contentSize: body.length,
    deletedAt: null,
    createdAt: new Date('2027-01-01'),
    updatedAt: new Date('2027-01-01'),
    ...over,
  });
  await ArtifactContent.collection.insertOne({
    _id: new mongoose.Types.ObjectId(),
    artifactId: id,
    version: 1,
    content: body,
    contentHash: 'h',
    contentSize: body.length,
    createdAt: new Date('2027-01-01'),
    updatedAt: new Date('2027-01-01'),
  });
}

beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
  await Artifact.createIndexes();
  const notebook = await Session.collection.insertOne({ name: 'Strategy notebook', userId: ME, users: [] });
  notebookId = notebook.insertedId.toString();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

afterEach(async () => {
  await Promise.all([Artifact.deleteMany({}), ArtifactContent.deleteMany({})]);
});

describe('chat artifact tools on a real database', () => {
  it('lists and reads my artifact by title, with its notebook', async () => {
    await seed(
      'plan-2027',
      { userId: ME, title: '2027 business plan', sessionId: notebookId, updatedAt: new Date('2027-03-01') },
      '# 2027 business plan\nRevenue target: 4M.'
    );
    await seed('other', { userId: ME, title: 'Grocery list' }, 'eggs');

    const listed = await runListArtifacts({ userId: ME, db: db() }, { q: 'business plan' });
    console.log('list_artifacts ->', listed);
    expect(listed).toContain('"id":"plan-2027"');
    expect(listed).toContain('"untrusted_source_name":"Strategy notebook"');
    expect(listed).not.toContain('"id":"other"');

    const read = await runGetArtifact({ userId: ME, db: db() }, { artifact_id: 'plan-2027' });
    console.log('get_artifact ->', read);
    expect(read).toContain('Revenue target: 4M.');
    expect(read).toContain('"access":"owner"');
  });

  it("reads a shared artifact, refuses someone else's private one, and lists only mine", async () => {
    await seed(
      'shared-roadmap',
      {
        userId: TEAMMATE,
        title: 'Shared roadmap',
        permissions: { canRead: [ME], canWrite: [], canDelete: [], isPublic: false },
      },
      'Q1: ship.'
    );
    await seed('their-private', { userId: TEAMMATE, title: 'Private diary' }, 'secret');

    expect(await runGetArtifact({ userId: ME, db: db() }, { artifact_id: 'shared-roadmap' })).toContain(
      '"access":"shared"'
    );
    const refused = await runGetArtifact({ userId: ME, db: db() }, { artifact_id: 'their-private' });
    expect(refused).toMatch(NOT_FOUND);
    expect(refused).not.toContain('secret');
    expect(await runListArtifacts({ userId: ME, db: db() }, {})).toBe('You have no artifacts yet.');
  });
});
