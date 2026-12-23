import { describe, it, expect, afterEach, beforeAll, afterAll, vi } from 'vitest';
vi.mock('@bike4mind/server-utils/utils/thinkingVisibility', () => ({
  resolveThinkingVisibility: vi.fn(async () => 'raw'),
}));
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { nextIterationCredits, type IMessage, type ModelInfo } from '@bike4mind/common';
import type { CompletionInfo, ICompletionOptions } from '@bike4mind/llm-adapters';
// createMongoServer is not exported from the package barrel / dist; deep-import the source.
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

// A loop run's creditCap through the real executor over Mongo, with only the edges stubbed and credits
// not enforced: the cap alone must stop the run before an iteration that would cross it.

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const h = vi.hoisted(() => ({
  deductCredits: vi.fn(async (_charge: { credits: number }) => undefined),
  complete: vi.fn(),
  usage: { inputTokens: 1000, outputTokens: 500 },
  /** Every provider call asks for a tool, so an agent runs until something stops it. */
  keepsWorking: false,
  model: {
    id: 'test-model',
    type: 'text',
    name: 'Test',
    backend: 'anthropic',
    contextWindow: 200_000,
    max_tokens: 4096,
    pricing: { 1_000_000: { input: 0.003, output: 0.015 } },
  },
}));

vi.mock('sst', () => ({
  Resource: new Proxy({} as Record<string, unknown>, {
    get: () => new Proxy({}, { get: (_, key) => (key === 'then' ? undefined : `mock-${String(key)}`) }),
  }),
}));

vi.mock('@aws-sdk/client-apigatewaymanagementapi', () => ({
  ApiGatewayManagementApiClient: class {
    send() {
      return Promise.resolve({});
    }
  },
  PostToConnectionCommand: class {
    constructor(public input: unknown) {}
  },
}));

vi.mock('@bike4mind/server-utils/utils/persistRunAsQuest', () => ({
  persistRunAsQuest: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/server-utils/utils/publishMementoCompletion', () => ({
  resolveAndPublishMementoCompletion: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: vi.fn().mockReturnValue({}),
  getGeneratedImageStorage: vi.fn().mockReturnValue({}),
}));

vi.mock('@bike4mind/llm-adapters', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/llm-adapters')>('@bike4mind/llm-adapters');
  return {
    ...actual,
    getAvailableModels: vi.fn().mockResolvedValue([h.model]),
    getLlmByModel: () => ({
      currentModel: 'test-model',
      getModelInfo: async () => [],
      pushToolMessages: () => undefined,
      complete: async (
        _model: string,
        _messages: IMessage[],
        _options: Partial<ICompletionOptions>,
        callback: (text: (string | null | undefined)[], info?: CompletionInfo) => Promise<void>
      ) => {
        h.complete();
        if (!h.keepsWorking) {
          await callback(['Done'], { ...h.usage, toolsUsed: [] });
          return;
        }
        // Long enough for the previous step's cap check, which the agent does not wait for, to finish first.
        await new Promise(resolve => setTimeout(resolve, 100));
        if (_options.abortSignal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        const id = `call-${h.complete.mock.calls.length}`;
        await callback(['Working'], { ...h.usage, toolsUsed: [{ id, name: 'look_up', arguments: '{}' }] });
      },
    }),
  };
});

vi.mock('@bike4mind/services', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
  return {
    ...actual,
    apiKeyService: { ...actual.apiKeyService, getEffectiveLLMApiKeys: vi.fn().mockResolvedValue({}) },
    creditService: { ...actual.creditService, deductCreditsWithOrgSupport: h.deductCredits },
  };
});

vi.mock('@bike4mind/services/llm', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/services/llm')>('@bike4mind/services/llm');
  return { ...actual, resolveToolAvailability: vi.fn().mockResolvedValue({}), buildSharedTools: () => [] };
});

vi.mock('@bike4mind/database', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/database')>('@bike4mind/database');
  return { ...actual, connectDB: vi.fn().mockResolvedValue(undefined) };
});

const lambdaContext = { getRemainingTimeInMillis: () => 600_000 } as never;

let server: MongoMemoryServer;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  // The seeded user has no paid plan and test-model is not on the free-tier allowlist.
  const { AdminSettings } = await import('@bike4mind/database');
  await AdminSettings.create({ settingName: 'freeTierModelGateEnabled', settingValue: 'false' });
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

