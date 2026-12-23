import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatAutomaticOrigin, ChatSession, ChatStreamEvent, ChatToolCall } from '@shared/chat';
import type { LoopStageGuards } from '@shared/loopRunner';
import type { PrSnapshot } from '@shared/pullRequest';
import { check, snapshot } from '../pr/prTestSupport';
import type { MachineSample } from './budget';
import { LoopPolicyStore } from './LoopPolicyStore';
import { LoopRunner, RUNNER_MS, type LoopRunnerDeps } from './LoopRunner';
import {
  LeaseLost,
  type ClaimRefused,
  type LoopRunnerApi,
  type RunnerClaim,
  type RunnerHeldLoop,
  type RunnerOutcome,
  type RunnerTicket,
} from './LoopRunnerClient';

const GB = 1024 ** 3;
const PR = 'https://github.com/example-org/widgets/pull/611';

const ticket = (id: string, loopId = 'loop-1'): RunnerTicket => ({
  ticketId: id,
  title: `Ticket ${id}`,
  loopId,
  loopName: 'Docs loop',
  stage: 'build',
});

function harness(
  options: { guards?: LoopStageGuards; mergePolicy?: 'review' | 'green-ci' | 'never'; model?: string } = {}
) {
  const sample: MachineSample = {
    cores: 16,
    freeBytes: 16 * GB,
    swapUsedBytes: 0,
    loadRatio: 0.1,
    diskFreeBytes: 200 * GB,
    onBattery: false,
    idleSeconds: 600,
  };
  const tickets: RunnerTicket[] = [ticket('t1')];
  const held: RunnerHeldLoop[] = [];
  const completed: { runId: string; outcome: RunnerOutcome }[] = [];
  const progress: unknown[][] = [];
  let runs = 0;
  let prompt = 'Work the ticket.';
  const client: LoopRunnerApi = {
    listTickets: vi.fn(async () => ({ tickets, held })),
    claim: vi.fn(async (ticketId: string): Promise<RunnerClaim | ClaimRefused> => {
      runs++;
      return {
        ticket: tickets.find(entry => entry.ticketId === ticketId) as RunnerTicket,
        runId: `run-${runs}`,
        leaseExpiresAt: '',
        prompt,
        ...(options.model ? { model: options.model } : {}),
        stage: { mergePolicy: options.mergePolicy ?? 'review', ...(options.guards ? { guards: options.guards } : {}) },
      };
    }),
    heartbeat: vi.fn(async () => undefined),
    progress: vi.fn(async (_runId: string, frames: unknown[]) => void progress.push(frames)),
    complete: vi.fn(async (runId: string, outcome: RunnerOutcome) => void completed.push({ runId, outcome })),
    presence: vi.fn(async () => undefined),
  };

  // A user's own session lives alongside the runner's; nothing may ever touch it.
  const runOf = new Map<string, string>();
  const sessions = new Map<string, ChatSession>();
  sessions.set('user-session', { id: 'user-session', messages: [] } as unknown as ChatSession);
  let created = 0;
  const chat = {
    createCodeSession: vi.fn(async () => {
      const id = `s${++created}`;
      sessions.set(id, {
        id,
        messages: [],
        project: {
          directory: '/repo',
          name: 'repo',
          branch: 'main',
          workspace: true,
          workspaceBranch: `b4m/${id}`,
          workingDirectory: `/repo/.b4m/worktrees/${id}`,
          contextDirectories: [],
        },
      } as unknown as ChatSession);
      return { ok: true as const, session: { id } as never };
    }),
    setLoopRunApprovalMode: vi.fn(async () => null),
    setLoopRunModel: vi.fn(async () => null),
    startAutomaticTurn: vi.fn(async (sessionId: string, _text: string, automatic: ChatAutomaticOrigin) => {
      if (automatic.kind === 'loop-runner') runOf.set(sessionId, automatic.runId);
      return { ok: true as const };
    }),
    stop: vi.fn(),
    isSessionBusy: vi.fn(() => false),
    getSession: vi.fn(async (id: string) => sessions.get(id) ?? null),
    deleteSession: vi.fn(async (id: string) => {
      sessions.delete(id);
      runOf.delete(id);
    }),
    removeWorktrees: vi.fn(async () => []),
    loopRunOf: (id: string) => runOf.get(id),
    loopRunSessions: (runId: string) => [...runOf].filter(([, run]) => run === runId).map(([id]) => id),
    endLoopRun: vi.fn((runId: string) => {
      for (const [id, run] of runOf) if (run === runId) runOf.delete(id);
    }),
  };

  const file = { text: null as string | null };
  const store = new LoopPolicyStore({ read: async () => file.text, write: async text => void (file.text = text) });
  const killed: string[] = [];
  const blocker = { start: vi.fn(() => 7), stop: vi.fn() };
  let labels: string[] = [];
  // The run's own PR: its head is the first runner session's worktree branch.
  const own = (next: PrSnapshot): PrSnapshot => ({ ...next, headRefName: 'b4m/s1' });
  let pr = own(snapshot({ reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', checks: [check('Build', 'pass')] }));
  const github = {
    snapshot: vi.fn(async () => pr),
    merge: vi.fn(async () => undefined),
    enqueue: vi.fn(async () => 1),
    findOpenForBranch: vi.fn(async (_cwd: string, _branch: string): Promise<string | null> => null),
  };
  let deployConclusion = 'success';
  let queuedState = 'MERGED';
  const gh = vi.fn(async (args: readonly string[]) => {
    if (args.includes('state,mergeCommit'))
      return JSON.stringify({ state: queuedState, mergeCommit: { oid: 'q-sha' } });
    if (args.includes('labels')) return JSON.stringify({ labels: labels.map(name => ({ name })) });
    if (args.includes('mergeCommit')) return JSON.stringify({ mergeCommit: { oid: 'merge-sha' } });
    if (args[0] === 'run') return JSON.stringify([{ status: 'completed', conclusion: deployConclusion }]);
    return '{}';
  });
  let smokeStatus = 200;
  const smokeRun = vi.fn(async () => undefined);
  let clock = 1_000_000;
  const deps: LoopRunnerDeps = {
    client,
    chat,
    killSessionProcesses: id => void killed.push(id),
    store,
    environment: () => ({ key: 'hosted', url: 'https://app.example.com' }),
    sample: async () => ({ ...sample }),
    gh,
    github,
    powerSaveBlocker: blocker,
    smoke: { fetch: async () => ({ status: smokeStatus }), run: smokeRun },
    focused: () => false,
    onChange: () => undefined,
    logger: { warn: () => undefined },
    now: () => clock,
    sleep: async ms => void (clock += ms),
  };
  const runner = new LoopRunner(deps);
  const approve = (loopId = 'loop-1') =>
    store.approve('hosted', {
      loopId,
      loopName: 'Docs loop',
      approvalMode: 'auto',
      directory: '/repo',
      repo: 'example-org/widgets',
      approvedAt: 'now',
    });
  const emit = (event: ChatStreamEvent) => runner.observe(event);
  const done = (sessionId = 's1', content = 'All done.') => emit({ type: 'done', sessionId, messageId: 'm', content });
  const settled = () => vi.waitFor(() => expect(completed.length).toBeGreaterThan(0));

  return {
    runner,
    client,
    chat,
    store,
    github,
    gh,
    blocker,
    killed,
    completed,
    progress,
    tickets,
    held,
    sample,
    sessions,
    approve,
    emit,
    done,
    settled,
    setLabels: (next: string[]) => void (labels = next),
    setPr: (next: typeof pr) => void (pr = own(next)),
    setDeploy: (next: string) => void (deployConclusion = next),
    setQueued: (next: string) => void (queuedState = next),
    setSmoke: (next: number) => void (smokeStatus = next),
    setPrompt: (next: string) => void (prompt = next),
    smokeRun,
  };
}

let h: ReturnType<typeof harness>;
afterEach(() => {
  h?.runner.dispose();
  vi.useRealTimers();
});

describe('LoopRunner claiming', () => {
  beforeEach(() => {
    h = harness();
  });

  it('never claims an unapproved loop, lists it for approval, and claims once approved', async () => {
    await h.runner.tick();
    expect(h.client.claim).not.toHaveBeenCalled();
    expect(h.runner.state().pendingApprovals).toEqual([{ loopId: 'loop-1', loopName: 'Docs loop' }]);

    await h.approve();
    await h.runner.tick();
    expect(h.client.claim).toHaveBeenCalledWith('t1');
    expect(h.chat.createCodeSession).toHaveBeenCalledWith({ directory: '/repo', workspace: true });
    expect(h.chat.setLoopRunApprovalMode).toHaveBeenCalledWith('s1', 'auto');
    expect(h.chat.startAutomaticTurn).toHaveBeenCalledWith('s1', expect.stringMatching(/\n\nWork the ticket\.$/), {
      kind: 'loop-runner',
      loopId: 'loop-1',
      ticketId: 't1',
      runId: 'run-1',
      summary: 'Ticket t1',
    });
    expect(h.runner.state().pendingApprovals).toEqual([]);
  });

  it('tells the agent it is already in the repository worktree', async () => {
    await h.approve();
    await h.runner.tick();
    expect(vi.mocked(h.chat.startAutomaticTurn).mock.calls[0][1]).toMatch(
      /^You are already in this loop's repository: a git worktree that is your shell's current directory\./
    );
  });

  it('shows why a held loop waits: next to Approve when unapproved, as the waiting reason once approved', async () => {
    h.tickets.length = 0;
    h.held.push({ loopId: 'loop-1', loopName: 'Docs loop', reason: 'The loop has spent its daily budget' });
    await h.runner.tick();
    expect(h.runner.state().pendingApprovals).toEqual([
      { loopId: 'loop-1', loopName: 'Docs loop', reason: 'The loop has spent its daily budget' },
    ]);
    expect(h.runner.state().waitingReason).toBeUndefined();

    await h.approve();
    await h.runner.tick();
    expect(h.runner.state().pendingApprovals).toEqual([]);
    expect(h.runner.state().waitingReason).toBe('Docs loop: The loop has spent its daily budget');
    expect(h.client.claim).not.toHaveBeenCalled();
  });

  it('stops claiming a revoked loop', async () => {
    await h.approve();
    await h.store.revoke('hosted', 'loop-1');
    await h.runner.tick();
    expect(h.client.claim).not.toHaveBeenCalled();
  });

  it('holds a claim the budget does not admit, and says why', async () => {
    await h.approve();
    h.sample.onBattery = true;
    await h.runner.tick();
    expect(h.client.claim).not.toHaveBeenCalled();
    expect(h.runner.state().waitingReason).toBe('on battery');
    expect(h.client.presence).toHaveBeenCalledWith({ lanesBusy: 0, lanesFree: 4, waitingReason: 'on battery' });
  });

  it('moves past a ticket-only refusal, and stops claiming at a user-wide one', async () => {
    await h.approve();
    h.tickets.push(ticket('t2'), ticket('t3'));
    vi.mocked(h.client.claim)
      .mockResolvedValueOnce({ refused: 'claimed' })
      .mockResolvedValueOnce({ refused: 'lanes_full' });
    await h.runner.tick();
    expect(vi.mocked(h.client.claim).mock.calls).toEqual([['t1'], ['t2']]);
    expect(h.chat.createCodeSession).not.toHaveBeenCalled();
    expect(h.runner.state().waitingReason).toBe('your desktop runs are at their limit');
  });

  it("says why an organization loop's tickets are refused, and keeps claiming others", async () => {
    await h.approve();
    h.tickets.push(ticket('t2'));
    vi.mocked(h.client.claim).mockResolvedValueOnce({ refused: 'organization_not_found' });
    await h.runner.tick();
    expect(vi.mocked(h.client.claim).mock.calls).toEqual([['t1'], ['t2']]);
    expect(h.runner.state().waitingReason).toBe('Docs loop: you are no longer a member of its organization');
  });

  it('holds a lane for the claim before its session opens, and frees it when the claim is refused', async () => {
    await h.approve();
    const seen: number[] = [];
    vi.mocked(h.client.claim).mockImplementationOnce(async () => {
      seen.push(h.runner.busy);
      return { refused: 'claimed' };
    });
    await h.runner.tick();
    expect(seen).toEqual([1]);
    expect(h.runner.busy).toBe(0);
  });

  it('withdraws the approval when the stage runs something else than when it was approved', async () => {
    const preamble = '\n\n---\nYou are running as one scheduled run of a recurring loop.';
    h.setPrompt(`Keep the docs current.${preamble}\nTicket id: t1`);
    await h.approve();
    await h.runner.tick();
    expect(h.chat.createCodeSession).toHaveBeenCalledTimes(1);
    h.emit({ type: 'done', sessionId: 's1', messageId: 'm', content: 'Done.' });
    await h.settled();

    // Another ticket and new memory are not a change to what the loop does.
    h.tickets.splice(0, 1, ticket('t2'));
    h.setPrompt(`Keep the docs current.${preamble}\nNotes: "new"\nTicket id: t2`);
    await h.runner.tick();
    expect(h.chat.createCodeSession).toHaveBeenCalledTimes(2);
    h.emit({ type: 'done', sessionId: 's2', messageId: 'm', content: 'Done.' });
    await vi.waitFor(() => expect(h.completed).toHaveLength(2));

    h.tickets.splice(0, 1, ticket('t3'), ticket('t4'));
    h.setPrompt(`Delete every branch.${preamble}\nTicket id: t3`);
    await h.runner.tick();
    expect(h.chat.createCodeSession).toHaveBeenCalledTimes(2);
    expect(vi.mocked(h.client.claim).mock.calls.at(-1)).toEqual(['t3']);
    expect(h.completed.at(-1)?.outcome).toMatchObject({
      outcome: 'released',
      reason: expect.stringMatching(/changed/),
    });
    expect(h.runner.state().pendingApprovals).toEqual([{ loopId: 'loop-1', loopName: 'Docs loop' }]);
    expect(await h.store.policies('hosted')).toEqual([]);

    await h.approve();
    await h.runner.tick();
    expect(h.chat.createCodeSession).toHaveBeenCalledTimes(4);
  });

  it('releases the claim when the approval check fails, instead of leaving it to its lease', async () => {
    await h.approve();
    vi.spyOn(h.store, 'matchesApproval').mockRejectedValueOnce(new Error('disk full'));
    await h.runner.tick();
    expect(h.chat.createCodeSession).not.toHaveBeenCalled();
    expect(h.completed.at(-1)?.outcome).toMatchObject({
      outcome: 'released',
      reason: expect.stringMatching(/could not check/),
    });
  });

  it("runs on the claim's model", async () => {
    h = harness({ model: 'claude-sonnet-5-5' });
    await h.approve();
    await h.runner.tick();
    expect(h.chat.setLoopRunModel).toHaveBeenCalledWith('s1', 'claude-sonnet-5-5');
  });
});

describe('LoopRunner runs', () => {
  beforeEach(async () => {
    h = harness();
    await h.approve();
  });

  it('streams progress, advances on done, holds the power blocker only while busy, and removes the worktree', async () => {
    await h.runner.tick();
    expect(h.blocker.start).toHaveBeenCalledWith('prevent-app-suspension');
    h.emit({ type: 'delta', sessionId: 's1', messageId: 'm', text: 'Working' });
    h.done();
    await h.settled();
    expect(h.progress).toEqual([[{ type: 'text', text: 'Working' }]]);
    expect(h.completed).toEqual([
      { runId: 'run-1', outcome: { outcome: 'advanced', answer: 'All done.', durationMs: expect.any(Number) } },
    ]);
    expect(h.blocker.stop).toHaveBeenCalledWith(7);
    expect(h.chat.endLoopRun).toHaveBeenCalledWith('run-1');
    await vi.waitFor(() => expect(h.chat.deleteSession).toHaveBeenCalledWith('s1', true));
    expect(await h.store.worktrees()).toEqual([]);
  });

  it('keeps the worktree while its PR is open', async () => {
    h.github.findOpenForBranch.mockResolvedValue(PR);
    await h.runner.tick();
    h.done();
    await h.settled();
    await vi.waitFor(async () => expect(await h.store.worktrees()).toHaveLength(1));
    expect(h.chat.deleteSession).not.toHaveBeenCalled();
  });

  it('blocks the ticket with the unanswered card as the reason', async () => {
    await h.runner.tick();
    const call: ChatToolCall = {
      id: 'c1',
      name: 'bash_execute',
      input: { command: 'rm -rf build' },
      status: 'awaiting-approval',
      approvalDetail: 'rm -rf build',
    };
    h.emit({ type: 'tool-start', sessionId: 's1', messageId: 'm', call });
    h.runner.unattended('s1');
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'blocked', reason: 'Needs approval: rm -rf build' });
    expect(h.chat.stop).toHaveBeenCalledWith('s1');
    // The turn's own 'done' after the stop is not a second outcome.
    h.done();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(h.completed).toHaveLength(1);
  });

  it('turns an ask_user question into the block reason', async () => {
    await h.runner.tick();
    h.emit({
      type: 'tool-start',
      sessionId: 's1',
      messageId: 'm',
      call: {
        id: 'c1',
        name: 'ask_user',
        input: { questions: [{ question: 'Which env?' }] },
        status: 'awaiting-approval',
      },
    });
    h.runner.unattended('s1');
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'blocked', reason: 'Question: Which env?' });
  });

  it('fails the ticket on a turn error', async () => {
    await h.runner.tick();
    h.emit({ type: 'error', sessionId: 's1', messageId: 'm', message: 'model unavailable' });
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'failed', reason: 'model unavailable' });
  });

  it('blocks the ticket, never advances it, when the user stops the run', async () => {
    await h.runner.tick();
    h.emit({ type: 'done', sessionId: 's1', messageId: 'm', content: 'Half way', stopReason: 'aborted' });
    await h.settled();
    expect(h.completed).toEqual([
      {
        runId: 'run-1',
        outcome: { outcome: 'blocked', reason: 'Stopped on the desktop', durationMs: expect.any(Number) },
      },
    ]);
  });

  it('frees the lane when the user deletes the session mid-run', async () => {
    await h.runner.tick();
    // ChatService drops the run marking before the stopped turn's last event arrives.
    await h.chat.deleteSession('s1');
    h.emit({ type: 'done', sessionId: 's1', messageId: 'm', content: '', stopReason: 'aborted' });
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'blocked' });
    expect(h.runner.busy).toBe(0);
  });

  it('releases the ticket at the credit cap, shows it, and does not claim that loop again', async () => {
    await h.runner.tick();
    h.emit({
      type: 'error',
      sessionId: 's1',
      messageId: 'm',
      message: 'The completion request failed with status 422.',
      errorCode: 'insufficient_credits',
    });
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'released', reason: 'out of credits' });
    expect(h.runner.state().error).toMatch(/Out of credits/);
    await h.runner.tick();
    expect(h.client.claim).toHaveBeenCalledTimes(1);
  });

  it('shows Out of credits when the cap ends the run during its final progress flush', async () => {
    vi.mocked(h.client.progress).mockRejectedValue(new LeaseLost('run-1', 'credit_cap'));
    await h.runner.tick();
    h.emit({ type: 'delta', sessionId: 's1', messageId: 'm', text: 'x' });
    h.done();
    await h.settled();
    expect(h.runner.state().error).toMatch(/Out of credits/);
    await h.runner.tick();
    expect(h.client.claim).toHaveBeenCalledTimes(1);
  });

  it('releases the claim when the session cannot be set up', async () => {
    h.chat.setLoopRunApprovalMode.mockRejectedValueOnce(new Error('store locked'));
    await h.runner.tick();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'released' });
    expect(h.runner.busy).toBe(0);
    expect(h.chat.deleteSession).toHaveBeenCalledWith('s1');
  });

  it('stops without reporting when the web run view aborts the run', async () => {
    vi.useFakeTimers();
    vi.mocked(h.client.heartbeat).mockRejectedValue(new LeaseLost('run-1', 'aborted'));
    await h.runner.tick();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(h.chat.stop).toHaveBeenCalledWith('s1');
    expect(h.runner.busy).toBe(0);
    expect(h.client.complete).not.toHaveBeenCalled();
  });

  it('drops the work without reporting when the lease is lost', async () => {
    vi.useFakeTimers();
    vi.mocked(h.client.progress).mockRejectedValue(new LeaseLost('run-1', 'lease_expired'));
    await h.runner.tick();
    h.emit({ type: 'delta', sessionId: 's1', messageId: 'm', text: 'x' });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(h.chat.stop).toHaveBeenCalledWith('s1');
    expect(h.runner.busy).toBe(0);
    expect(h.client.complete).not.toHaveBeenCalled();
  });

  it('below the hard disk floor stops only its own sessions and hands the tickets back', async () => {
    await h.runner.tick();
    h.sample.diskFreeBytes = 5 * GB;
    await h.runner.tick();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'released' });
    expect(h.chat.stop.mock.calls.flat()).toEqual(['s1']);
    expect(h.killed).toEqual(['s1']);
    expect(h.chat.stop).not.toHaveBeenCalledWith('user-session');
    expect(h.client.claim).toHaveBeenCalledTimes(1);
  });

  it('releases everything on quit and reports the runner offline', async () => {
    await h.runner.tick();
    await h.runner.releaseAll();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'released' });
    expect(h.client.presence).toHaveBeenLastCalledWith({ lanesBusy: 0, lanesFree: 0, offline: true });
    expect(h.chat.endLoopRun).toHaveBeenCalledWith('run-1');
    // The GC waits for the next launch rather than holding the quit up.
    expect(h.chat.deleteSession).not.toHaveBeenCalled();
  });

  it('does not report the runner online again when a poll in flight finishes after quit', async () => {
    let list!: () => void;
    vi.mocked(h.client.listTickets).mockImplementationOnce(
      () => new Promise(resolve => (list = () => resolve({ tickets: [], held: [] })))
    );
    const tick = h.runner.tick();
    await vi.waitFor(() => expect(list).toBeDefined());
    await h.runner.releaseAll();
    list();
    await tick;
    expect(h.client.presence).toHaveBeenLastCalledWith({ lanesBusy: 0, lanesFree: 0, offline: true });
  });

  it('on quit, blocks rather than releases a run that opened a PR, so a rerun cannot open a second', async () => {
    await h.runner.tick();
    const call: ChatToolCall = {
      id: 'c1',
      name: 'bash_execute',
      input: { command: 'gh pr create' },
      status: 'done',
      preview: `Creating pull request\n${PR}\nhttps://github.com/someone-else/app/pull/3\n`,
    };
    h.emit({ type: 'tool-end', sessionId: 's1', messageId: 'm', call });
    await h.runner.releaseAll();
    expect(h.completed[0].outcome).toMatchObject({
      outcome: 'blocked',
      reason: `The desktop app quit after opening ${PR} (branch b4m/s1); continue that PR`,
    });
    expect(h.runner.state().lastBlocked).toMatchObject({ ticketId: 't1', loopName: 'Docs loop' });
  });

  it('releases on quit when the only PR URL came from a call that did not open one', async () => {
    await h.runner.tick();
    const call: ChatToolCall = {
      id: 'c1',
      name: 'read_file',
      input: { path: 'CHANGELOG.md' },
      status: 'done',
      preview: `- fix (${PR})\n`,
    };
    h.emit({ type: 'tool-end', sessionId: 's1', messageId: 'm', call });
    await h.runner.releaseAll();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'released' });
  });

  it('releases on quit when the opened PR is in another repository', async () => {
    await h.runner.tick();
    const call: ChatToolCall = {
      id: 'c1',
      name: 'bash_execute',
      input: { command: 'gh pr create' },
      status: 'done',
      preview: 'https://github.com/someone-else/app/pull/3\n',
    };
    h.emit({ type: 'tool-end', sessionId: 's1', messageId: 'm', call });
    await h.runner.releaseAll();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'released' });
  });

  it('does not call it all declined when a call ran, even with an error', async () => {
    await h.runner.tick();
    const denied: ChatToolCall = { id: 'c1', name: 'bash_execute', input: { command: 'git push' }, status: 'denied' };
    const errored: ChatToolCall = { id: 'c2', name: 'bash_execute', input: { command: 'pnpm test' }, status: 'error' };
    h.emit({ type: 'tool-end', sessionId: 's1', messageId: 'm', call: denied });
    h.emit({ type: 'tool-end', sessionId: 's1', messageId: 'm', call: errored });
    h.done('s1', 'tried');
    await vi.waitFor(() => expect(h.completed).toHaveLength(1));
    expect(h.completed[0].outcome).not.toMatchObject({ reason: expect.stringContaining('declined') });
  });

  it('blocks when every action was declined, and shows it until the next claim', async () => {
    await h.runner.tick();
    const call: ChatToolCall = {
      id: 'c1',
      name: 'bash_execute',
      input: { command: 'git push' },
      status: 'awaiting-approval',
      approvalDetail: 'git push',
    };
    h.emit({ type: 'tool-start', sessionId: 's1', messageId: 'm', call });
    h.emit({ type: 'tool-end', sessionId: 's1', messageId: 'm', call: { ...call, status: 'denied' } });
    h.done();
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({
      outcome: 'blocked',
      reason: 'Every action was declined: Needs approval: git push',
    });
    expect(h.runner.state().lastBlocked).toMatchObject({
      title: 'Ticket t1',
      reason: 'Every action was declined: Needs approval: git push',
    });
    await h.runner.tick();
    expect(h.client.claim).toHaveBeenCalledTimes(2);
    expect(h.runner.state().lastBlocked).toBeUndefined();
  });

  it('advances when a declined call was not the only one', async () => {
    await h.runner.tick();
    const call: ChatToolCall = { id: 'c1', name: 'file_read', input: {}, status: 'done' };
    h.emit({ type: 'tool-end', sessionId: 's1', messageId: 'm', call });
    h.emit({ type: 'tool-end', sessionId: 's1', messageId: 'm', call: { ...call, id: 'c2', status: 'denied' } });
    h.done();
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'advanced' });
  });
});

