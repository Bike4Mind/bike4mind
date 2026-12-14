import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { Quest, questRepository } from './QuestModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await Quest.collection.deleteMany({});
});

const intent = {
  viewId: 'lab.bench',
  label: 'Bench',
  description: 'Run experiments',
  navigationType: 'action' as const,
  target: 'bench',
  reason: 'Open it',
};

describe('Quest navigationIntents', () => {
  it('keeps the workspace surface through a save and reload', async () => {
    const quest = await Quest.create({ sessionId: 'session-1', type: 'chat', timestamp: new Date() });
    await questRepository.update({ id: quest.id, navigationIntents: [{ ...intent, surface: 'lab' }] });

    const [stored] = (await questRepository.findById(quest.id))!.navigationIntents!;
    expect(stored).toMatchObject({ ...intent, surface: 'lab' });
  });

  it('reads an intent stored without a surface', async () => {
    const { insertedId } = await Quest.collection.insertOne({
      sessionId: 'session-1',
      type: 'chat',
      timestamp: new Date(),
      navigationIntents: [intent],
    });

    const [stored] = (await questRepository.findById(insertedId.toString()))!.navigationIntents!;
    expect(stored).toMatchObject(intent);
    expect(stored.surface).toBeUndefined();
  });
});
