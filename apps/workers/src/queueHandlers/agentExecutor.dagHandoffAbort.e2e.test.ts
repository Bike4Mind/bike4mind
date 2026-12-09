import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
vi.mock('@bike4mind/server-utils/utils/thinkingVisibility', () => ({
  resolveThinkingVisibility: vi.fn(async () => 'raw'),
}));
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import type { IMessage } from '@bike4mind/common';
import type { CompletionInfo, ICompletionOptions } from '@bike4mind/llm-adapters';
// createMongoServer is not exported from the package barrel / dist; deep-import the source.
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

// A Stop that lands while coordinate_task / delegate_to_agent is handing off: the executor runs
// for real over Mongo, with the handoff tools faked so the test controls when the abort lands.

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const DAG_TOOL = 'coordinate_task';
const DELEGATE_TOOL = 'delegate_to_agent';
const DAG_NODES = [
  { id: 'a', description: 'Topic A', agentType: 'researcher', dependsOn: [] as string[], onFailure: 'cascade' },
  { id: 'b', description: 'Topic B', agentType: 'researcher', dependsOn: [] as string[], onFailure: 'cascade' },
  { id: 'c', description: 'Summarize', agentType: 'researcher', dependsOn: ['a', 'b'], onFailure: 'cascade' },
];

const h = vi.hoisted(() => ({
  wsEvents: [] as Array<{ action: string; [key: string]: unknown }>,
  sqs: [] as Array<Record<string, unknown>>,
  llmTurns: 0,
  tool: 'coordinate_task' as 'coordinate_task' | 'delegate_to_agent',
  abortAt: 'none' as 'none' | 'beforeDispatch' | 'afterDispatch',
  subagentChildId: '',
  subagentStatus: 'running' as 'running' | 'awaiting_permission',
}));

vi.mock('@aws-sdk/client-sqs', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-sqs')>('@aws-sdk/client-sqs');
  return {
    ...actual,
    SQSClient: class {
      send(command: { input?: { MessageBody?: string } }) {
        if (command.input?.MessageBody) h.sqs.push(JSON.parse(command.input.MessageBody));
        return Promise.resolve({});
      }
    },
  };
});

vi.mock('sst', () => ({
  Resource: new Proxy({} as Record<string, unknown>, {
    get: () => new Proxy({}, { get: (_, key) => (key === 'then' ? undefined : `mock-${String(key)}`) }),
  }),
}));