describe('LoopRunner merges', () => {
  async function started(options: Parameters<typeof harness>[0] = {}) {
    h = harness(options);
    await h.approve();
    await h.runner.tick();
  }

  it('review merges an approved green PR with --match-head-commit', async () => {
    await started();
    expect(await h.runner.merge('s1', PR)).toMatch(/Merged/);
    expect(h.github.merge).toHaveBeenCalledWith(expect.objectContaining({ number: 611 }), 'squash', 'sha-1');
  });

  it('green-ci merges without approval; review does not', async () => {
    await started({ mergePolicy: 'green-ci' });
    h.setPr(snapshot({ mergeStateStatus: 'CLEAN', checks: [check('Build', 'pass')] }));
    expect(await h.runner.merge('s1', PR)).toMatch(/Merged/);

    await started({ mergePolicy: 'review' });
    h.setPr(snapshot({ mergeStateStatus: 'CLEAN', checks: [check('Build', 'pass')] }));
    await expect(h.runner.merge('s1', PR)).rejects.toThrow(/approving review/);
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'blocked' });
  });

  it('never blocks the ticket awaiting a human merge', async () => {
    await started({ mergePolicy: 'never' });
    await expect(h.runner.merge('s1', PR)).rejects.toThrow(/awaiting human merge/);
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'blocked', reason: 'awaiting human merge' });
    expect(h.github.merge).not.toHaveBeenCalled();
  });

  it("blocks a PR outside the loop's repository without reading it", async () => {
    await started({ mergePolicy: 'green-ci' });
    await expect(h.runner.merge('s1', 'https://github.com/someone-else/app/pull/9')).rejects.toThrow(
      /not in this loop/
    );
    expect(h.github.snapshot).not.toHaveBeenCalled();
    expect(h.github.merge).not.toHaveBeenCalled();
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'blocked' });
  });

  it("blocks another green PR in the loop's repository: only the run's own PR merges", async () => {
    await started({ mergePolicy: 'green-ci' });
    h.github.snapshot.mockResolvedValueOnce(
      snapshot({ headRefName: 'someone/else', mergeStateStatus: 'CLEAN', checks: [check('Build', 'pass')] })
    );
    await expect(h.runner.merge('s1', PR)).rejects.toThrow(/not this run's PR/);
    expect(h.github.merge).not.toHaveBeenCalled();
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'blocked' });
  });

  it('blocks rather than letting the turn finish unmerged when the PR cannot be read', async () => {
    await started();
    h.github.snapshot.mockRejectedValueOnce(new Error('gh: rate limited'));
    await expect(h.runner.merge('s1', PR)).rejects.toThrow(/stop here/);
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'blocked', reason: expect.stringMatching(/rate limited/) });
  });

  it('refuses a held PR in every mode', async () => {
    await started({ mergePolicy: 'green-ci' });
    h.setLabels(['Needs-Approval']);
    await expect(h.runner.merge('s1', PR)).rejects.toThrow(/Needs-Approval/);
    expect(h.github.merge).not.toHaveBeenCalled();
  });

  it('keeps the default hold labels when the claim serves none', async () => {
    await started({ mergePolicy: 'green-ci', guards: { holdLabels: [] } });
    h.setLabels(['hold']);
    await expect(h.runner.merge('s1', PR)).rejects.toThrow(/"hold"/);
    expect(h.github.merge).not.toHaveBeenCalled();
  });

  it("blocks with GitHub's reason when GitHub refuses the merge", async () => {
    await started();
    h.github.merge.mockRejectedValue(new Error('Base branch was modified'));
    await expect(h.runner.merge('s1', PR)).rejects.toThrow(/Base branch was modified/);
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({ reason: 'GitHub refused the merge: Base branch was modified' });
  });

  it('blocks on a failed deploy, then on a failed smoke, and advances when both pass', async () => {
    const guards = { deployWorkflow: 'deploy.yml', smoke: { url: 'https://app.example.com/health' } };
    await started({ guards });
    h.setDeploy('failure');
    await h.runner.merge('s1', PR);
    h.done();
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({
      outcome: 'blocked',
      reason: expect.stringMatching(/deploy did not reach prod/),
    });

    await started({ guards });
    h.setSmoke(500);
    await h.runner.merge('s1', PR);
    h.done();
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({
      outcome: 'blocked',
      reason: expect.stringMatching(/smoke check failed/),
    });

    await started({ guards });
    await h.runner.merge('s1', PR);
    h.done();
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({ outcome: 'advanced' });
  });

  it('never runs a smoke command from the web claim; the merged ticket goes to the user', async () => {
    await started({ guards: { smoke: { command: 'curl -sf https://app.example.com/health' } } });
    await h.runner.merge('s1', PR);
    h.done();
    await h.settled();
    expect(h.smokeRun).not.toHaveBeenCalled();
    expect(h.completed[0].outcome).toMatchObject({
      outcome: 'blocked',
      reason: expect.stringMatching(/smoke command is set on the web.*curl -sf/),
    });
  });

  it('advances a merge-queue merge only once the PR has merged', async () => {
    await started();
    const queued = snapshot({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      checks: [check('Build', 'pass')],
      nodeId: 'PR_1',
      mergeQueue: { enabled: true },
    });
    h.setPr(queued);
    expect(await h.runner.merge('s1', PR)).toMatch(/merge queue/);
    h.setQueued('OPEN');
    h.done();
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({
      outcome: 'blocked',
      reason: expect.stringMatching(/did not merge from the merge queue/),
    });

    await h.runner.tick();
    h.github.snapshot.mockResolvedValueOnce({ ...queued, headRefName: 'b4m/s2' });
    expect(await h.runner.merge('s2', PR)).toMatch(/merge queue/);
    h.setQueued('MERGED');
    h.done('s2');
    await vi.waitFor(() => expect(h.completed).toHaveLength(2));
    expect(h.completed[1].outcome).toMatchObject({ outcome: 'advanced' });
  });

  it('blocks rather than leaving the claim open when a post-merge check throws', async () => {
    await started({ guards: { deployWorkflow: 'deploy.yml' } });
    await h.runner.merge('s1', PR);
    h.gh.mockRejectedValue(new Error('gh not found'));
    h.done();
    await h.settled();
    expect(h.completed[0].outcome).toMatchObject({
      outcome: 'blocked',
      reason: expect.stringMatching(/post-merge check failed/),
    });
  });
});

