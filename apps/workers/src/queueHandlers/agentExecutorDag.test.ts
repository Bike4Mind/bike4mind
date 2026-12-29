import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { IDagSpec, AgentExecutionStatus } from '@bike4mind/database';

vi.mock('sst', () => ({
  Resource: {
    agentContinuationQueue: { url: 'mock-queue-url' },
  },
}));

// `@bike4mind/agents` dist imports `zod`, which doesn't resolve from the
// hoisted dist path under Vite/Vitest. Re-export thin pure copies of the
// DAG helpers we actually call so the test boundary is purely behavioural
// and free of the build-time zod resolution snag.
vi.mock('@bike4mind/agents', () => {
  type Task = { id: string; description: string; agentType: string; dependsOn: string[]; onFailure: string };
  type Input = { tasks: Task[] };
  type Result = { id: string; description: string; agentType: string; status: string; result?: string; error?: string };

  return {
    findReadyTasks(
      input: Input,
      completedIds: ReadonlySet<string>,
      pendingIds: ReadonlySet<string>,
      isolatedFailedIds: ReadonlySet<string> = new Set()
    ): string[] {
      return input.tasks
        .filter(t => pendingIds.has(t.id) && t.dependsOn.every(d => completedIds.has(d) || isolatedFailedIds.has(d)))
        .map(t => t.id);
    },
    findCascadeDoomed(input: Input, pendingIds: ReadonlySet<string>, cascadeFailedIds: ReadonlySet<string>): string[] {
      return input.tasks
        .filter(t => pendingIds.has(t.id) && t.dependsOn.some(d => cascadeFailedIds.has(d)))
        .map(t => t.id);
    },
    buildPipelineResult(taskResults: Result[]): { summary: string; success: boolean } {
      const completed = taskResults.filter(t => t.status === 'completed');
      const failed = taskResults.filter(t => t.status === 'failed');
      const cascade = taskResults.filter(t => t.status === 'cascade_failed');
      const total = taskResults.length;
      const success = failed.length === 0 && cascade.length === 0 && completed.length === total;
      const lines: string[] = [];
      lines.push(`# DAG result`);
      lines.push(``);
      lines.push(`## Completed Tasks (${completed.length}/${total})`);
      for (const t of completed) lines.push(`- ${t.id}: ${t.result ?? ''}`);
      if (failed.length > 0) {
        lines.push(``);
        lines.push(`## Failed Tasks (${failed.length})`);
        for (const t of failed) lines.push(`- ${t.id}: ${t.error ?? 'Unknown error'}`);
      }
      if (cascade.length > 0) {
        lines.push(``);
        lines.push(`## Cascade-Failed Tasks (${cascade.length})`);
        for (const t of cascade) lines.push(`- ${t.id}: ${t.error ?? 'Cascade-failed'}`);
      }
      return { summary: lines.join('\n'), success };
    },
  };
});

// Capture every SQS send so each test can assert the dispatch shape.
// `SQSClient` and `SendMessageCommand` must be real constructors (vi.fn arrow
// wrappers aren't `new`-able), so we declare them as classes.
const sqsSendMock = vi.fn().mockResolvedValue({});
vi.mock('@aws-sdk/client-sqs', () => ({
  SQSClient: class MockSQSClient {
    send = sqsSendMock;
  },
  SendMessageCommand: class MockSendMessageCommand {
    constructor(public input: unknown) {}
  },
}));

// agentExecutionRepository methods are referenced by `onDagNodeTerminal`.
// Define mocks at module scope so tests can rewrite return values per case.
const findByIdMock = vi.fn();
const findDagChildrenLeanMock = vi.fn();
const markFailedMock = vi.fn().mockResolvedValue(undefined);
const createMock = vi.fn().mockImplementation(async () => ({ id: 'child-1' }));
const checkAbortFlagMock = vi.fn().mockResolvedValue(false);
const setAbortFlagMock = vi.fn().mockResolvedValue(undefined);
const markAbortedMock = vi.fn().mockResolvedValue(undefined);
const markAbortedIfStatusMock = vi.fn().mockResolvedValue(true);

vi.mock('@bike4mind/database', () => ({
  agentExecutionRepository: {
    findById: (...args: unknown[]) => findByIdMock(...args),
    findDagChildrenLean: (...args: unknown[]) => findDagChildrenLeanMock(...args),
    markFailed: (...args: unknown[]) => markFailedMock(...args),
    create: (...args: unknown[]) => createMock(...args),
    checkAbortFlag: (...args: unknown[]) => checkAbortFlagMock(...args),
    setAbortFlag: (...args: unknown[]) => setAbortFlagMock(...args),
    markAborted: (...args: unknown[]) => markAbortedMock(...args),
    markAbortedIfStatus: (...args: unknown[]) => markAbortedIfStatusMock(...args),
  },
}));