vi.mock('@aws-sdk/client-apigatewaymanagementapi', () => ({
  ApiGatewayManagementApiClient: class {
    send(command: { input: { Data: Buffer } }) {
      h.wsEvents.push(JSON.parse(command.input.Data.toString()));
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
    getAvailableModels: vi.fn().mockResolvedValue([]),
    getLlmByModel: () => ({
      currentModel: 'test-model',
      getModelInfo: async () => [],
      pushToolMessages: () => undefined,
      // The executor recovers the handoff tool's tool_use id through the adapter.
      getLatestToolCallId: (_messages: unknown, name: string) => (name === h.tool ? 'call-1' : undefined),
      complete: async (
        _model: string,
        _messages: IMessage[],
        _options: Partial<ICompletionOptions>,
        callback: (text: (string | null | undefined)[], info?: CompletionInfo) => Promise<void>
      ) => {
        const turn = h.llmTurns++;
        const toolTurn = turn === 0;
        await callback([toolTurn ? 'Handing off' : 'Done'], {
          inputTokens: 10,
          outputTokens: 5,
          stopReason: toolTurn ? 'tool_use' : 'end_turn',
          toolsUsed: toolTurn ? [{ id: 'call-1', name: h.tool, arguments: '{}' }] : [],
        });
      },
    }),
  };
});

vi.mock('@bike4mind/services', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
  return {
    ...actual,
    apiKeyService: { ...actual.apiKeyService, getEffectiveLLMApiKeys: vi.fn().mockResolvedValue({}) },
    creditService: { ...actual.creditService, deductCreditsWithOrgSupport: vi.fn().mockResolvedValue(undefined) },
  };
});

interface FakeToolDeps {
  getCurrentExecutionId: () => string;
  dagDispatcher?: {
    createNode: (input: Record<string, unknown>) => Promise<{ childExecutionId: string; dagNodeId: string }>;
    dispatchNode: (handle: { childExecutionId: string; dagNodeId: string }) => Promise<void>;
  };
  dagHandoffSignal: { awaitingDagChildren?: unknown };
  handoffSignal: { awaitingSubagent?: { childExecutionId: string; agentName: string } };
}

vi.mock('@bike4mind/services/llm', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/services/llm')>('@bike4mind/services/llm');
  const repo = async () => (await import('@bike4mind/database')).agentExecutionRepository;
  const schema = (name: string) => ({
    name,
    description: name,
    parameters: { type: 'object', properties: {}, required: [] },
  });
  return {
    ...actual,
    resolveToolAvailability: vi.fn().mockResolvedValue({}),
    buildSharedTools: (deps: FakeToolDeps) => [
      {
        toolSchema: schema('coordinate_task'),
        toolFn: async () => {
          const parentExecutionId = deps.getCurrentExecutionId();
          const handles = [];
          for (const node of DAG_NODES) {
            handles.push(
              await deps.dagDispatcher!.createNode({
                parentExecutionId,
                node,
                thoroughness: 'quick',
                agentName: 'researcher',
                model: 'test-model',
                maxIterations: 3,
              })
            );
          }
          if (h.abortAt === 'beforeDispatch') await (await repo()).setAbortFlag(parentExecutionId);
          for (const handle of handles.filter(x => x.dagNodeId !== 'c')) await deps.dagDispatcher!.dispatchNode(handle);
          if (h.abortAt === 'afterDispatch') await (await repo()).setAbortFlag(parentExecutionId);
          deps.dagHandoffSignal.awaitingDagChildren = { spec: { tasks: DAG_NODES }, pendingNodeIds: ['a', 'b', 'c'] };
          return 'DAG dispatched';
        },
      },
      {
        toolSchema: schema('delegate_to_agent'),
        toolFn: async () => {
          const parentExecutionId = deps.getCurrentExecutionId();
          if (h.abortAt !== 'none') await (await repo()).setAbortFlag(parentExecutionId);
          deps.handoffSignal.awaitingSubagent = { childExecutionId: h.subagentChildId, agentName: 'researcher' };
          return 'Subagent still running';
        },
      },
    ],
  };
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

async function runParent() {
  const { agentExecutionRepository, User, Session } = await import('@bike4mind/database');
  const { handler } = await import('./agentExecutor');
  const userId = new mongoose.Types.ObjectId();
  const sessionId = new mongoose.Types.ObjectId();
  await User.collection.insertOne({
    _id: userId,
    username: `dag-abort-${userId}`,
    email: `dag-abort-${userId}@e2e.test`,
    currentCredits: 10_000,
  });
  await Session.collection.insertOne({ _id: sessionId, userId: userId.toString(), name: 'DAG abort e2e' });
  const base = {
    userId: userId.toString(),
    sessionId: sessionId.toString(),
    questId: sessionId.toString(),
    model: 'test-model',
    approvedTools: [DAG_TOOL, DELEGATE_TOOL],
    deniedTools: [],
    iterationBilling: [],
    totalCreditsUsed: 0,
    lambdaInvocationCount: 1,
    childExecutionIds: [],
  };
  const parent = await agentExecutionRepository.create({
    ...base,
    query: 'Research three topics',
    status: 'pending',
    connectionId: 'conn-1',
  });
  const child = await agentExecutionRepository.create({
    ...base,
    query: 'Research one topic',
    status: h.subagentStatus,
    parentExecutionId: parent.id,
  });
  h.subagentChildId = child.id;

  await handler(
    {
      executionId: parent.id,
      userId: userId.toString(),
      sessionId: sessionId.toString(),
      query: 'Research three topics',
      model: 'test-model',
      connectionId: 'conn-1',
    } as never,
    lambdaContext
  );

  return {
    parent: await agentExecutionRepository.findById(parent.id),
    dagChildren: await agentExecutionRepository.findDagChildrenLean(parent.id),
    subagentChild: await agentExecutionRepository.findById(child.id),
    nodeDispatches: h.sqs.filter(m => m.kind === 'dag_node_dispatch'),
    continuations: h.sqs.filter(m => m.kind === 'continuation'),
  };
}

describe('abort during a subagent / DAG handoff, end to end', () => {
  beforeEach(() => {
    h.wsEvents.length = 0;
    h.sqs.length = 0;
    h.llmTurns = 0;
    h.tool = DAG_TOOL;
    h.abortAt = 'none';
    h.subagentStatus = 'running';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Lands the abort after the pre-handoff flag check but before the waiting write, so only the
  // conditional write (no `abortedAt`) stands between the parent and a stale waiting state.
  async function abortJustBeforeWaitingWrite(method: 'setDagSpec' | 'setWaitingOnChild') {
    const { agentExecutionRepository: repo } = await import('@bike4mind/database');
    const real = repo[method].bind(repo) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(repo, method).mockImplementation((async (id: string, ...rest: unknown[]) => {
      await repo.setAbortFlag(id);
      return real(id, ...rest);
    }) as never);
  }

  it('control: without an abort the parent waits on its DAG children', async () => {
    const run = await runParent();

    expect(run.parent?.status).toBe('awaiting_dag_children');
    expect(run.parent?.waitingOnDagChildren?.pendingNodeIds).toEqual(['a', 'b', 'c']);
    expect(run.nodeDispatches).toHaveLength(2);
    expect(run.dagChildren.every(c => c.status === 'pending')).toBe(true);
    expect(h.wsEvents).toContainEqual(expect.objectContaining({ action: 'resumed', reason: 'dag_handoff' }));
  });

  it('an abort before the roots dispatch aborts the parent and every child, and sends nothing', async () => {
    h.abortAt = 'beforeDispatch';
    const run = await runParent();

    expect(run.parent?.status).toBe('aborted');
    expect(run.parent?.waitingOnDagChildren).toBeUndefined();
    expect(run.dagChildren).toHaveLength(3);
    for (const child of run.dagChildren) {
      expect(child.status).toBe('aborted');
    }
    const { agentExecutionRepository } = await import('@bike4mind/database');
    const docs = await Promise.all(run.dagChildren.map(c => agentExecutionRepository.findById(String(c._id))));
    expect(docs.every(d => d?.abortedAt != null)).toBe(true);
    expect(run.nodeDispatches).toHaveLength(0);
    expect(h.wsEvents).toContainEqual(expect.objectContaining({ action: 'failed', reason: 'aborted' }));
    expect(h.wsEvents.some(e => e.action === 'resumed')).toBe(false);
  });

  it('an abort after the roots dispatch still flags every child the parent will no longer wait on', async () => {
    h.abortAt = 'afterDispatch';
    const run = await runParent();

    expect(run.parent?.status).toBe('aborted');
    expect(run.parent?.waitingOnDagChildren).toBeUndefined();
    expect(run.nodeDispatches).toHaveLength(2);
    const { agentExecutionRepository } = await import('@bike4mind/database');
    const docs = await Promise.all(run.dagChildren.map(c => agentExecutionRepository.findById(String(c._id))));
    expect(docs.every(d => d?.abortedAt != null && d?.status === 'aborted')).toBe(true);
    expect(h.wsEvents.some(e => e.action === 'resumed')).toBe(false);
  });

  it('a dispatched child finishing after the abort does not resume the aborted parent', async () => {
    h.abortAt = 'afterDispatch';
    const run = await runParent();
    const { agentExecutionRepository } = await import('@bike4mind/database');
    const { onDagNodeTerminal } = await import('./agentExecutorDag');
    h.sqs.length = 0;

    const root = run.dagChildren.find(c => c.dagNodeId === 'a')!;
    await agentExecutionRepository.updateStatus(String(root._id), 'completed');
    await onDagNodeTerminal({
      child: { id: String(root._id), parentExecutionId: run.parent!.id, dagNodeId: 'a', status: 'completed' },
      connectionId: 'conn-1',
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
    });

    expect(h.sqs).toHaveLength(0);
    const claimed = await agentExecutionRepository.claimExecution(run.parent!.id, ['awaiting_dag_children'], 'running');
    expect(claimed).toBeFalsy();
    expect((await agentExecutionRepository.findById(run.parent!.id))?.status).toBe('aborted');
  });

  it('an abort during delegate_to_agent aborts the parent and flags the handed-off child', async () => {
    h.tool = DELEGATE_TOOL;
    h.abortAt = 'beforeDispatch';
    const run = await runParent();

    expect(run.parent?.status).toBe('aborted');
    expect(run.parent?.waitingOnChild).toBeUndefined();
    expect(run.subagentChild?.abortedAt).toBeDefined();
    expect(run.continuations).toHaveLength(0);
    expect(h.wsEvents).toContainEqual(expect.objectContaining({ action: 'failed', reason: 'aborted' }));
    expect(h.wsEvents.some(e => e.action === 'resumed')).toBe(false);
  });

  it('an abort during delegate_to_agent marks a handed-off child parked on a permission prompt aborted', async () => {
    h.tool = DELEGATE_TOOL;
    h.abortAt = 'beforeDispatch';
    h.subagentStatus = 'awaiting_permission';
    const run = await runParent();

    expect(run.parent?.status).toBe('aborted');
    expect(run.subagentChild?.status).toBe('aborted');
  });

  it('an abort landing just before the DAG waiting write aborts the parent and every child', async () => {
    await abortJustBeforeWaitingWrite('setDagSpec');
    const run = await runParent();

    expect(run.parent?.status).toBe('aborted');
    expect(run.parent?.waitingOnDagChildren).toBeUndefined();
    expect(run.dagChildren).toHaveLength(3);
    const { agentExecutionRepository } = await import('@bike4mind/database');
    const docs = await Promise.all(run.dagChildren.map(c => agentExecutionRepository.findById(String(c._id))));
    expect(docs.every(d => d?.abortedAt != null && d?.status === 'aborted')).toBe(true);
    expect(h.wsEvents).toContainEqual(expect.objectContaining({ action: 'failed', reason: 'aborted' }));
    expect(h.wsEvents.some(e => e.action === 'resumed')).toBe(false);
  });

  it('an abort landing just before the subagent waiting write aborts the parent and flags the child', async () => {
    h.tool = DELEGATE_TOOL;
    await abortJustBeforeWaitingWrite('setWaitingOnChild');
    const run = await runParent();

    expect(run.parent?.status).toBe('aborted');
    expect(run.parent?.waitingOnChild).toBeUndefined();
    expect(run.subagentChild?.abortedAt).toBeDefined();
    expect(run.continuations).toHaveLength(0);
    expect(h.wsEvents).toContainEqual(expect.objectContaining({ action: 'failed', reason: 'aborted' }));
    expect(h.wsEvents.some(e => e.action === 'resumed')).toBe(false);
  });
});
