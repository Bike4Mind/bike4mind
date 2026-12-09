import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentExecution } from '@bike4mind/database/models/billing/AgentExecutionModel';
import type { Logger } from '@bike4mind/observability';

const repo = vi.hoisted(() => ({
  setAbortFlag: vi.fn(),
  markAborted: vi.fn(),
  markAbortedIfStatus: vi.fn(),
  findById: vi.fn(),
  findDagChildrenLean: vi.fn(),
  findBackgroundChildrenOf: vi.fn(),
}));
const { mockEndActivity } = vi.hoisted(() => ({ mockEndActivity: vi.fn() }));

vi.mock('@bike4mind/database/models/billing/AgentExecutionModel', () => ({ agentExecutionRepository: repo }));
vi.mock('@bike4mind/server-utils/utils/liveActivityPush', () => ({ endAgentRunLiveActivity: mockEndActivity }));

const { abortAgentExecution } = await import('./abortAgentExecution');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

const run = (overrides: Partial<IAgentExecution>): IAgentExecution =>
  ({ id: 'exec-1', userId: 'user-1', sessionId: 's1', status: 'running', ...overrides }) as IAgentExecution;

beforeEach(() => {
  vi.clearAllMocks();
  repo.setAbortFlag.mockResolvedValue(undefined);
  repo.markAborted.mockResolvedValue(undefined);
  repo.markAbortedIfStatus.mockResolvedValue(true);
  repo.findById.mockResolvedValue(undefined);
  repo.findDagChildrenLean.mockResolvedValue([]);
  repo.findBackgroundChildrenOf.mockResolvedValue([]);
});

