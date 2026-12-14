import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../__test__/createMongoServer';
import { Quest, questRepository } from './QuestModel';

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await createMongoServer();
  await mongoose.connect(mongod.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

describe('getMostRecentChatHistory', () => {
  it('returns generationJobs so the recent-images note can see job-made images', async () => {
    const sessionId = new mongoose.Types.ObjectId().toString();
    await Quest.collection.insertOne({
      sessionId,
      userId: 'u1',
      timestamp: new Date(),
      prompts: ['draw a cat'],
      generationJobs: [{ id: 'job-1', kind: 'image' }],
    });

    const [item] = await questRepository.getMostRecentChatHistory(sessionId, 10);

    expect(item.generationJobs).toEqual([{ id: 'job-1', kind: 'image' }]);
  });

  it('returns updatedAt so history can tell a live turn from a dead one', async () => {
    const sessionId = new mongoose.Types.ObjectId().toString();
    const updatedAt = new Date('2026-01-01T00:00:00Z');
    await Quest.collection.insertOne({ sessionId, userId: 'u1', timestamp: new Date(), status: 'running', updatedAt });

    const [item] = await questRepository.getMostRecentChatHistory(sessionId, 10);

    expect(item.updatedAt).toEqual(updatedAt);
  });

  it('bounds a full page and count to the current turn with an ID tie-breaker', async () => {
    const sessionId = new mongoose.Types.ObjectId().toString();
    const timestamp = new Date('2026-01-01T00:00:00Z');
    const olderTimestamp = new Date(timestamp.getTime() - 1);
    const laterTimestamp = new Date(timestamp.getTime() + 1);
    const userId = 'u1';
    const earlierId = new mongoose.Types.ObjectId('000000000000000000000001');
    const currentId = new mongoose.Types.ObjectId('000000000000000000000002');
    const laterId = new mongoose.Types.ObjectId('000000000000000000000003');
    await Quest.collection.insertMany([
      { _id: laterId, sessionId, userId, timestamp, status: 'done' },
      { sessionId, userId, timestamp: laterTimestamp, status: 'done' },
      { sessionId, userId, timestamp: new Date(laterTimestamp.getTime() + 1), status: 'done' },
      { _id: currentId, sessionId, userId, timestamp, status: 'running' },
      { _id: earlierId, sessionId, userId, timestamp, status: 'done' },
      { sessionId, userId, timestamp: olderTimestamp, status: 'done' },
    ]);

    const cursor = { id: currentId.toString(), timestamp };
    const latestPage = await questRepository.getMostRecentChatHistory(sessionId, 2);
    expect(latestPage.map(item => item.id)).not.toContain(cursor.id);

    const boundedPage = await questRepository.getMostRecentChatHistory(sessionId, 2, cursor);
    expect(boundedPage.map(item => item.id)).toEqual([currentId.toString(), earlierId.toString()]);
    expect(await questRepository.countBySessionId(sessionId, cursor)).toBe(2);

    await Quest.collection.updateOne({ _id: currentId }, { $set: { deletedAt: new Date() } });
    const pageAfterDeletion = await questRepository.getMostRecentChatHistory(sessionId, 2, cursor);
    expect(pageAfterDeletion.map(item => item.timestamp)).toEqual([timestamp, olderTimestamp]);
    expect(pageAfterDeletion[0]?.id).toBe(earlierId.toString());
    expect(await questRepository.countBySessionId(sessionId, cursor)).toBe(2);
  });
});
