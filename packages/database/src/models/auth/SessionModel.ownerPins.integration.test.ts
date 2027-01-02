import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { Session, sessionRepository } from './SessionModel';

const OLD = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const NEW = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const OTHER = 'cccccccccccccccccccccccc';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

afterEach(async () => {
  await Session.collection.deleteMany({});
});

const owner = { id: new mongoose.Types.ObjectId().toString(), groups: [] };

const create = async (knowledgeIds: string[], ownerPinnedFileIds?: string[]) =>
  (
    await Session.create({
      name: 'n',
      userId: owner.id,
      lastUpdated: new Date(),
      firstCreated: new Date(),
      knowledgeIds,
      ownerPinnedFileIds,
    })
  ).id as string;

const stored = async (id: string) => {
  const doc = (await Session.findById(id))!.toObject();
  return { knowledgeIds: [...(doc.knowledgeIds ?? [])], marks: doc.ownerPinnedFileIds };
};

describe('SessionRepository owner pin records', () => {
  it('stores no field on a notebook without marks', async () => {
    const id = await create([OLD]);
    expect((await stored(id)).marks).toBeUndefined();
  });

  it('records lowercased ids with the add, and removes both arrays together', async () => {
    const id = await create([]);
    await sessionRepository.addKnowledgeIdsWithUpdateAccess(owner, { id }, [OLD.toUpperCase()], {
      ownerPinnedFileIds: [OLD.toUpperCase()],
    });
    expect((await stored(id)).marks).toEqual([OLD]);

    await sessionRepository.removeKnowledgeIdsWithUpdateAccess(owner, { id }, [OLD.toUpperCase()]);
    expect(await stored(id)).toEqual({ knowledgeIds: [], marks: [] });
  });

  it('never writes the marks from an update payload', async () => {
    const id = await create([OLD]);
    await sessionRepository.update({ id, ownerPinnedFileIds: [OLD] });
    await sessionRepository.updateWithUpdateAccess(owner, { id, ownerPinnedFileIds: [OLD] });
    expect((await stored(id)).marks).toBeUndefined();
  });

  it('keeps the marks of the ids a replaced list still names, in either hex case', async () => {
    const id = await create([OLD, OTHER], [OLD, OTHER]);
    await sessionRepository.update({ id, knowledgeIds: [OLD.toUpperCase()] });
    expect((await stored(id)).marks).toEqual([OLD]);
  });

  it.each([
    ['pullKnowledgeIds', () => sessionRepository.pullKnowledgeIds([OLD])],
    ['pullKnowledgeIdsFromSession', (id: string) => sessionRepository.pullKnowledgeIdsFromSession(id, [OLD])],
    ['pullKnowledgeIdsForUsers', () => sessionRepository.pullKnowledgeIdsForUsers([owner.id], [OLD])],
  ])('%s removes the mark with the file', async (_name, pull) => {
    const id = await create([OLD, OTHER], [OLD, OTHER]);
    await pull(id);
    expect(await stored(id)).toEqual({ knowledgeIds: [OTHER], marks: [OTHER] });
  });

  it('carries a mark to the replacing copy', async () => {
    const id = await create([OLD], [OLD]);
    await sessionRepository.addReplacementKnowledgeId(id, OLD, NEW);
    expect(await stored(id)).toEqual({ knowledgeIds: [OLD, NEW], marks: [OLD, NEW] });
  });

  it('attaches the replacing copy of an unmarked file without marking it', async () => {
    const id = await create([OLD, OTHER], [OTHER]);
    await sessionRepository.addReplacementKnowledgeId(id, OLD, NEW);
    expect(await stored(id)).toEqual({ knowledgeIds: [OLD, OTHER, NEW], marks: [OTHER] });
  });
});