// Import AFTER mocks are registered so the module picks up our stubs.
const {
  buildDagResumeReport,
  clampMaxIterationsForOverCapAggregationWake,
  clampMaxIterationsForUnrunnableAggregationWake,
  isDagAggregationWake,
  makeDagDispatcher,
  onDagNodeTerminal,
  abortDagChildren,
} = await import('./agentExecutorDag');

const spec: IDagSpec = {
  toolUseId: 'tool_use_1',
  tasks: [
    {
      id: 'explore',
      description: 'Search code',
      agentType: 'explore',
      dependsOn: [],
      onFailure: 'cascade',
    },
    {
      id: 'implement',
      description: 'Write code',
      agentType: 'general-purpose',
      dependsOn: ['explore'],
      onFailure: 'cascade',
    },
    {
      id: 'review',
      description: 'Review',
      agentType: 'review',
      dependsOn: ['implement'],
      onFailure: 'cascade',
    },
  ],
};

const silentLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Parameters<typeof onDagNodeTerminal>[0]['logger'];

type ChildShape = {
  _id: string;
  dagNodeId: string;
  status: AgentExecutionStatus;
  blockedBy?: string[];
};

function setSiblings(children: ChildShape[]): void {
  findDagChildrenLeanMock.mockResolvedValue(children);
}

function setParent(dagSpec: IDagSpec): void {
  findByIdMock.mockResolvedValue({ dagSpec });
}

function getEnqueuedBodies(): Array<Record<string, unknown>> {
  return sqsSendMock.mock.calls.map(call => {
    const cmdInput = call[0]?.input as { MessageBody?: string } | undefined;
    return cmdInput?.MessageBody ? (JSON.parse(cmdInput.MessageBody) as Record<string, unknown>) : {};
  });
}

describe('buildDagResumeReport', () => {
  it('marks success when all nodes completed', () => {
    const report = buildDagResumeReport({
      dagSpec: spec,
      children: [
        { dagNodeId: 'explore', status: 'completed', result: { answer: 'found stuff' } },
        { dagNodeId: 'implement', status: 'completed', result: { answer: 'wrote code' } },
        { dagNodeId: 'review', status: 'completed', result: { answer: 'lgtm' } },
      ],
    });
    expect(report.success).toBe(true);
    expect(report.failedNodes).toEqual([]);
    expect(report.summary).toContain('Completed Tasks (3/3)');
    expect(report.summary).toContain('found stuff');
    expect(report.summary).toContain('lgtm');
  });

  it('reports failed + cascade_failed nodes', () => {
    const report = buildDagResumeReport({
      dagSpec: spec,
      children: [
        { dagNodeId: 'explore', status: 'failed', error: { message: 'boom' } },
        // implement is still pending - should be marked cascade_failed in report
        { dagNodeId: 'implement', status: 'pending' },
        { dagNodeId: 'review', status: 'pending' },
      ],
    });
    expect(report.success).toBe(false);
    expect(report.failedNodes).toEqual(['explore', 'implement', 'review']);
    expect(report.summary).toContain('Failed Tasks (1)');
    expect(report.summary).toContain('boom');
    expect(report.summary).toContain('Cascade-Failed Tasks (2)');
  });

  it('partial completion is surfaced', () => {
    const report = buildDagResumeReport({
      dagSpec: spec,
      children: [
        { dagNodeId: 'explore', status: 'completed', result: { answer: 'found' } },
        { dagNodeId: 'implement', status: 'failed', error: { message: 'compile err' } },
        { dagNodeId: 'review', status: 'pending' },
      ],
    });
    expect(report.success).toBe(false);
    expect(report.failedNodes.sort()).toEqual(['implement', 'review']);
    expect(report.summary).toContain('Completed Tasks (1/3)');
    expect(report.summary).toContain('Failed Tasks (1)');
    expect(report.summary).toContain('compile err');
    expect(report.summary).toContain('Cascade-Failed Tasks (1)');
  });

  it('aborted children are treated as failed', () => {
    const report = buildDagResumeReport({
      dagSpec: spec,
      children: [
        { dagNodeId: 'explore', status: 'aborted' },
        { dagNodeId: 'implement', status: 'pending' },
        { dagNodeId: 'review', status: 'pending' },
      ],
    });
    expect(report.success).toBe(false);
    expect(report.failedNodes).toContain('explore');
    expect(report.summary).toContain('Failed Tasks (1)');
    expect(report.summary).toMatch(/Aborted|Unknown error/);
  });
});

