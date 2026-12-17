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

const seed = () => Quest.create({ sessionId: 'session-1', type: 'chat', timestamp: new Date() });

describe('Quest researchModeResults', () => {
  it('persists each result model, label and settings through an update', async () => {
    const quest = await seed();
    const parameters = { temperature: 0.2, maxTokens: 800, topP: 0.9, presencePenalty: 0.1, frequencyPenalty: 0.3 };

    await questRepository.update({
      id: quest.id,
      researchModeResults: [
        {
          configurationId: 'cfg-1',
          model: 'model-a',
          label: 'Careful',
          parameters,
          success: true,
          response: 'Answer',
          completionInfo: { inputTokens: 10, outputTokens: 20 },
        },
        { configurationId: 'cfg-2', model: 'model-b', success: false, error: 'Timeout' },
      ],
    });

    const [first, second] = (await questRepository.findById(quest.id))!.researchModeResults!;
    expect(first).toMatchObject({
      configurationId: 'cfg-1',
      model: 'model-a',
      label: 'Careful',
      parameters,
      success: true,
    });
    expect(second).toMatchObject({ configurationId: 'cfg-2', model: 'model-b', success: false });
    expect(second.label).toBeUndefined();
    const [, storedSecond] = (await Quest.collection.findOne({ _id: quest._id }))!.researchModeResults;
    expect(storedSecond).not.toHaveProperty('parameters');
  });

  it('does not store the server-only run model or streamed size', async () => {
    const quest = await seed();

    await questRepository.update({
      id: quest.id,
      researchModeResults: [
        { configurationId: 'cfg-1', model: 'model-a', success: true, runModel: 'cheap', streamedChars: 5 } as never,
      ],
    });

    const [stored] = (await Quest.collection.findOne({ _id: quest._id }))!.researchModeResults;
    expect(stored.model).toBe('model-a');
    expect(stored).not.toHaveProperty('runModel');
    expect(stored).not.toHaveProperty('streamedChars');
  });

  it('still loads a result saved before model and label were stored', async () => {
    const quest = await seed();
    await Quest.collection.updateOne(
      { _id: quest._id },
      { $set: { researchModeResults: [{ configurationId: 'legacy', success: true, response: 'Old answer' }] } }
    );

    const [legacy] = (await questRepository.findById(quest.id))!.researchModeResults!;
    expect(legacy).toMatchObject({ configurationId: 'legacy', success: true, response: 'Old answer' });
    expect(legacy.model).toBeUndefined();
    expect(legacy.label).toBeUndefined();
    expect(legacy.parameters).toBeUndefined();
  });
});