describe('abortAgentExecution', () => {
  it.each(['completed', 'failed', 'aborted'] as const)('writes nothing to a %s run itself', async status => {
    const execution = run({ status });
    const result = await abortAgentExecution(execution, logger);

    expect(result).toEqual({ alreadyTerminal: true, backgroundChildrenAborted: 0 });
    expect(repo.setAbortFlag).not.toHaveBeenCalled();
    expect(repo.markAborted).not.toHaveBeenCalled();
    expect(mockEndActivity).not.toHaveBeenCalled();
  });

  it('stops the waiting subagent and active DAG children of a finished run without writing to the run', async () => {
    repo.findDagChildrenLean.mockResolvedValue([
      { _id: 'dag-running', status: 'running' },
      { _id: 'dag-paused', status: 'paused' },
      { _id: 'dag-done', status: 'completed' },
    ]);

    const result = await abortAgentExecution(
      run({
        status: 'failed',
        waitingOnChild: { childExecutionId: 'sub-1' } as IAgentExecution['waitingOnChild'],
        dagSpec: {} as IAgentExecution['dagSpec'],
      }),
      logger
    );

    expect(result).toEqual({ alreadyTerminal: true, backgroundChildrenAborted: 0 });
    expect(repo.findDagChildrenLean).toHaveBeenCalledWith('exec-1');
    expect(repo.setAbortFlag.mock.calls.map(([id]) => id).sort()).toEqual(['dag-paused', 'dag-running', 'sub-1']);
    expect(repo.markAborted).not.toHaveBeenCalled();
    expect(repo.markAbortedIfStatus.mock.calls).toEqual([['dag-paused', ['paused']]]);
    expect(mockEndActivity).not.toHaveBeenCalled();
  });

  it('stops the active background children of a finished run without writing to the run', async () => {
    repo.findBackgroundChildrenOf.mockResolvedValue([
      { id: 'bg-running', status: 'running' },
      { id: 'bg-waiting', status: 'awaiting_permission' },
    ]);

    const result = await abortAgentExecution(run({ status: 'completed' }), logger);

    expect(result).toEqual({ alreadyTerminal: true, backgroundChildrenAborted: 2 });
    expect(repo.findBackgroundChildrenOf).toHaveBeenCalledWith('exec-1');
    expect(repo.setAbortFlag.mock.calls).toEqual([['bg-running'], ['bg-waiting']]);
    expect(repo.markAborted).not.toHaveBeenCalled();
    expect(repo.markAbortedIfStatus.mock.calls).toEqual([['bg-waiting', ['awaiting_permission']]]);
    expect(mockEndActivity).not.toHaveBeenCalled();
  });

  it.each(['pending', 'running', 'continuing'] as const)(
    'only flags a %s run, leaving its executor to stop it',
    async status => {
      const result = await abortAgentExecution(run({ status }), logger);

      expect(result).toEqual({ alreadyTerminal: false, backgroundChildrenAborted: 0 });
      expect(repo.setAbortFlag).toHaveBeenCalledWith('exec-1');
      expect(repo.markAborted).not.toHaveBeenCalled();
      expect(mockEndActivity).not.toHaveBeenCalled();
    }
  );

  it.each(['awaiting_permission', 'paused', 'awaiting_subagent', 'awaiting_dag_children'] as const)(
    'marks a %s run aborted, since no executor is polling the flag',
    async status => {
      const execution = run({ status });
      await abortAgentExecution(execution, logger);

      expect(repo.setAbortFlag).toHaveBeenCalledWith('exec-1');
      expect(repo.markAborted).toHaveBeenCalledWith('exec-1');
      expect(mockEndActivity).toHaveBeenCalledWith(execution, { status: 'stopped' }, logger);
    }
  );

  it('cascades to the waiting subagent, DAG children and background children', async () => {
    repo.findDagChildrenLean.mockResolvedValue([
      { _id: 'dag-running', status: 'running' },
      { _id: 'dag-pending', status: 'pending' },
      { _id: 'dag-paused', status: 'paused' },
    ]);
    repo.findBackgroundChildrenOf.mockResolvedValue([
      { id: 'bg-running', status: 'running' },
      { id: 'bg-waiting', status: 'awaiting_permission' },
    ]);

    const result = await abortAgentExecution(
      run({
        status: 'awaiting_subagent',
        waitingOnChild: { childExecutionId: 'sub-1' } as IAgentExecution['waitingOnChild'],
        dagSpec: {} as IAgentExecution['dagSpec'],
      }),
      logger
    );

    expect(result).toEqual({ alreadyTerminal: false, backgroundChildrenAborted: 2 });
    expect(repo.setAbortFlag.mock.calls.map(([id]) => id).sort()).toEqual(
      ['bg-running', 'bg-waiting', 'dag-paused', 'dag-pending', 'dag-running', 'exec-1', 'sub-1'].sort()
    );
    expect(repo.markAborted.mock.calls.map(([id]) => id).sort()).toEqual(['exec-1']);
    expect(repo.markAbortedIfStatus).toHaveBeenCalledWith('bg-waiting', ['awaiting_permission']);
    expect(repo.markAbortedIfStatus).toHaveBeenCalledWith('dag-pending', ['pending']);
    expect(repo.markAbortedIfStatus).toHaveBeenCalledWith('dag-paused', ['paused']);
    expect(repo.markAbortedIfStatus).not.toHaveBeenCalledWith('dag-running', expect.anything());
  });

  it('reads the run again after setting the flag, so a handoff written in between is still aborted', async () => {
    repo.findById.mockResolvedValueOnce({
      ...run({ status: 'awaiting_subagent' }),
      waitingOnChild: { childExecutionId: 'child-1' },
    });

    await abortAgentExecution(run({ status: 'running' }), logger);

    expect(repo.markAborted).toHaveBeenCalledWith('exec-1');
    expect(repo.setAbortFlag).toHaveBeenCalledWith('child-1');
  });

  it('aborts parked DAG children only while they still hold the status that was read', async () => {
    repo.findById.mockResolvedValueOnce(
      run({ status: 'awaiting_dag_children', dagSpec: { nodes: [] } as unknown as IAgentExecution['dagSpec'] })
    );
    repo.findDagChildrenLean.mockResolvedValueOnce([
      { _id: 'node-pending', status: 'pending' },
      { _id: 'node-running', status: 'running' },
    ]);

    await abortAgentExecution(run({ status: 'running' }), logger);

    expect(repo.setAbortFlag).toHaveBeenCalledWith('node-pending');
    expect(repo.setAbortFlag).toHaveBeenCalledWith('node-running');
    expect(repo.markAbortedIfStatus).toHaveBeenCalledWith('node-pending', ['pending']);
    expect(repo.markAbortedIfStatus).not.toHaveBeenCalledWith('node-running', expect.anything());
    expect(repo.markAborted).not.toHaveBeenCalledWith('node-pending');
  });

  it('keeps cascading when one child write fails', async () => {
    repo.findBackgroundChildrenOf.mockResolvedValue([
      { id: 'bg-1', status: 'running' },
      { id: 'bg-2', status: 'running' },
    ]);
    repo.setAbortFlag.mockImplementation(async (id: string) => {
      if (id === 'bg-1') throw new Error('boom');
    });

    const result = await abortAgentExecution(run({ status: 'running' }), logger);

    expect(result.backgroundChildrenAborted).toBe(2);
    expect(repo.setAbortFlag).toHaveBeenCalledWith('bg-2');
    expect(logger.warn).toHaveBeenCalled();
  });
});