describe('isDagAggregationWake', () => {
  it('is true only when resuming a DAG wake with both dagSpec and waitingOnDagChildren present', () => {
    expect(
      isDagAggregationWake({ isDagResume: true, dagSpec: spec, waitingOnDagChildren: { toolUseId: 'tool_use_1' } })
    ).toBe(true);
  });

  it('is false when not a DAG resume, even with a stale dagSpec/waitingOnDagChildren left on the doc', () => {
    expect(
      isDagAggregationWake({ isDagResume: false, dagSpec: spec, waitingOnDagChildren: { toolUseId: 'tool_use_1' } })
    ).toBe(false);
  });

  it('is false when resuming but dagSpec is missing', () => {
    expect(
      isDagAggregationWake({ isDagResume: true, dagSpec: undefined, waitingOnDagChildren: { toolUseId: 'tool_use_1' } })
    ).toBe(false);
  });

  it('is false when resuming but waitingOnDagChildren is missing', () => {
    expect(isDagAggregationWake({ isDagResume: true, dagSpec: spec, waitingOnDagChildren: undefined })).toBe(false);
  });

  it('is false when both are missing', () => {
    expect(isDagAggregationWake({ isDagResume: true, dagSpec: undefined, waitingOnDagChildren: undefined })).toBe(
      false
    );
  });
});

describe('clampMaxIterationsForOverCapAggregationWake', () => {
  it('caps to the next iteration when the wake is aggregation-only and the member is over cap', () => {
    expect(
      clampMaxIterationsForOverCapAggregationWake({
        isAggregationOnlyWake: true,
        isOverCap: true,
        maxIterations: 25,
        iterationIndex: 7,
      })
    ).toBe(8);
  });

  it('never raises the ceiling above the original maxIterations', () => {
    expect(
      clampMaxIterationsForOverCapAggregationWake({
        isAggregationOnlyWake: true,
        isOverCap: true,
        maxIterations: 5,
        iterationIndex: 20,
      })
    ).toBe(5);
  });

  it('leaves maxIterations untouched when not an aggregation-only wake, even if over cap', () => {
    expect(
      clampMaxIterationsForOverCapAggregationWake({
        isAggregationOnlyWake: false,
        isOverCap: true,
        maxIterations: 25,
        iterationIndex: 7,
      })
    ).toBe(25);
  });

  it('leaves maxIterations untouched on an aggregation-only wake when under cap', () => {
    expect(
      clampMaxIterationsForOverCapAggregationWake({
        isAggregationOnlyWake: true,
        isOverCap: false,
        maxIterations: 25,
        iterationIndex: 7,
      })
    ).toBe(25);
  });
});

describe('clampMaxIterationsForUnrunnableAggregationWake', () => {
  it('caps to the next iteration when the wake is aggregation-only and its model is not runnable', () => {
    expect(
      clampMaxIterationsForUnrunnableAggregationWake({
        isAggregationOnlyWake: true,
        isRunnable: false,
        maxIterations: 25,
        iterationIndex: 7,
      })
    ).toBe(8);
  });

  it('never raises the ceiling above the original maxIterations', () => {
    expect(
      clampMaxIterationsForUnrunnableAggregationWake({
        isAggregationOnlyWake: true,
        isRunnable: false,
        maxIterations: 5,
        iterationIndex: 20,
      })
    ).toBe(5);
  });

  it('leaves maxIterations untouched when the model is runnable or the wake is not aggregation-only', () => {
    expect(
      clampMaxIterationsForUnrunnableAggregationWake({
        isAggregationOnlyWake: true,
        isRunnable: true,
        maxIterations: 25,
        iterationIndex: 7,
      })
    ).toBe(25);
    expect(
      clampMaxIterationsForUnrunnableAggregationWake({
        isAggregationOnlyWake: false,
        isRunnable: false,
        maxIterations: 25,
        iterationIndex: 7,
      })
    ).toBe(25);
  });
});