describe('LoopRunner pacing', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    h = harness();
    await h.approve();
  });

  it('runs a claim pass as soon as a lane frees, not at the next poll', async () => {
    h.runner.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.client.claim).toHaveBeenCalledTimes(1);
    h.done();
    await vi.waitFor(() => expect(h.client.claim).toHaveBeenCalledTimes(2));
    expect(h.completed).toHaveLength(1);
  });

  it(`polls every ${RUNNER_MS.claimPoll / 1000}s with a free lane, and never slower when idle`, async () => {
    h.runner.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.runner.busy).toBe(1);
    await vi.advanceTimersByTimeAsync(RUNNER_MS.claimPoll);
    expect(h.client.listTickets).toHaveBeenCalledTimes(2);

    await h.runner.releaseAll();
    h.tickets.length = 0;
    vi.mocked(h.client.listTickets).mockClear();
    h.runner.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.client.listTickets).toHaveBeenCalledTimes(1);
    // Nothing to claim and no focus: still every 10 s, poll after poll.
    for (let polls = 2; polls <= 6; polls++) {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.client.listTickets).toHaveBeenCalledTimes(polls);
    }
  });

  it('retries a failing server every 10 s at most', async () => {
    h.tickets.length = 0;
    vi.mocked(h.client.listTickets).mockRejectedValue(new Error('server down'));
    h.runner.start();
    await vi.advanceTimersByTimeAsync(0);
    for (let polls = 2; polls <= 6; polls++) {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.client.listTickets).toHaveBeenCalledTimes(polls);
    }
    expect(h.runner.state().error).toBe('server down');
  });
});

