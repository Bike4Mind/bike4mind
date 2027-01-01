import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../__test__/createMongoServer';
import { Quest, questRepository } from './QuestModel';

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await createMongoServer();
  await mongoose.connect(mongod.getUri());
  await Quest.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

beforeEach(async () => {
  await Quest.collection.deleteMany({});
});

const turn = (fields: Record<string, unknown>) =>
  Quest.create({ sessionId: 's1', type: 'message', prompt: 'p', timestamp: new Date(), fabFileIds: ['f1'], ...fields });

const named = (ids = ['f1', 'f2']) => questRepository.existsFileFromOtherSender('s1', ids, 'owner');

describe('existsFileFromOtherSender', () => {
  it.each([
    ['another sender', { attachmentsSentBy: 'editor' }, true],
    ['no sender', {}, true],
    ['the same sender', { attachmentsSentBy: 'owner' }, false],
    ['another session', { sessionId: 's2' }, false],
    ['a file not asked about', { fabFileIds: ['f3'] }, false],
    ['a deleted turn', { deletedAt: new Date() }, true],
  ])('matches a turn with %s: %s', async (_name, fields, expected) => {
    await turn(fields);

    expect(await named()).toBe(expected);
  });

  it('is served by a sessionId index', async () => {
    const plan = await Quest.find({ sessionId: 's1', fabFileIds: { $in: ['f1'] }, attachmentsSentBy: { $ne: 'owner' } })
      .setOptions({ includeDeleted: true })
      .explain('queryPlanner');

    const winning = JSON.stringify(
      (plan as unknown as { queryPlanner: { winningPlan: unknown } }).queryPlanner.winningPlan
    );
    expect(winning).toContain('IXSCAN');
    expect(winning).toMatch(/"indexName":"sessionId_/);
  });
});