describe('onDagNodeTerminal', () => {
  beforeEach(() => {
    sqsSendMock.mockClear();
    findByIdMock.mockReset();
    findDagChildrenLeanMock.mockReset();
    markFailedMock.mockClear();
  });

  it('dispatches a sibling whose deps are now satisfied', async () => {
    setParent(spec);
    setSiblings([
      { _id: 'child-explore', dagNodeId: 'explore', status: 'completed' },
      { _id: 'child-implement', dagNodeId: 'implement', status: 'pending', blockedBy: ['explore'] },
      { _id: 'child-review', dagNodeId: 'review', status: 'pending', blockedBy: ['implement'] },
    ]);

    await onDagNodeTerminal({
      child: { id: 'child-explore', parentExecutionId: 'parent-1', dagNodeId: 'explore', status: 'completed' },
      connectionId: 'conn-1',
      logger: silentLogger,
    });

    const bodies = getEnqueuedBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      kind: 'dag_node_dispatch',
      childExecutionId: 'child-implement',
      dagNodeId: 'implement',
    });
    // Parent should NOT be enqueued - there's still pending work.
    expect(bodies.find(b => b.kind === 'continuation')).toBeUndefined();
  });

  it('does NOT dispatch a sibling whose deps are still unsatisfied', async () => {
    setParent(spec);
    setSiblings([
      { _id: 'child-explore', dagNodeId: 'explore', status: 'completed' },
      { _id: 'child-implement', dagNodeId: 'implement', status: 'pending', blockedBy: ['explore'] },
      { _id: 'child-review', dagNodeId: 'review', status: 'pending', blockedBy: ['implement'] },
    ]);

    await onDagNodeTerminal({
      child: { id: 'child-explore', parentExecutionId: 'parent-1', dagNodeId: 'explore', status: 'completed' },
      connectionId: 'conn-1',
      logger: silentLogger,
    });

    const reviewDispatched = getEnqueuedBodies().some(b => b.dagNodeId === 'review');
    expect(reviewDispatched).toBe(false);
  });

  it('cascade-failed root: transitively-doomed descendants are marked failed', async () => {
    setParent(spec);
    setSiblings([
      { _id: 'child-explore', dagNodeId: 'explore', status: 'failed' },
      { _id: 'child-implement', dagNodeId: 'implement', status: 'pending', blockedBy: ['explore'] },
      { _id: 'child-review', dagNodeId: 'review', status: 'pending', blockedBy: ['implement'] },
    ]);

    await onDagNodeTerminal({
      child: { id: 'child-explore', parentExecutionId: 'parent-1', dagNodeId: 'explore', status: 'failed' },
      connectionId: 'conn-1',
      logger: silentLogger,
    });

    // Both descendants should be cascade-marked.
    const markedIds = markFailedMock.mock.calls.map(c => c[0]);
    expect(markedIds).toContain('child-implement');
    expect(markedIds).toContain('child-review');

    // Reason mentions the dep that broke the chain.
    const reasons = markFailedMock.mock.calls.map(c => (c[1] as { message: string }).message);
    expect(reasons.some(m => m.includes('explore'))).toBe(true);

    // Parent continuation is enqueued because the DAG can never make further progress.
    const bodies = getEnqueuedBodies();
    expect(bodies.find(b => b.kind === 'continuation')).toMatchObject({
      kind: 'continuation',
      executionId: 'parent-1',
    });
  });

  it('when all siblings are terminal, exactly one parent continuation is enqueued', async () => {
    setParent(spec);
    setSiblings([
      { _id: 'child-explore', dagNodeId: 'explore', status: 'completed' },
      { _id: 'child-implement', dagNodeId: 'implement', status: 'completed' },
      // review just finished - passed as the firing terminal child.
      { _id: 'child-review', dagNodeId: 'review', status: 'completed' },
    ]);

    await onDagNodeTerminal({
      child: { id: 'child-review', parentExecutionId: 'parent-1', dagNodeId: 'review', status: 'completed' },
      connectionId: 'conn-1',
      logger: silentLogger,
    });

    const continuations = getEnqueuedBodies().filter(b => b.kind === 'continuation');
    expect(continuations).toHaveLength(1);
    expect(continuations[0]).toMatchObject({ executionId: 'parent-1' });
  });

  it('isolate policy: dependents proceed even when the dep failed', async () => {
    const isolateSpec: IDagSpec = {
      toolUseId: 'tool_use_iso',
      tasks: [
        {
          id: 'fanout-a',
          description: 'Risky lookup',
          agentType: 'explore',
          dependsOn: [],
          // failure of this node should NOT poison the synthesizer
          onFailure: 'isolate',
        },
        {
          id: 'fanout-b',
          description: 'Other lookup',
          agentType: 'explore',
          dependsOn: [],
          onFailure: 'isolate',
        },
        {
          id: 'synthesize',
          description: 'Aggregate',
          agentType: 'general-purpose',
          dependsOn: ['fanout-a', 'fanout-b'],
          onFailure: 'cascade',
        },
      ],
    };
    setParent(isolateSpec);
    setSiblings([
      { _id: 'child-a', dagNodeId: 'fanout-a', status: 'failed' },
      { _id: 'child-b', dagNodeId: 'fanout-b', status: 'completed' },
      { _id: 'child-synth', dagNodeId: 'synthesize', status: 'pending', blockedBy: ['fanout-a', 'fanout-b'] },
    ]);

    await onDagNodeTerminal({
      child: { id: 'child-a', parentExecutionId: 'parent-iso', dagNodeId: 'fanout-a', status: 'failed' },
      connectionId: 'conn-1',
      logger: silentLogger,
    });

    // The synthesize node should be dispatched despite fanout-a having failed.
    const dispatched = getEnqueuedBodies().filter(b => b.kind === 'dag_node_dispatch');
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({ dagNodeId: 'synthesize', childExecutionId: 'child-synth' });

    // markFailed should NOT have been called on the synthesizer (no cascade).
    expect(markFailedMock).not.toHaveBeenCalledWith('child-synth', expect.anything());
  });

  it('no-op when child has no dagNodeId or parentExecutionId', async () => {
    await onDagNodeTerminal({
      child: { id: 'orphan', parentExecutionId: undefined, dagNodeId: 'x', status: 'completed' },
      connectionId: 'conn-1',
      logger: silentLogger,
    });
    expect(findByIdMock).not.toHaveBeenCalled();
    expect(sqsSendMock).not.toHaveBeenCalled();
  });
});