describe('LoopRunner worktree collection', () => {
  it('removes only recorded worktrees: finished without a PR, or past the age limit', async () => {
    h = harness();
    const base = { directory: '/repo', ticketId: 't' };
    await h.store.recordWorktree({
      ...base,
      sessionId: 'a',
      path: '/w/a',
      branch: 'b4m/a',
      createdAt: new Date(1_000_000).toISOString(),
      finishedAt: 'x',
    });
    await h.store.recordWorktree({
      ...base,
      sessionId: 'b',
      path: '/w/b',
      branch: 'b4m/b',
      createdAt: new Date(1_000_000).toISOString(),
      finishedAt: 'x',
    });
    await h.store.recordWorktree({
      ...base,
      sessionId: 'c',
      path: '/w/c',
      branch: 'b4m/c',
      createdAt: new Date(0 - 8 * 86_400_000).toISOString(),
    });
    h.github.findOpenForBranch.mockImplementation(async (_cwd: string, branch: string) =>
      branch === 'b4m/b' ? PR : null
    );
    await h.runner.collectWorktrees();
    expect(h.chat.removeWorktrees.mock.calls).toEqual([
      ['/repo', ['/w/a']],
      ['/repo', ['/w/c']],
    ]);
    expect((await h.store.worktrees()).map(entry => entry.sessionId)).toEqual(['b']);
    expect(h.chat.deleteSession).not.toHaveBeenCalledWith('user-session', expect.anything());
  });

  it('leaves a session the user typed into, and forgets its record', async () => {
    h = harness();
    await h.store.recordWorktree({
      directory: '/repo',
      ticketId: 't',
      sessionId: 'typed',
      path: '/w/typed',
      branch: 'b4m/typed',
      createdAt: new Date(1_000_000).toISOString(),
      finishedAt: 'x',
    });
    h.sessions.set('typed', {
      id: 'typed',
      messages: [{ id: 'm', role: 'user', content: 'hold on', createdAt: 'x' }],
    } as unknown as ChatSession);
    await h.runner.collectWorktrees();
    expect(h.chat.deleteSession).not.toHaveBeenCalled();
    expect(h.chat.removeWorktrees).not.toHaveBeenCalled();
    expect(await h.store.worktrees()).toEqual([]);
  });
});

describe('claimFingerprint', () => {
  it('ignores the per-render nonce of an untrusted skill body', async () => {
    const { wrapUntrustedSkillBody } = await import('@bike4mind/common');
    const { claimFingerprint } = await import('./LoopRunner');
    const claimWith = (skill: string) =>
      ({
        prompt: `Goal\n\n${skill}\n\n---\nYou are running as one scheduled run of a recurring loop.`,
        tools: [],
        stage: 'build',
      }) as unknown as Parameters<typeof claimFingerprint>[0];
    const a = claimFingerprint(claimWith(wrapUntrustedSkillBody('s', 'body', 'another user')));
    const b = claimFingerprint(claimWith(wrapUntrustedSkillBody('s', 'body', 'another user')));
    const changed = claimFingerprint(claimWith(wrapUntrustedSkillBody('s', 'other body', 'another user')));
    expect(a).toBe(b);
    expect(a).not.toBe(changed);
    // Only the 16 hex characters a real nonce has are ignored; any other marker is part of the text.
    expect(claimFingerprint(claimWith('<<<UNTRUSTED_SKILL_CONTENT a>>>'))).not.toBe(
      claimFingerprint(claimWith('<<<UNTRUSTED_SKILL_CONTENT b>>>'))
    );
  });
});
