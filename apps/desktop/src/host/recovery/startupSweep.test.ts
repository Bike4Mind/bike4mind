import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_STOPPED_STOP, type ChatMessage } from '@shared/chat';
import { MISSING_TASK_RESULT_REASON } from '@shared/agentState';
import { pendingDecisionsOf } from '@shared/pendingDecisions';
import type { WorkerTask } from '@shared/orchestration';
import { INTERRUPTED_CALL_ERROR } from '../../main/chat/interruptedWork';
import { type ScopeRecovery, SessionStore } from '../../main/chat/SessionStore';
import { type SessionScope, sessionScopeKey } from '../../main/chat/sessionScope';
import { openedLine, settledLine } from '../../main/chat/tools/approvalJournal';
import { startupSweep, type StartupSweepReport } from './startupSweep';

// Counts transcript reads, to prove the sweep opens only the sessions it has to.
const reads = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      reads.paths.push(String(args[0]));
      return actual.readFile(...args);
    }) as typeof actual.readFile,
  };
});

const MODEL = 'test-model';
const SCOPE: SessionScope = { environmentUrl: 'http://localhost:3000', accountId: 'account-one' };
const SWEPT_AT = new Date('2026-11-30T12:00:00.000Z');

const contract = {
  version: 1 as const,
  outcome: 'Bounded task',
  rationale: 'Focused scope',
  role: 'implementation' as const,
  paths: [],
  contextReferences: [],
  ownedChanges: [],
  coordinationConstraints: [],
  nonGoals: [],
  acceptanceCriteria: ['Observed result'],
  verification: [],
  assumptions: [],
  escalationConditions: [],
};

function workerTask(status: 'running' | 'queued' | 'canceled'): WorkerTask {
  return {
    version: 1,
    contract,
    automaticUpgrades: 0,
    resolvedDecisions: [],
    attempts: [{ id: 'attempt', model: MODEL, startedAt: '2026-11-19', trigger: 'initial' }],
    state: status === 'canceled' ? { status, reason: 'Stopped by the user' } : { status },
  };
}

const prompt = (id: string, content = 'Do the thing'): ChatMessage => ({
  id,
  role: 'user',
  content,
  createdAt: '2026-11-30T11:00:00.000Z',
});

const reply = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: 'assistant',
  content: 'Done.',
  createdAt: '2026-11-30T11:00:05.000Z',
  ...extra,
});