describe('makeDagDispatcher artifact opt-out inheritance', () => {
  const nodeDefaultsBase = {
    userId: 'u1',
    organizationId: 'o1',
    sessionId: 's1',
    questId: 'q1',
    approvedTools: [] as string[],
    deniedTools: [] as string[],
  };
  const node = { id: 'explore', description: 'Search code', dependsOn: [] as string[] };

  async function createNodeWith(enableArtifacts?: boolean): Promise<void> {
    createMock.mockClear();
    const dispatcher = makeDagDispatcher({
      connectionId: 'c1',
      parentExecutionId: 'p1',
      nodeDefaults: { ...nodeDefaultsBase, ...(enableArtifacts !== undefined && { enableArtifacts }) },
      logger: silentLogger,
    });
    await dispatcher.createNode({
      parentExecutionId: 'p1',
      node,
      thoroughness: 'quick',
      agentName: 'worker',
      model: 'm1',
      maxIterations: 3,
    });
  }

  it('persists a retired pinned model id as its successor', async () => {
    createMock.mockClear();
    const dispatcher = makeDagDispatcher({
      connectionId: 'c1',
      parentExecutionId: 'p1',
      nodeDefaults: nodeDefaultsBase,
      logger: silentLogger,
    });
    await dispatcher.createNode({
      parentExecutionId: 'p1',
      node,
      thoroughness: 'quick',
      agentName: 'worker',
      model: 'anthropic.claude-3-haiku-20240307-v1:0',
      maxIterations: 3,
    });
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ model: 'global.anthropic.claude-haiku-5-5' }));
  });

  it('passes the parent artifact opt-out down to each DAG node', async () => {
    // The PR's headline design claim: the flag is a caller opt-OUT, not a grant, so a delegating
    // agent must not be able to route around it by fanning out.
    await createNodeWith(false);
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ enableArtifacts: false }));
  });

  it('leaves the key absent when the parent expressed no preference', async () => {
    // `undefined` vs `false` is the load-bearing distinction: absence means "admin setting decides",
    // so a stamped `false` here would strip artifacts from every internal dispatch.
    //
    // Asserted on the key list, not via `not.objectContaining({ enableArtifacts: expect.anything() })`:
    // `expect.anything()` does not match an explicit `undefined`, so that form passes even if the
    // conditional spread is replaced by a bare `enableArtifacts: nodeDefaults.enableArtifacts`.
    await createNodeWith(undefined);
    expect(Object.keys(createMock.mock.calls[0][0] as Record<string, unknown>)).not.toContain('enableArtifacts');
  });

  it('passes an explicit opt-in through unchanged', async () => {
    await createNodeWith(true);
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ enableArtifacts: true }));
  });

  it('carries the parent scopeDeniedTools onto the node row, and omits the key when empty', async () => {
    createMock.mockClear();
    const make = (scopeDeniedTools?: string[]) =>
      makeDagDispatcher({
        connectionId: 'c1',
        parentExecutionId: 'p1',
        nodeDefaults: { ...nodeDefaultsBase, scopeDeniedTools },
        logger: silentLogger,
      });
    const args = {
      parentExecutionId: 'p1',
      node,
      thoroughness: 'quick' as const,
      agentName: 'worker',
      model: 'm1',
      maxIterations: 3,
    };
    await make(['save_content_to_data_lake']).createNode(args);
    expect(createMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ scopeDeniedTools: ['save_content_to_data_lake'] })
    );
    await make([]).createNode(args);
    expect(Object.keys(createMock.mock.calls[1][0] as Record<string, unknown>)).not.toContain('scopeDeniedTools');
  });

  it('carries a withheld admin role onto the node row, and omits the key otherwise', async () => {
    createMock.mockClear();
    const make = (adminRoleWithheld?: boolean) =>
      makeDagDispatcher({
        connectionId: 'c1',
        parentExecutionId: 'p1',
        nodeDefaults: { ...nodeDefaultsBase, adminRoleWithheld },
        logger: silentLogger,
      });
    const args = {
      parentExecutionId: 'p1',
      node,
      thoroughness: 'quick' as const,
      agentName: 'worker',
      model: 'm1',
      maxIterations: 3,
    };
    await make(true).createNode(args);
    expect(createMock).toHaveBeenLastCalledWith(expect.objectContaining({ adminRoleWithheld: true }));
    await make(undefined).createNode(args);
    expect(Object.keys(createMock.mock.calls[1][0] as Record<string, unknown>)).not.toContain('adminRoleWithheld');
  });

  it('carries the client and impersonation mark onto the node row, and omits the keys otherwise', async () => {
    createMock.mockClear();
    const make = (origin: { client?: 'desktop'; impersonated?: boolean }) =>
      makeDagDispatcher({
        connectionId: 'c1',
        parentExecutionId: 'p1',
        nodeDefaults: { ...nodeDefaultsBase, ...origin },
        logger: silentLogger,
      });
    const args = {
      parentExecutionId: 'p1',
      node,
      thoroughness: 'quick' as const,
      agentName: 'worker',
      model: 'm1',
      maxIterations: 3,
    };
    await make({ client: 'desktop', impersonated: true }).createNode(args);
    expect(createMock).toHaveBeenLastCalledWith(expect.objectContaining({ client: 'desktop', impersonated: true }));
    await make({}).createNode(args);
    const keys = Object.keys(createMock.mock.calls[1][0] as Record<string, unknown>);
    expect(keys).not.toContain('client');
    expect(keys).not.toContain('impersonated');
  });

  it('carries run isolation onto the node row, and omits the key otherwise', async () => {
    createMock.mockClear();
    const make = (disableUserIntegrations?: boolean) =>
      makeDagDispatcher({
        connectionId: 'c1',
        parentExecutionId: 'p1',
        nodeDefaults: { ...nodeDefaultsBase, disableUserIntegrations },
        logger: silentLogger,
      });
    const args = {
      parentExecutionId: 'p1',
      node,
      thoroughness: 'quick' as const,
      agentName: 'worker',
      model: 'm1',
      maxIterations: 3,
    };
    await make(true).createNode(args);
    expect(createMock).toHaveBeenLastCalledWith(expect.objectContaining({ disableUserIntegrations: true }));
    await make(undefined).createNode(args);
    expect(Object.keys(createMock.mock.calls[1][0] as Record<string, unknown>)).not.toContain(
      'disableUserIntegrations'
    );
  });

  it('carries the connected app onto the node row, and omits the key otherwise', async () => {
    createMock.mockClear();
    const make = (oauthClientId?: string) =>
      makeDagDispatcher({
        connectionId: 'c1',
        parentExecutionId: 'p1',
        nodeDefaults: { ...nodeDefaultsBase, oauthClientId },
        logger: silentLogger,
      });
    const args = {
      parentExecutionId: 'p1',
      node,
      thoroughness: 'quick' as const,
      agentName: 'worker',
      model: 'm1',
      maxIterations: 3,
    };
    await make('app-a').createNode(args);
    expect(createMock).toHaveBeenLastCalledWith(expect.objectContaining({ oauthClientId: 'app-a' }));
    await make(undefined).createNode(args);
    expect(Object.keys(createMock.mock.calls[1][0] as Record<string, unknown>)).not.toContain('oauthClientId');
  });

  it('carries the public lake scope onto the node row, and omits the key otherwise', async () => {
    createMock.mockClear();
    const make = (publicLakeScope?: 'all' | 'followed') =>
      makeDagDispatcher({
        connectionId: 'c1',
        parentExecutionId: 'p1',
        nodeDefaults: { ...nodeDefaultsBase, publicLakeScope },
        logger: silentLogger,
      });
    const args = {
      parentExecutionId: 'p1',
      node,
      thoroughness: 'quick' as const,
      agentName: 'worker',
      model: 'm1',
      maxIterations: 3,
    };
    await make('all').createNode(args);
    expect(createMock).toHaveBeenLastCalledWith(expect.objectContaining({ publicLakeScope: 'all' }));
    await make(undefined).createNode(args);
    expect(Object.keys(createMock.mock.calls[1][0] as Record<string, unknown>)).not.toContain('publicLakeScope');
  });

  it('copies the parent permission lists onto the node row', async () => {
    // A node cannot pause for approval, so its row is the only source its tool gate reads
    // (processSubagentDispatch). The row gets its own copy, never an alias of the parent's array.
    createMock.mockClear();
    const approvedTools = ['send_slack_message'];
    const deniedTools = ['web_search'];
    const dispatcher = makeDagDispatcher({
      connectionId: 'c1',
      parentExecutionId: 'p1',
      nodeDefaults: { ...nodeDefaultsBase, approvedTools, deniedTools },
      logger: silentLogger,
    });

    await dispatcher.createNode({
      parentExecutionId: 'p1',
      node,
      thoroughness: 'quick',
      agentName: 'worker',
      model: 'm1',
      maxIterations: 3,
    });

    const row = createMock.mock.calls[0][0] as { approvedTools: string[]; deniedTools: string[] };
    expect(row.approvedTools).toEqual(['send_slack_message']);
    expect(row.deniedTools).toEqual(['web_search']);
    expect(row.approvedTools).not.toBe(approvedTools);
  });
});

