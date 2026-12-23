import { describe, it, expect, vi } from 'vitest';
import mongoose from 'mongoose';

// A registry with one turn-scoped tool, read by the model plugins when the models load below.
vi.mock('@bike4mind/common', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/common')>()),
  TOOL_OUTPUT_RETENTION: { probe_reader: 'turn' },
}));

const { Quest, questRepository } = await import('../models/content/QuestModel');
const { default: AgentExecutionModel, agentExecutionRepository } =
  await import('../models/billing/AgentExecutionModel');
const { setupMongoTest } = await import('./utils');

const RAW = 'raw probe output: the quarterly numbers are 42';
const KEPT = 'web search output that may be kept';
const PLACEHOLDER = '[The output of probe_reader is used for one turn only and was not saved.';

async function storedQuest(id: string): Promise<string> {
  return JSON.stringify(await Quest.collection.findOne({ _id: new mongoose.Types.ObjectId(id) }));
}

async function storedExecution(id: string): Promise<string> {
  return JSON.stringify(await AgentExecutionModel.collection.findOne({ _id: new mongoose.Types.ObjectId(id) }));
}

function expectRedacted(stored: string): void {
  expect(stored).not.toContain(RAW);
  expect(stored).toContain(PLACEHOLDER);
}

const functionCalls = [
  { id: 'call-1', name: 'probe_reader', parameters: { url: 'x' }, returnValue: RAW },
  { id: 'call-2', name: 'web_search', parameters: { q: 'y' }, returnValue: KEPT },
];

const questBase = { sessionId: 's1', type: 'message', prompt: 'what does it say?', replies: [], timestamp: new Date() };
const session = { id: 's1', userId: 'u1' };

async function createQuest() {
  return Quest.create(questBase);
}

describe('turn-scoped tool output never reaches a stored quest', () => {
  setupMongoTest();

  it('redacts it on the repository update a chat turn saves through, and keeps other tools', async () => {
    const quest = await createQuest();
    await questRepository.update({ id: quest.id, promptMeta: { session, functionCalls } });
    const stored = await storedQuest(quest.id);
    expectRedacted(stored);
    expect(stored).toContain(KEPT);
  });

  it('redacts it on the mid-turn heartbeat save', async () => {
    const quest = await createQuest();
    await questRepository.updateIfUnfinished({
      id: quest.id,
      status: 'running',
      promptMeta: { session, functionCalls },
    });
    expectRedacted(await storedQuest(quest.id));
  });

  it('redacts it on a dotted $set and a $push of one call', async () => {
    const quest = await createQuest();
    await Quest.updateOne({ _id: quest._id }, { $set: { 'promptMeta.functionCalls': functionCalls } });
    expectRedacted(await storedQuest(quest.id));

    const other = await createQuest();
    await Quest.updateOne({ _id: other._id }, { $push: { 'promptMeta.functionCalls': functionCalls[0] } });
    expectRedacted(await storedQuest(other.id));
  });

  it('redacts it on $addToSet and on a whole-document replace', async () => {
    const quest = await createQuest();
    await Quest.updateOne({ _id: quest._id }, { $addToSet: { 'promptMeta.functionCalls': functionCalls[0] } });
    expectRedacted(await storedQuest(quest.id));

    const other = await createQuest();
    await Quest.replaceOne({ _id: other._id }, { ...questBase, promptMeta: { session, functionCalls } });
    expectRedacted(await storedQuest(other.id));
  });

  it('redacts it when a quest is created with tool calls already on it', async () => {
    const quest = await Quest.create({ ...questBase, promptMeta: { session, functionCalls } });
    expectRedacted(await storedQuest(quest.id));
  });

  it('leaves the caller copy untouched', async () => {
    const quest = await createQuest();
    const calls = functionCalls.map(call => ({ ...call }));
    await questRepository.update({ id: quest.id, promptMeta: { session, functionCalls: calls } });
    expect(calls[0].returnValue).toBe(RAW);
  });
});

function checkpoint() {
  return {
    iteration: 1,
    steps: [
      { type: 'action', content: 'probe_reader', metadata: { toolName: 'probe_reader', timestamp: 1 } },
      { type: 'observation', content: RAW, metadata: { toolName: 'probe_reader', timestamp: 2 } },
      { type: 'observation', content: KEPT, metadata: { toolName: 'web_search', timestamp: 3 } },
    ],
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-1', name: 'probe_reader', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: RAW }] },
      { role: 'assistant', content: '', tool_calls: [{ id: 'oa-1', function: { name: 'probe_reader' } }] },
      { role: 'tool', tool_call_id: 'oa-1', content: RAW },
      // A provider shape the id match does not know: caught by the exact-output fallback.
      { role: 'model', parts: [{ functionResponse: { name: 'probe_reader', response: { content: RAW } } }] },
      { role: 'tool', tool_call_id: 'oa-2', content: KEPT },
    ],
  };
}

async function createExecution() {
  return agentExecutionRepository.create({
    userId: new mongoose.Types.ObjectId().toString(),
    sessionId: new mongoose.Types.ObjectId().toString(),
    questId: new mongoose.Types.ObjectId().toString(),
    query: 'q',
    model: 'm',
    status: 'running',
    approvedTools: [],
    deniedTools: [],
    iterationBilling: [],
    totalCreditsUsed: 0,
    lambdaInvocationCount: 1,
    childExecutionIds: [],
  });
}

describe('turn-scoped tool output never reaches a stored agent run', () => {
  setupMongoTest();

  it('redacts the continuation checkpoint in every provider message shape, keeping other tools', async () => {
    const execution = await createExecution();
    await agentExecutionRepository.updateCheckpoint(execution.id, checkpoint());
    const stored = await storedExecution(execution.id);
    expectRedacted(stored);
    expect(stored).toContain(KEPT);
  });

  it('redacts the timeout-handoff checkpoint', async () => {
    const execution = await createExecution();
    await agentExecutionRepository.updateCheckpointAndStatus(execution.id, checkpoint(), 'continuing');
    expectRedacted(await storedExecution(execution.id));
  });

  it('redacts the in-flight step stream', async () => {
    const execution = await createExecution();
    await agentExecutionRepository.updateInflightSteps(execution.id, checkpoint().steps);
    expectRedacted(await storedExecution(execution.id));
  });

  it('redacts the final result', async () => {
    const execution = await createExecution();
    await agentExecutionRepository.markComplete(execution.id, { answer: 'done', steps: checkpoint().steps });
    expectRedacted(await storedExecution(execution.id));
  });

  it('redacts a writer that sets the messages path directly', async () => {
    const execution = await createExecution();
    await AgentExecutionModel.updateOne({ _id: execution.id }, { 'checkpoint.messages': checkpoint().messages });
    const stored = await storedExecution(execution.id);
    expect(stored).toContain(PLACEHOLDER);
    // Without the steps beside it, only the id-matched shapes are caught.
    expect(stored).not.toContain(`"tool_use_id":"tu-1","content":"${RAW}"`);
  });
});