async function seedOwner() {
  const { User, Session } = await import('@bike4mind/database');
  const userId = new mongoose.Types.ObjectId();
  const sessionId = new mongoose.Types.ObjectId();
  await User.collection.insertOne({
    _id: userId,
    username: `cap-${userId}`,
    email: `${userId}@e2e.test`,
    currentCredits: 1e6,
  });
  await Session.collection.insertOne({ _id: sessionId, userId: userId.toString(), name: 'Capped run' });
  return { userId, sessionId };
}

async function runWithCap(creditCap: number, beforeRun?: (executionId: string) => Promise<unknown>) {
  const { agentExecutionRepository } = await import('@bike4mind/database');
  const { userId, sessionId } = await seedOwner();
  const execution = await agentExecutionRepository.create({
    userId: userId.toString(),
    sessionId: sessionId.toString(),
    questId: sessionId.toString(),
    query: 'Say done',
    model: 'test-model',
    status: 'pending',
    connectionId: 'conn-1',
    loopId: 'loop-1',
    creditCap,
    approvedTools: [],
    deniedTools: [],
    iterationBilling: [],
    totalCreditsUsed: 0,
    lambdaInvocationCount: 1,
    childExecutionIds: [],
  });

  await beforeRun?.(execution.id);

  const { handler } = await import('./agentExecutor');
  await handler(
    {
      executionId: execution.id,
      userId: userId.toString(),
      sessionId: sessionId.toString(),
      query: 'Say done',
      model: 'test-model',
      connectionId: 'conn-1',
    } as never,
    lambdaContext
  );
  return agentExecutionRepository.findById(execution.id);
}

describe('loop run credit cap, end to end', () => {
  it('stops a run before an iteration that would cross its cap, with credits not enforced', async () => {
    h.complete.mockClear();
    const run = await runWithCap(0.0001);

    expect(h.complete).not.toHaveBeenCalled();
    expect(run).toMatchObject({ status: 'failed', failureReason: 'credit_cap' });
  });

  it('runs a loop run whose cap covers its iteration', async () => {
    h.complete.mockClear();
    const run = await runWithCap(1e9);

    expect(h.complete).toHaveBeenCalled();
    expect(run?.status).toBe('completed');
  });
});

/** What one mocked iteration of a working subagent costs, which is also what the gate prices the next one at. */
const ITERATION = nextIterationCredits(h.model as unknown as ModelInfo, 1000);

async function createSubagents(count: number, parent: { creditCap?: number; loopId?: string }) {
  const { agentExecutionRepository } = await import('@bike4mind/database');
  const { userId, sessionId } = await seedOwner();
  const base = {
    userId: userId.toString(),
    sessionId: sessionId.toString(),
    questId: sessionId.toString(),
    query: 'Look around',
    model: 'test-model',
    connectionId: 'conn-1',
    approvedTools: [],
    deniedTools: [],
    iterationBilling: [],
    totalCreditsUsed: 0,
    lambdaInvocationCount: 1,
    childExecutionIds: [],
  };
  const { id: parentId } = await agentExecutionRepository.create({ ...base, ...parent, status: 'completed' });
  const children = await Promise.all(
    Array.from({ length: count }, () =>
      agentExecutionRepository.create({
        ...base,
        status: 'pending',
        isBackgroundExecution: true,
        spawnedByExecutionId: parentId,
        ...(parent.loopId && { loopSpendId: parent.loopId, creditCap: parent.creditCap }),
        subagentConfig: { agentName: 'researcher', thoroughness: 'medium', maxIterations: 10 },
      })
    )
  );
  const run = async (childExecutionId: string) => {
    const { handler } = await import('./agentExecutor');
    const body = JSON.stringify({ kind: 'subagent_dispatch', childExecutionId, connectionId: 'conn-1' });
    await handler({ Records: [{ messageId: childExecutionId, body }] } as never, lambdaContext);
    return agentExecutionRepository.findById(childExecutionId);
  };
  return { parentId, children, run };
}