/**
 * Static-analysis guard on the PRODUCER hops, not the dispatcher.
 *
 * The cases above lock what `makeDagDispatcher` does with the `enableArtifacts` it is handed. What
 * hands it over lives in `processExecution`, which has no test harness (same situation as
 * `agentExecutor.resolveQuestId.test.ts`, and the same string-parsing answer): delete the key from
 * the `nodeDefaults` literal, or the `inheritedArtifactFields` spread from the subagent `create`
 * payload, and every unit test in this directory stays green while a caller's opt-out silently stops
 * crossing the dispatch boundary - the PR's headline design claim.
 */
describe('artifact opt-out producer hops in agentExecutor', () => {
  const source = readFileSync(resolve(__dirname, 'agentExecutor.ts'), 'utf8');

  it('stamps the caller intent onto the DAG nodeDefaults', () => {
    const call = source.match(/makeDagDispatcher\(\{[\s\S]*?\n {4}\}\);/);
    expect(call, 'makeDagDispatcher call site not found in agentExecutor.ts').not.toBeNull();
    expect(call![0]).toContain('enableArtifacts: callerEnableArtifacts');
  });

  it('spreads the inherited fields into the subagent create payload', () => {
    expect(source).toContain('...inheritedArtifactFields(callerEnableArtifacts)');
  });
});

