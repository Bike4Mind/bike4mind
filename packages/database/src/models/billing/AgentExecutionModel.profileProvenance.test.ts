import { afterEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import AgentExecutionModel, { agentExecutionRepository, type IAgentExecution } from './AgentExecutionModel';
import { setupMongoTest } from '../../__test__/utils';

describe('agent execution profile provenance', () => {
  setupMongoTest();
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function createExecution(over: Partial<IAgentExecution> = {}) {
    return agentExecutionRepository.create({
      userId: new mongoose.Types.ObjectId().toString(),
      sessionId: new mongoose.Types.ObjectId().toString(),
      questId: new mongoose.Types.ObjectId().toString(),
      query: 'test query',
      model: 'test-model',
      status: 'pending',
      approvedTools: [],
      deniedTools: [],
      iterationBilling: [],
      totalCreditsUsed: 0,
      lambdaInvocationCount: 1,
      childExecutionIds: [],
      ...over,
    });
  }

  it('round-trips the client and impersonation mark, and leaves both absent when unknown', async () => {
    const known = await createExecution({ client: 'desktop', impersonated: true });
    expect(await agentExecutionRepository.findById(known.id)).toMatchObject({ client: 'desktop', impersonated: true });

    const unknown = await agentExecutionRepository.findById((await createExecution()).id);
    expect(unknown?.client).toBeUndefined();
    expect(unknown?.impersonated).toBeUndefined();
  });

  it('leaves legacy provenance unknown rather than defaulting to unpinned', async () => {
    const execution = await createExecution();
    await agentExecutionRepository.persistProfileDeniedTools(execution.id, ['coordinate_task']);

    const loaded = await agentExecutionRepository.findById(execution.id);

    expect(loaded?.profileIsPinned).toBeUndefined();
    expect(loaded?.profileDeniedTools).toEqual(['coordinate_task']);
  });

  it('round-trips the resolved confidence gate settings and leaves legacy rows without them', async () => {
    const legacy = await createExecution();
    expect((await agentExecutionRepository.findById(legacy.id))?.confidenceGate).toBeUndefined();

    const execution = await createExecution();
    await agentExecutionRepository.persistConfidenceGate(execution.id, {
      threshold: 0,
      mode: 'answer',
      selfReport: false,
    });

    const loaded = await agentExecutionRepository.findById(execution.id);
    expect(loaded?.confidenceGate).toEqual({ threshold: 0, mode: 'answer', selfReport: false });
  });

  it.each([true, false])('persists profileIsPinned=%s together with its denials', async profileIsPinned => {
    const execution = await createExecution();
    const update = vi.spyOn(AgentExecutionModel, 'updateOne');
    await agentExecutionRepository.persistProfileDeniedTools(execution.id, ['coordinate_task'], profileIsPinned);

    const loaded = await agentExecutionRepository.findById(execution.id);

    expect(loaded?.profileIsPinned).toBe(profileIsPinned);
    expect(loaded?.profileDeniedTools).toEqual(['coordinate_task']);
    expect(update).toHaveBeenCalledExactlyOnceWith(
      { _id: execution.id },
      { $set: { profileDeniedTools: ['coordinate_task'], profileIsPinned } }
    );
  });
});