describe('background subagents of a capped loop run, end to end', () => {
  const startWorking = () => {
    h.complete.mockClear();
    h.deductCredits.mockClear();
    Object.assign(h, { keepsWorking: true, usage: { inputTokens: 1000, outputTokens: 4096 } });
  };
  const billed = () => h.deductCredits.mock.calls.reduce((sum, [{ credits }]) => sum + credits, 0);

  afterEach(() => {
    Object.assign(h, { keepsWorking: false, usage: { inputTokens: 1000, outputTokens: 500 } });
    vi.restoreAllMocks();
  });

  it('stops a subagent before the provider call that would cross the cap, and bills what it spent once', async () => {
    startWorking();
    const { children, run } = await createSubagents(1, { loopId: 'loop-1', creditCap: 3 * ITERATION });
    const child = await run(children[0].id);

    expect(child).toMatchObject({ status: 'failed', failureReason: 'credit_cap' });
    expect(child!.totalCreditsUsed).toBeGreaterThan(2 * ITERATION);
    expect(child!.totalCreditsUsed).toBeLessThanOrEqual(3 * ITERATION);
    expect(h.deductCredits).toHaveBeenCalledTimes(1);
    expect(billed()).toBe(child!.totalCreditsUsed);
  });

  it('holds three subagents running side by side to one cap', async () => {
    startWorking();
    const creditCap = 6 * ITERATION;
    const { parentId, children, run } = await createSubagents(3, { loopId: 'loop-1', creditCap });
    const ended = await Promise.all(children.map(child => run(child.id)));

    expect(ended.map(child => child?.failureReason)).toEqual(['credit_cap', 'credit_cap', 'credit_cap']);
    const { agentExecutionRepository } = await import('@bike4mind/database');
    const total = await agentExecutionRepository.sumBackgroundChildCredits(parentId);
    expect(total).toBeGreaterThan(creditCap / 2);
    // Each may be one iteration past the cap; with a cap of its own each they would spend three times it.
    expect(total).toBeLessThanOrEqual(creditCap + 3 * ITERATION);
    expect(billed()).toBe(total);
  });

  it('refuses a subagent whose shared cap is already used up, with no provider call', async () => {
    startWorking();
    const { agentExecutionRepository } = await import('@bike4mind/database');
    const { parentId, children, run } = await createSubagents(1, { loopId: 'loop-1', creditCap: 3 * ITERATION });
    await agentExecutionRepository.incrementCreditsUsed(parentId, 3 * ITERATION);

    expect(await run(children[0].id)).toMatchObject({ status: 'failed', failureReason: 'credit_cap' });
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.deductCredits).not.toHaveBeenCalled();
  });

  it('leaves a subagent of a run outside a loop alone, with no extra spend reads or writes', async () => {
    startWorking();
    const { agentExecutionRepository } = await import('@bike4mind/database');
    const recordLive = vi.spyOn(agentExecutionRepository, 'recordLiveCredits');
    const sumChildren = vi.spyOn(agentExecutionRepository, 'sumBackgroundChildCredits');
    const { children, run } = await createSubagents(1, {});

    expect((await run(children[0].id))?.status).toBe('completed');
    expect(h.complete.mock.calls.length).toBeGreaterThan(3);
    expect(recordLive).not.toHaveBeenCalled();
    expect(sumChildren).not.toHaveBeenCalled();
  });

  it('flags the running background subagents of a run its cap stops', async () => {
    const { agentExecutionRepository } = await import('@bike4mind/database');
    const ids: string[] = [];
    const run = await runWithCap(0.0001, async executionId => {
      const parent = (await agentExecutionRepository.findById(executionId))!;
      for (const status of ['running', 'pending', 'completed'] as const) {
        const child = await agentExecutionRepository.create({
          userId: parent.userId,
          sessionId: parent.sessionId,
          questId: parent.questId,
          query: 'Look around',
          model: 'test-model',
          status,
          loopSpendId: 'loop-1',
          isBackgroundExecution: true,
          spawnedByExecutionId: executionId,
          approvedTools: [],
          deniedTools: [],
          iterationBilling: [],
          totalCreditsUsed: 0,
          lambdaInvocationCount: 1,
          childExecutionIds: [],
        });
        ids.push(child.id);
      }
    });

    expect(run).toMatchObject({ status: 'failed', failureReason: 'credit_cap' });
    expect(await Promise.all(ids.map(id => agentExecutionRepository.checkAbortFlag(id)))).toEqual([true, true, false]);
  });
});