/**
 * Same static-analysis approach for the subagent permission gate: every hop that carries the
 * parent's approved/denied lists to a child lives in `processExecution` /
 * `processSubagentDispatch`, which have no harness. Drop any one and children silently run
 * tools the parent's gate would have paused on.
 */
describe('subagent permission-list producer hops in agentExecutor', () => {
  const source = readFileSync(resolve(__dirname, 'agentExecutor.ts'), 'utf8');
  const dispatchStart = source.indexOf('async function processSubagentDispatch(');
  const execPart = source.slice(source.indexOf('async function processExecution('), dispatchStart);
  const dispatchPart = source.slice(dispatchStart);
  const toolDepsRe = /const toolDeps: ToolBuilderDeps = \{[\s\S]*?\n {4}\};/;

  it('hands the run lists to in-process children through the tool deps', () => {
    const deps = execPart.match(toolDepsRe);
    expect(deps, 'processExecution toolDeps literal not found in agentExecutor.ts').not.toBeNull();
    expect(deps![0]).toContain('toolPermissions: { approvedTools, deniedTools },');
  });

  it('copies the run lists onto Lambda-dispatched subagent rows', () => {
    const baseFields = source.match(/const baseFields = \{[\s\S]*?\n {8}\};/);
    expect(baseFields, 'baseFields literal not found in agentExecutor.ts').not.toBeNull();
    expect(baseFields![0]).toContain('approvedTools: [...approvedToolsForDispatch],');
    expect(baseFields![0]).toContain('deniedTools: [...deniedTools],');
  });

  it('applies automatic approvals and current policy to the top-level run', () => {
    expect(source).toContain(
      'const approvedTools = withAutoApprovedCustomTools(\n      execution.approvedTools,\n      autoApprovedCustomToolNames,\n      approvalRequiredCustomToolNames\n    );'
    );
  });

  it('does not persist snapshot-derived approvals onto dispatched children', () => {
    expect(execPart).toContain(
      'const approvedToolsForDispatch = withAutoApprovedCustomTools(\n      execution.approvedTools,\n      [],\n      approvalRequiredCustomToolNames\n    );'
    );
  });

  it('hands the run lists to the DAG dispatcher', () => {
    const call = source.match(/makeDagDispatcher\(\{[\s\S]*?\n {4}\}\);/);
    expect(call, 'makeDagDispatcher call site not found in agentExecutor.ts').not.toBeNull();
    expect(call![0]).toMatch(/\n\s+approvedTools: approvedToolsForDispatch,\n\s+deniedTools,\n/);
  });

  it('gates a dispatched child on its own row, in both its tool deps and its orchestrator', () => {
    expect(source).toContain('const childToolPermissions = {');
    expect(source).toContain(
      'approvedTools: withAutoApprovedCustomTools(\n        child.approvedTools,\n        autoApprovedCustomToolNames,\n        approvalRequiredCustomToolNames\n      ),'
    );
    expect(source).toContain('deniedTools: child.deniedTools ?? [],');
    const childDeps = dispatchPart.match(toolDepsRe);
    expect(childDeps, 'dispatched child toolDeps literal not found in agentExecutor.ts').not.toBeNull();
    expect(childDeps![0]).toContain('toolPermissions: childToolPermissions,');
    const orch = dispatchPart.match(/new ServerSubagentOrchestrator\(\{[\s\S]*?\n {4}\}\);/);
    expect(orch, 'ServerSubagentOrchestrator literal not found in agentExecutor.ts').not.toBeNull();
    expect(orch![0]).toContain('toolPermissions: childToolPermissions,');
  });
});

