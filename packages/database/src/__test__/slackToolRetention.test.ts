import { describe, it, expect } from 'vitest';
import mongoose from 'mongoose';
import { SLACK_ASSISTANT_READ_TOOL_NAMES } from '@bike4mind/common';
import { Quest, questRepository } from '../models/content/QuestModel';
import AgentExecutionModel, { agentExecutionRepository } from '../models/billing/AgentExecutionModel';
import { setupMongoTest } from './utils';

// The real registry, not a stub: this is the guard that Slack content never lands in a stored
// chat turn or agent run. turnScopedToolRetention.test.ts covers every save path with a probe tool.
const SLACK_CONTENT = 'a private Slack message: the launch moves to Friday';

describe('Slack tool output is never stored', () => {
  setupMongoTest();

  it.each(SLACK_ASSISTANT_READ_TOOL_NAMES)('redacts %s output and errors on a saved chat turn', async name => {
    const quest = await Quest.create({
      sessionId: 's1',
      type: 'message',
      prompt: 'what did they say?',
      replies: [],
      timestamp: new Date(),
    });
    await questRepository.update({
      id: quest.id,
      promptMeta: {
        session: { id: 's1', userId: 'u1' },
        functionCalls: [
          { id: 'c1', name, parameters: {}, returnValue: SLACK_CONTENT },
          { id: 'c2', name, parameters: {}, error: SLACK_CONTENT },
        ],
      },
    });
    const stored = JSON.stringify(await Quest.collection.findOne({ _id: new mongoose.Types.ObjectId(quest.id) }));
    expect(stored).not.toContain(SLACK_CONTENT);
    expect(stored).toContain(`[The output of ${name} is used for one turn only and was not saved.`);
  });

  it('redacts search_messages output from an agent run checkpoint', async () => {
    const execution = await agentExecutionRepository.create({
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
    await agentExecutionRepository.updateCheckpoint(execution.id, {
      iteration: 1,
      steps: [
        { type: 'action', content: 'search_messages', metadata: { toolName: 'search_messages', timestamp: 1 } },
        { type: 'observation', content: SLACK_CONTENT, metadata: { toolName: 'search_messages', timestamp: 2 } },
      ],
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-1', name: 'search_messages', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: SLACK_CONTENT }] },
      ],
    });
    const stored = JSON.stringify(
      await AgentExecutionModel.collection.findOne({ _id: new mongoose.Types.ObjectId(execution.id) })
    );
    expect(stored).not.toContain(SLACK_CONTENT);
    expect(stored).toContain('[The output of search_messages is used for one turn only and was not saved.');
  });
});
