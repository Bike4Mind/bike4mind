import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  Artifact,
  Session,
  artifactContentRepository,
  artifactRepository,
  artifactVersionRepository,
} from '@bike4mind/database';
import { artifactService } from '@bike4mind/services';
import { readDocuments } from '../dataSubject/subjectMatcher';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => ({ value: 'test', name: 'test' }) }) }));

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const OWNER = 'user-owner';
const tempSessionId = String(new mongoose.Types.ObjectId());

// Same adapters as POST/GET /api/artifacts (apps/client/pages/api/artifacts/index.ts).
/* eslint-disable @typescript-eslint/no-explicit-any -- the route passes the repositories the same way */
const db = {
  artifacts: artifactRepository as any,
  artifactContents: artifactContentRepository as any,
  artifactVersions: artifactVersionRepository as any,
};
/* eslint-enable @typescript-eslint/no-explicit-any */

const create = (title: string, sessionId?: string) =>
  artifactService.create(
    OWNER,
    { type: 'mermaid', title, content: 'graph TD; A-->B', sessionId } as Parameters<typeof artifactService.create>[1],
    { assertSourceRefsAccessible: async () => undefined, db }
  );

// This suite is about which rows the list returns, not their live or source state.
const rowStateStubs = {
  liveState: { listLivePublications: async () => [], findLiveStates: async () => new Map() },
  sources: {
    findSessionNames: async () => new Map<string, string | null>(),
    findProjectNames: async () => new Map<string, string | null>(),
  },
  library: {
    listLibrary: async () => ({ rows: [], total: 0 }),
    countArtifactsByType: async () => ({}),
  },
};

const listTitles = async (params: Record<string, unknown>) =>
  (
    await artifactService.list(OWNER, params as Parameters<typeof artifactService.list>[1], {
      db,
      ...rowStateStubs,
    })
  ).artifacts
    .map(a => a.title)
    .sort();

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
  await Artifact.init();
  await Session.collection.insertOne({
    _id: new mongoose.Types.ObjectId(tempSessionId),
    userId: OWNER,
    name: 'temp',
    retentionMode: 'temporary',
  });
  await create('temporary chart', tempSessionId);
  await create('normal chart');
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

describe('artifactService with a temporary session', () => {
  it('stores the temporary marker on create', async () => {
    expect((await Artifact.collection.findOne({ title: 'temporary chart' }))?.retentionMode).toBe('temporary');
    expect((await Artifact.collection.findOne({ title: 'normal chart' }))?.retentionMode).toBeUndefined();
  });

  it('leaves it out of the owner list and search', async () => {
    expect(await listTitles({})).toEqual(['normal chart']);
    expect(await listTitles({ search: 'chart' })).toEqual(['normal chart']);
  });

  it('still lists it inside its own chat', async () => {
    expect(await listTitles({ sessionId: tempSessionId })).toEqual(['temporary chart']);
  });

  it('is still read by data-subject export and erasure', async () => {
    const titles: string[] = [];
    for await (const row of readDocuments(Artifact.modelName, { userId: OWNER })) titles.push(String(row.title));
    expect(titles.sort()).toEqual(['normal chart', 'temporary chart']);
  });
});