describe('abort before a DAG node starts', () => {
  const nodeDefaults = {
    userId: 'u1',
    sessionId: 's1',
    questId: 'q1',
    authOrigin: 'session' as const,
    approvedTools: [] as string[],
    deniedTools: [] as string[],
  };

  beforeEach(() => {
    sqsSendMock.mockClear();
    checkAbortFlagMock.mockReset().mockResolvedValue(false);
    setAbortFlagMock.mockClear();
    markAbortedMock.mockClear();
    markAbortedIfStatusMock.mockReset().mockResolvedValue(true);
  });

  it('dispatchNode sends the node when the parent is not aborted', async () => {
    const dispatcher = makeDagDispatcher({
      connectionId: 'c1',
      parentExecutionId: 'p1',
      nodeDefaults,
      logger: silentLogger,
    });
    await dispatcher.dispatchNode({ childExecutionId: 'child-1', dagNodeId: 'n1' });

    expect(checkAbortFlagMock).toHaveBeenCalledWith('p1');
    expect(sqsSendMock).toHaveBeenCalledTimes(1);
    expect(markAbortedMock).not.toHaveBeenCalled();
  });

  it('dispatchNode aborts the node instead of sending it once the parent is aborted', async () => {
    checkAbortFlagMock.mockResolvedValue(true);
    const dispatcher = makeDagDispatcher({
      connectionId: 'c1',
      parentExecutionId: 'p1',
      nodeDefaults,
      logger: silentLogger,
    });
    await dispatcher.dispatchNode({ childExecutionId: 'child-1', dagNodeId: 'n1' });

    expect(sqsSendMock).not.toHaveBeenCalled();
    expect(markAbortedMock).toHaveBeenCalledWith('child-1');
  });

  it('abortDagChildren flags every non-terminal child and leaves terminal ones alone', async () => {
    findDagChildrenLeanMock.mockResolvedValueOnce([
      { _id: 'pending-1', status: 'pending', dagNodeId: 'a' },
      { _id: 'running-1', status: 'running', dagNodeId: 'b' },
      { _id: 'done-1', status: 'completed', dagNodeId: 'c' },
      { _id: 'failed-1', status: 'failed', dagNodeId: 'd' },
      { _id: 'parked-1', status: 'awaiting_permission', dagNodeId: 'e' },
    ]);

    await abortDagChildren('p1', silentLogger);

    // A running child's own executor records the abort; parked ones are marked here.
    expect(setAbortFlagMock.mock.calls.map(c => c[0])).toEqual(['running-1']);
    expect(markAbortedIfStatusMock.mock.calls).toEqual([
      ['pending-1', ['pending']],
      ['parked-1', ['awaiting_permission']],
    ]);
  });

  it('abortDagChildren only flags a parked child that was claimed or finished since the read', async () => {
    findDagChildrenLeanMock.mockResolvedValueOnce([{ _id: 'pending-1', status: 'pending', dagNodeId: 'a' }]);
    markAbortedIfStatusMock.mockResolvedValueOnce(false);

    await abortDagChildren('p1', silentLogger);

    expect(markAbortedMock).not.toHaveBeenCalled();
    expect(setAbortFlagMock.mock.calls.map(c => c[0])).toEqual(['pending-1']);
  });

  it('abortDagChildren keeps going when one child write fails', async () => {
    findDagChildrenLeanMock.mockResolvedValueOnce([
      { _id: 'pending-1', status: 'pending', dagNodeId: 'a' },
      { _id: 'pending-2', status: 'pending', dagNodeId: 'b' },
    ]);
    markAbortedIfStatusMock.mockRejectedValueOnce(new Error('write failed'));

    await abortDagChildren('p1', silentLogger);

    expect(markAbortedIfStatusMock.mock.calls.map(c => c[0])).toEqual(['pending-1', 'pending-2']);
  });
});