describe('startupSweep', () => {
  let root: string;
  let scopeDirectory: string;
  /** The run that stopped: writes sessions and journals, and never sweeps. */
  let crashed: SessionStore;
  let reports: StartupSweepReport[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'b4m-sweep-'));
    scopeDirectory = join(root, sessionScopeKey(SCOPE));
    crashed = new SessionStore(root, MODEL, 'launch-crashed', () => SCOPE);
    reports = [];
    reads.paths = [];
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** The next start: a store that sweeps each scope before first using it. */
  function restart(launchId = 'launch-next'): SessionStore {
    const recovery: ScopeRecovery = async scope => {
      reports.push(await startupSweep(scope, { logger: { warn: () => undefined }, now: () => SWEPT_AT }));
    };
    return new SessionStore(root, MODEL, launchId, () => SCOPE, undefined, undefined, undefined, recovery);
  }

  async function session(messages: ChatMessage[], options: { task?: WorkerTask } = {}): Promise<{ id: string }> {
    const created = await crashed.create(
      MODEL,
      options.task
        ? {
            workerSelection: { role: 'implementation', effectiveModel: MODEL, source: 'override', rootRunId: 'run' },
            workerTask: options.task,
          }
        : undefined
    );
    for (const message of messages) await crashed.appendMessage(created.id, message);
    return created;
  }

  async function snapshot(id: string): Promise<{ bytes: string; mtimeMs: number }> {
    const path = join(scopeDirectory, `${id}.json`);
    return { bytes: await readFile(path, 'utf8'), mtimeMs: (await stat(path)).mtimeMs };
  }

  async function journalFiles(): Promise<string[]> {
    return readdir(join(scopeDirectory, '.approval-journal')).catch(() => []);
  }

  it('marks a turn the host stopped under as interrupted, with Continue on offer', async () => {
    const { id } = await session([prompt('p1')]);

    const store = restart();
    const swept = await store.get(id);

    expect(swept?.messages.at(-1)).toEqual({
      id: 'host-stopped-p1',
      role: 'assistant',
      content: '',
      stopReason: HOST_STOPPED_STOP,
      createdAt: SWEPT_AT.toISOString(),
    });
    expect(pendingDecisionsOf({ session: { id, workerTask: undefined }, messages: swept?.messages })).toEqual([
      expect.objectContaining({ kind: 'stopped', stopReason: HOST_STOPPED_STOP }),
    ]);
    expect(reports).toEqual([{ settled: 1, notices: 0, blockedTasks: [] }]);
  });

  it('fails a tool call the stored reply left running or waiting', async () => {
    const { id } = await session([
      prompt('p1'),
      reply('r1', {
        toolCalls: [
          { id: 'c1', name: 'bash_execute', input: {}, status: 'done' },
          { id: 'c2', name: 'bash_execute', input: {}, status: 'running' },
          { id: 'c3', name: 'write_file', input: {}, status: 'awaiting-approval', approvalId: 'gone' },
        ],
      }),
    ]);

    const swept = await restart().get(id);

    const last = swept?.messages.at(-1);
    expect(last?.stopReason).toBe(HOST_STOPPED_STOP);
    expect(last?.toolCalls?.map(call => [call.status, call.error])).toEqual([
      ['done', undefined],
      ['error', INTERRUPTED_CALL_ERROR],
      ['error', INTERRUPTED_CALL_ERROR],
    ]);
  });

  it('turns an approval card left open into a notice naming its tool, before the interrupted reply', async () => {
    const { id } = await session([prompt('p1')]);
    await crashed.appendApprovalJournal(
      id,
      openedLine({ approvalId: 'a1', tool: 'bash_execute', question: false, openedAt: '2026-11-30T11:00:01Z' }) +
        openedLine({ approvalId: 'a2', tool: 'ask_user', question: true, openedAt: '2026-11-30T11:00:02Z' }) +
        openedLine({ approvalId: 'a3', tool: 'write_file', question: false, openedAt: '2026-11-30T11:00:03Z' }) +
        settledLine('a3')
    );

    const swept = await restart().get(id);

    const notices = swept?.messages.filter(message => message.system) ?? [];
    expect(notices.every(message => message.hostStopped)).toBe(true);
    expect(notices.map(message => [message.id, message.display])).toEqual([
      [
        'host-stopped-approval-a1',
        'The host stopped while `bash_execute` was waiting for your approval, so it did not run.',
      ],
      [
        'host-stopped-approval-a2',
        'The host stopped while `ask_user` was waiting for your answer, so it was never answered.',
      ],
    ]);
    expect(swept?.messages.at(-1)?.stopReason).toBe(HOST_STOPPED_STOP);
    expect(await journalFiles()).toEqual([]);
    expect(reports).toEqual([{ settled: 1, notices: 2, blockedTasks: [] }]);
  });

  it('settles a worker task left running the way a turn that ended without a result does', async () => {
    const { id } = await session([prompt('p1'), reply('r1')], { task: workerTask('running') });

    const swept = await restart().get(id);

    expect(swept?.workerTask?.state).toEqual({
      status: 'blocked',
      reason: MISSING_TASK_RESULT_REASON,
      evidence: [expect.any(String)],
    });
    // The transcript itself had finished, so it is left as it was.
    expect(swept?.messages.map(message => message.id)).toEqual(['p1', 'r1']);
    // Named, so its parent can be told once this run is serving.
    expect(reports).toEqual([{ settled: 1, notices: 0, blockedTasks: [id] }]);
  });

  it('turns a torn journal line into a notice rather than failing the start', async () => {
    const { id } = await session([prompt('p1'), reply('r1')]);
    await crashed.appendApprovalJournal(
      id,
      openedLine({ approvalId: 'a1', tool: 'bash_execute', question: false, openedAt: '2026-11-30T11:00:01Z' }) +
        settledLine('a1') +
        '{"opened":"a2","tool":"bash_ex'
    );

    const store = restart();
    const listed = await store.list();
    const swept = await store.get(id);

    expect(listed.map(summary => summary.id)).toEqual([id]);
    expect(swept?.messages.at(-1)).toMatchObject({
      role: 'user',
      system: true,
      display: expect.stringContaining('could not be read'),
    });
    expect(await journalFiles()).toEqual([]);
  });

  it('keeps Continue on a paused turn whose resumed run stopped at an approval card', async () => {
    // A resumed turn stores nothing until it settles, so the paused reply is still last.
    const { id } = await session([prompt('p1'), reply('r1', { stopReason: 'session_expired' })]);
    await crashed.appendApprovalJournal(
      id,
      openedLine({ approvalId: 'a1', tool: 'bash_execute', question: false, openedAt: '2026-11-30T11:00:01Z' })
    );

    const swept = await restart().get(id);

    expect(swept?.messages.map(message => message.id)).toEqual(['p1', 'host-stopped-approval-a1', 'r1']);
    expect(pendingDecisionsOf({ session: { id, workerTask: undefined }, messages: swept?.messages })).toEqual([
      expect.objectContaining({ kind: 'stopped', stopReason: 'session_expired' }),
    ]);
  });

  it('does not claim a card did not run when the line that settled it may be the torn one', async () => {
    const { id } = await session([prompt('p1'), reply('r1')]);
    await crashed.appendApprovalJournal(
      id,
      openedLine({ approvalId: 'a1', tool: 'bash_execute', question: false, openedAt: '2026-11-30T11:00:01Z' }) +
        '{"settled":"a'
    );

    const swept = await restart().get(id);

    expect(swept?.messages.find(message => message.id === 'host-stopped-approval-a1')?.display).toBe(
      'The host stopped while `bash_execute` was waiting for your approval, so it may not have run.'
    );
  });

  it('sweeps a session the previous release indexed, which recorded nothing about work in flight', async () => {
    const interrupted = await session([prompt('p1')]);
    const answered = await session([prompt('p2'), reply('r2')]);
    await crashed.list();
    // The index as the previous release wrote it: same version and entries, no `inFlight`.
    const indexPath = join(scopeDirectory, '.summary-index');
    const index = JSON.parse(await readFile(indexPath, 'utf8')) as { entries: Record<string, Record<string, unknown>> };
    for (const entry of Object.values(index.entries)) delete entry.inFlight;
    await writeFile(indexPath, JSON.stringify(index));
    const answeredBefore = await snapshot(answered.id);

    const store = restart();
    const listed = await store.list();

    expect(listed.map(summary => summary.id).sort()).toEqual([interrupted.id, answered.id].sort());
    expect((await store.get(interrupted.id))?.messages.at(-1)?.stopReason).toBe(HOST_STOPPED_STOP);
    expect(await snapshot(answered.id)).toEqual(answeredBefore);
    expect(reports).toEqual([{ settled: 1, notices: 0, blockedTasks: [] }]);
  });

  it('drops the journal of a conversation that no longer exists', async () => {
    await crashed.appendApprovalJournal(
      'deleted-session',
      openedLine({ approvalId: 'a1', tool: 'bash_execute', question: false, openedAt: '2026-11-30T11:00:01Z' })
    );

    await restart().list();

    expect(await journalFiles()).toEqual([]);
  });

  it('changes nothing when it runs again, even after stopping before it deleted a journal', async () => {
    const interrupted = await session([prompt('p1')]);
    const task = await session([prompt('p2')], { task: workerTask('queued') });
    const journal = openedLine({ approvalId: 'a1', tool: 'bash_execute', question: false, openedAt: 'now' }) + '{torn';
    await crashed.appendApprovalJournal(interrupted.id, journal);

    await restart('launch-two').list();
    const after = [await snapshot(interrupted.id), await snapshot(task.id)];
    // As if the first sweep had stopped between storing its notices and deleting the journal.
    await crashed.appendApprovalJournal(interrupted.id, journal);
    await restart('launch-three').list();

    expect([await snapshot(interrupted.id), await snapshot(task.id)]).toEqual(after);
    expect(reports.at(-1)).toEqual({ settled: 0, notices: 0, blockedTasks: [] });
    expect(await journalFiles()).toEqual([]);
  });

  it('leaves clean sessions byte for byte, and never reopens one it has indexed', async () => {
    const answered = await session([prompt('p1'), reply('r1')]);
    const empty = await session([]);
    const finishedTask = await session([prompt('p2'), reply('r2')], { task: workerTask('canceled') });
    const stopped = await session([prompt('p3'), reply('r3', { stopReason: 'aborted' })]);
    const noticeLast = await session([
      prompt('p4'),
      reply('r4'),
      { id: 'n1', role: 'user', system: true, content: 'note', createdAt: '2026-11-30T11:00:06.000Z' },
    ]);
    // Imported and never continued here: the source owns it, and may still be replying to it.
    const imported = { id: 'imported-web-chat' };
    await writeFile(
      join(scopeDirectory, `${imported.id}.json`),
      JSON.stringify({
        id: imported.id,
        title: 'From the web',
        model: MODEL,
        createdAt: '2026-11-30T10:00:00.000Z',
        updatedAt: '2026-11-30T10:00:00.000Z',
        importOrigin: { kind: 'b4m-web', sourceId: 'notebook', importedAt: 'then', sourceUpdatedAt: 'then' },
        messages: [prompt('web-p1')],
      })
    );
    const clean = [answered, empty, finishedTask, stopped, noticeLast, imported];
    const before = await Promise.all(clean.map(({ id }) => snapshot(id)));

    await restart('launch-two').list();
    expect(await Promise.all(clean.map(({ id }) => snapshot(id)))).toEqual(before);
    expect(reports).toEqual([{ settled: 0, notices: 0, blockedTasks: [] }]);

    reads.paths = [];
    await restart('launch-three').get(answered.id);
    const transcriptsRead = reads.paths.filter(path => path.startsWith(scopeDirectory) && path.endsWith('.json'));
    // The one get() above, and no sweep read at all.
    expect(transcriptsRead).toEqual([join(scopeDirectory, `${answered.id}.json`)]);
    expect(await Promise.all(clean.map(({ id }) => snapshot(id)))).toEqual(before);
  });

  describe('with a turn marker', () => {
    const notice = (id: string): ChatMessage => ({
      id,
      role: 'user',
      system: true,
      relay: { fromSessionId: 'child', fromTitle: 'Child', hops: 1 },
      content: 'The session you started has finished.',
      createdAt: '2026-11-30T11:00:06.000Z',
    });
    const marker = (replyId: string) => JSON.stringify({ replyId, startedAt: '2026-11-30T11:00:07.000Z' });
    const markerFiles = () => readdir(join(scopeDirectory, '.turns')).catch(() => [] as string[]);

    it('marks a turn an app notice started as interrupted, which the transcript alone cannot show', async () => {
      const { id } = await session([prompt('p1'), reply('r1'), notice('n1')]);
      await crashed.writeTurnMarker(id, marker('r2'));

      const swept = await restart().get(id);

      expect(swept?.messages.at(-1)).toEqual({
        id: 'r2',
        role: 'assistant',
        content: '',
        stopReason: HOST_STOPPED_STOP,
        createdAt: SWEPT_AT.toISOString(),
      });
      expect(pendingDecisionsOf({ session: { id, workerTask: undefined }, messages: swept?.messages })).toEqual([
        expect.objectContaining({ kind: 'stopped', stopReason: HOST_STOPPED_STOP }),
      ]);
      expect(await markerFiles()).toEqual([]);
    });

    it('names the interrupted reply after the marker, for a stop before the turn stored anything', async () => {
      const { id } = await session([prompt('p1')]);
      await crashed.writeTurnMarker(id, marker('r1'));

      const swept = await restart().get(id);

      expect(swept?.messages.map(message => [message.id, message.stopReason])).toEqual([
        ['p1', undefined],
        ['r1', HOST_STOPPED_STOP],
      ]);
      expect(reports).toEqual([{ settled: 1, notices: 0, blockedTasks: [] }]);
    });

    it('only removes the marker of a turn whose reply was stored before the host stopped', async () => {
      const { id } = await session([prompt('p1'), reply('r1')]);
      await crashed.writeTurnMarker(id, marker('r1'));
      const before = await snapshot(id);

      await restart().list();

      expect(await snapshot(id)).toEqual(before);
      expect(reports).toEqual([{ settled: 0, notices: 0, blockedTasks: [] }]);
      expect(await markerFiles()).toEqual([]);
    });

    it('takes a marker it cannot read as a reply in flight it cannot name, and starts normally', async () => {
      const torn = await session([prompt('p1'), reply('r1'), notice('n1')]);
      const unfinished = await session([prompt('p2')]);
      const answered = await session([prompt('p3'), reply('r3')]);
      await mkdir(join(scopeDirectory, '.turns'), { recursive: true });
      await writeFile(join(scopeDirectory, '.turns', `${torn.id}.json`), '{"replyId":');
      await writeFile(join(scopeDirectory, '.turns', `${unfinished.id}.json.tmp`), '{"rep');
      await writeFile(join(scopeDirectory, '.turns', `${answered.id}.json`), 'not json');
      const answeredBefore = await snapshot(answered.id);

      const store = restart();

      expect((await store.get(torn.id))?.messages.at(-1)).toMatchObject({
        id: 'host-stopped-n1',
        stopReason: HOST_STOPPED_STOP,
      });
      expect((await store.get(unfinished.id))?.messages.at(-1)).toMatchObject({
        id: 'host-stopped-p2',
        stopReason: HOST_STOPPED_STOP,
      });
      // Already ends on a reply, so there is no turn left looking busy.
      expect(await snapshot(answered.id)).toEqual(answeredBefore);
      expect(await markerFiles()).toEqual([]);
    });

    it('blocks a worker task its marker shows was mid-turn', async () => {
      const { id } = await session([prompt('p1')], { task: workerTask('running') });
      await crashed.writeTurnMarker(id, marker('r1'));

      const swept = await restart().get(id);

      expect(swept?.workerTask?.state).toMatchObject({ status: 'blocked', reason: MISSING_TASK_RESULT_REASON });
      expect(reports).toEqual([{ settled: 1, notices: 0, blockedTasks: [id] }]);
    });

    it('removes the marker of a conversation that no longer exists', async () => {
      await crashed.writeTurnMarker('deleted-session', marker('r1'));

      await restart().list();

      expect(await markerFiles()).toEqual([]);
    });

    it('changes nothing when it runs again after stopping before it removed the marker', async () => {
      const { id } = await session([prompt('p1'), reply('r1'), notice('n1')]);
      await crashed.writeTurnMarker(id, marker('r2'));
      await restart('launch-two').list();
      const after = await snapshot(id);

      await crashed.writeTurnMarker(id, marker('r2'));
      await restart('launch-three').list();

      expect(await snapshot(id)).toEqual(after);
      expect(reports.at(-1)).toEqual({ settled: 0, notices: 0, blockedTasks: [] });
      expect(await markerFiles()).toEqual([]);
    });
  });
});
