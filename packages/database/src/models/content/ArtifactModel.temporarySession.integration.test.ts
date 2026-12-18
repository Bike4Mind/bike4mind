import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { Session } from '../auth/SessionModel';
import { Artifact, artifactRepository } from './ArtifactModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await Artifact.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

const OWNER = 'user-owner';
const tempSessionId = new mongoose.Types.ObjectId();
const standardSessionId = new mongoose.Types.ObjectId();

const makeArtifact = (title: string, overrides: Record<string, unknown> = {}) =>
  Artifact.create({
    id: `artifact-${title}`,
    type: 'mermaid',
    title,
    userId: OWNER,
    permissions: { canRead: [], canWrite: [], canDelete: [] },
    contentId: new mongoose.Types.ObjectId(),
    contentHash: 'h',
    contentSize: 1,
    ...overrides,
  });

beforeEach(async () => {
  await Artifact.deleteMany({});
  await Session.collection.deleteMany({});
  // Raw inserts: only the retention mode matters here, not a valid notebook.
  await Session.collection.insertMany([
    { _id: tempSessionId, userId: OWNER, name: 'temp', retentionMode: 'temporary' },
    { _id: standardSessionId, userId: OWNER, name: 'normal' },
  ]);
  await makeArtifact('secret plan', { sessionId: String(tempSessionId), sourceQuestId: 'quest-1' });
  await makeArtifact('normal plan', { sessionId: String(standardSessionId) });
  await makeArtifact('loose plan');
});

const titles = (rows: Array<{ title: string }>) => rows.map(r => r.title).sort();
const raw = (title: string) => Artifact.collection.findOne({ title });

describe('Artifact retention for temporary sessions', () => {
  it('stamps only artifacts made in a temporary session', async () => {
    expect((await raw('secret plan'))?.retentionMode).toBe('temporary');
    expect((await raw('normal plan'))?.retentionMode).toBeUndefined();
    expect((await raw('loose plan'))?.retentionMode).toBeUndefined();
  });

  it('stamps an artifact whose temporary session is soft-deleted', async () => {
    await Session.collection.updateOne({ _id: tempSessionId }, { $set: { deletedAt: new Date() } });
    await makeArtifact('late', { sessionId: String(tempSessionId) });
    expect((await raw('late'))?.retentionMode).toBe('temporary');
  });

  it('stamps it even when the writer passes another retention mode', async () => {
    await makeArtifact('sneaky', { sessionId: String(tempSessionId), retentionMode: 'standard' });
    expect((await raw('sneaky'))?.retentionMode).toBe('temporary');
  });

  it('hides it from owner listings and searches', async () => {
    const expected = ['loose plan', 'normal plan'];
    expect(titles((await artifactRepository.listOwnedBeforeId(OWNER, { limit: 10 })).data)).toEqual(expected);
    expect(titles((await artifactRepository.searchOwnedBeforeId(OWNER, 'plan', { limit: 10 })).data)).toEqual(expected);
    expect(titles(await artifactRepository.findByUser(OWNER))).toEqual(expected);
    expect(titles(await artifactRepository.searchByText('plan', { userId: OWNER }))).toEqual(expected);
    expect(titles(await Artifact.find({ userId: OWNER, deletedAt: null }))).toEqual(expected);
    expect(await Artifact.find({ id: { $in: ['artifact-secret plan'] } })).toHaveLength(0);
    expect(await Artifact.find({ sessionId: { $exists: true } })).toHaveLength(1);
    expect(await Artifact.countDocuments({ userId: OWNER })).toBe(2);
    expect(await Artifact.aggregate([{ $match: { userId: OWNER } }])).toHaveLength(2);
    expect(await Artifact.aggregate([{ $match: { $text: { $search: 'plan' } } }])).toHaveLength(2);
  });

  it('still returns it inside its chat, its agent run, by id, or when asked for', async () => {
    expect(titles(await artifactRepository.findBySession(String(tempSessionId)))).toEqual(['secret plan']);
    expect(titles(await Artifact.find({ userId: OWNER, sessionId: String(tempSessionId) }))).toEqual(['secret plan']);
    expect((await Artifact.findOne({ id: 'artifact-secret plan' }))?.title).toBe('secret plan');
    expect((await Artifact.findById(String((await raw('secret plan'))?._id)))?.title).toBe('secret plan');
    expect(await artifactRepository.count({ sourceQuestId: 'quest-1', userId: OWNER })).toBe(1);
    expect(await Artifact.find({ userId: OWNER }).setOptions({ includeTemporary: true })).toHaveLength(3);
  });

  it('cannot be turned back into an ordinary artifact', async () => {
    await Artifact.updateOne({ id: 'artifact-secret plan' }, { $set: { retentionMode: 'standard' } });
    expect((await raw('secret plan'))?.retentionMode).toBe('temporary');
  });
});
