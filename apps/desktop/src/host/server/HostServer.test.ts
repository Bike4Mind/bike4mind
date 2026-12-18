import { describe, expect, it, vi } from 'vitest';
import type { ChatSession, ChatSessionStatusEvent, ChatSessionSummary, ChatStreamEvent } from '@shared/chat';
import {
  HOST_ERROR_CODES,
  hostErrorData,
  hostMethods,
  hostRequest,
  type HostMethod,
  type HostNotification,
  type HostResponse,
  type HostResult,
} from '@shared/hostProtocol';
import type { SkillsScope, SkillsState } from '@shared/skills';
import { SessionEventLog } from '../../main/chat/SessionEventLog';
import { LocalUsageService, type LocalUsageServiceDeps } from '../../main/usage/LocalUsageService';
import type { CreateDirectoryResult } from '../fs/createDirectory';
import { HostEventRelay } from './HostEventRelay';
import { HostServer, pendingHostMethods, type HostServerRuntime } from './HostServer';

const summary = (id: string): ChatSessionSummary => ({ id, title: id }) as ChatSessionSummary;
const skillsState: SkillsState = {
  skills: [{ name: 'lint', description: 'Lint.', source: 'global', filePath: '/home/.claude/skills/lint/SKILL.md' }],
  projectDirectory: '/repo',
  untrustedProject: null,
};
const status = (sessionId: string): ChatSessionStatusEvent => ({ sessionId, status: 'processing' });
const token = (sessionId: string, text: string): ChatStreamEvent => ({
  type: 'delta',
  sessionId,
  messageId: 'm1',
  text,
});

const loopState = {
  sessionId: 's1',
  prompt: '/review',
  intervalMs: 300_000,
  phase: 'scheduled' as const,
  nextRunAt: 1_700_000_000_000,
};

function fakeRuntime(eventLog = new SessionEventLog({ epoch: 'epoch-1' })) {
  const runtime = {
    listSessions: vi.fn(async () => [summary('s1'), summary('s2')]),
    turnCursor: vi.fn((sessionId: string) => eventLog.turnCursor(sessionId, false)),
    listSessionPage: vi.fn(async () => ({ sessions: [summary('s1')], related: [], nextCursor: 'c1', total: 2 })),
    getSession: vi.fn(async (sessionId: string) =>
      sessionId === 'missing'
        ? null
        : ({
            id: sessionId,
            messages: [{ id: 'm1', role: 'assistant', rounds: [{ text: 'hi', sent: { prompt: 'secret' } }] }],
            eventCursor: eventLog.cursor(sessionId),
          } as unknown as ChatSession & { eventCursor: ReturnType<SessionEventLog['cursor']> })
    ),
    renameSession: vi.fn(async (sessionId: string, title: string) => ({ ...summary(sessionId), title })),
    deleteSession: vi.fn(async () => undefined),
    createSession: vi.fn(async () => summary('chat-1')),
    createCodeSession: vi.fn(async (request: { directory?: string }) =>
      request.directory === '/gone'
        ? { ok: false as const, error: 'That folder no longer exists' }
        : { ok: true as const, session: summary('code-1') }
    ),
    setSessionArchived: vi.fn(
      async (
        sessionId: string,
        archived: boolean,
        decision?: { confirmed?: boolean; archiveChildIds?: readonly string[] }
      ): Promise<HostResult<'session/setArchived'>> =>
        sessionId === 'parent' && archived && !decision?.confirmed
          ? { summary: null, confirmationRequired: { parentTitle: 'Parent', finished: [], kept: [] } }
          : { summary: { ...summary(sessionId), archived } }
    ),
    deleteSessionTree: vi.fn(async (sessionId: string, nestedIds: readonly string[]) => ({
      deleted: [...nestedIds, sessionId],
      error: null as string | null,
    })),
    respondToApproval: vi.fn(),
    answerTaskDecision: vi.fn(async () => undefined),
    stopBackgroundProcess: vi.fn(async (sessionId: string, processId: string) =>
      processId === 'p1'
        ? { ok: true as const, process: { id: 'p1', sessionId, status: 'killed' } }
        : { ok: false as const, reason: 'notFound' as const }
    ),
    createDirectory: vi.fn(async (parent: string, name: string): Promise<CreateDirectoryResult> =>
      name.trim() === 'app'
        ? { ok: false, reason: 'exists', path: `${parent}/app` }
        : { ok: true, path: `${parent}/${name.trim()}` }
    ),
    browseDirectory: vi.fn(async (path?: string) =>
      path === '/gone'
        ? { ok: false as const, reason: 'notFound' as const, path: '/gone' }
        : {
            ok: true as const,
            listing: {
              path: '/home/dev',
              parent: '/home',
              entries: [{ name: 'repo', path: '/home/dev/repo', isGitRepository: true }],
              truncated: false,
            },
          }
    ),
    listRecentFolders: vi.fn(async () => [{ path: '/work', name: 'work' }]),
    sendMessage: vi.fn(async () => ({ ok: true as const })),
    stopReply: vi.fn(),
    sessionStatuses: vi.fn(() => [status('s1')]),
    draftDefaults: vi.fn(async () => ({ model: 'model-a', approvalMode: 'ask' })),
    listModels: vi.fn(async () => ({ models: [] })),
    clearContext: vi.fn(async (sessionId: string) =>
      sessionId === 'gone'
        ? { ok: false as const, error: 'That conversation no longer exists.' }
        : { ok: true as const, session: { id: sessionId } as ChatSession }
    ),
    compactContext: vi.fn(async (sessionId: string, _focus?: string) => ({
      ok: true as const,
      session: { id: sessionId } as ChatSession,
    })),
    setSessionPinned: vi.fn(async (sessionId: string, pinned: boolean) =>
      sessionId === 'gone' ? null : { ...summary(sessionId), pinned }
    ),
    actOnTask: vi.fn(async (sessionId: string, _action: unknown) => summary(sessionId)),
    setSessionHistory: vi.fn(async (sessionId: string, enabled: boolean) =>
      sessionId === 'gone' ? null : { ...summary(sessionId), historyEnabled: enabled }
    ),
    searchHistory: vi.fn((_query: string, _limit?: number) => [
      {
        id: 'h1',
        kind: 'session' as const,
        sessionId: 's1',
        title: 'Moon',
        snippet: 'a <mark>moon</mark>',
        capturedAt: 't',
      },
    ]),
    hasHistory: true,
    searchMessages: vi.fn((_query: string, _mode: string, _limit?: number) => ({ messages: [], pages: [] })),
    messageSearchState: vi.fn(() => ({ enabled: false, explicit: false, nudgeDismissed: false })),
    setMessageSearch: vi.fn(async (patch: { enabled?: boolean; nudgeDismissed?: true }) => ({
      enabled: patch.enabled ?? false,
      explicit: patch.enabled !== undefined,
      nudgeDismissed: patch.nudgeDismissed ?? false,
    })),
    listBackgroundProcesses: vi.fn((sessionId: string) => [
      { id: 'p1', sessionId, command: 'pnpm dev', cwd: '/repo', status: 'running', startedAt: 't' },
    ]),
    readBackgroundOutput: vi.fn((sessionId: string, processId: string, cursor?: number) =>
      processId === 'p9'
        ? null
        : {
            info: { id: processId, sessionId, status: 'running' },
            text: cursor === undefined ? 'tail' : 'more',
            cursor: 12,
            missed: 0,
          }
    ),
    moveToBackground: vi.fn((sessionId: string, callId: string) =>
      callId === 'gone'
        ? { ok: false as const, message: 'That command is no longer running.' }
        : { ok: true as const, process: { id: 'p2', sessionId, status: 'running' } }
    ),
    loopCommand: vi.fn(async (sessionId: string, command: string) =>
      command === 'bad'
        ? { ok: false as const, error: 'Invalid interval.' }
        : { ok: true as const, state: { ...loopState, sessionId }, notice: 'Loop started.' }
    ),
    getLoop: vi.fn((sessionId: string) => (sessionId === 'idle' ? null : { ...loopState, sessionId })),
    historyState: vi.fn(() => ({ entries: 7 })),
    clearHistory: vi.fn(() => ({ entries: 0 })),
    queuedMessages: vi.fn(async (sessionId: string) => [{ id: 'q1', sessionId }]),
    cancelQueued: vi.fn(),
    sendQueuedNow: vi.fn(),
    forgetRecentFolder: vi.fn(async () => []),
    inspectProject: vi.fn(async (directory: string) => ({ directory, isRepository: false, branches: [] })),
    listSkills: vi.fn(async (_scope: SkillsScope) => skillsState),
    setProjectSkillsTrusted: vi.fn(async (_scope: SkillsScope, _trusted: boolean, _expected: string) => skillsState),
    contextNotices: vi.fn((sessionId: string) =>
      sessionId === 's1' ? [{ kind: 'run-budget' as const, message: 'At 80%' }] : []
    ),
    listTaskDecisions: vi.fn(async () => [
      { sessionId: 's1', rootId: 'r1', title: 'Fix it', decision: { kind: 'stopped' as const } },
    ]),
    service: {
      eventsSince: (sessionId: string, after: { epoch: string; seq: number }) => eventLog.since(sessionId, after),
    },
    eventLog,
  };
  return runtime as typeof runtime & HostServerRuntime;
}

function serve(runtime = fakeRuntime()) {
  const warn = vi.fn();
  const relay = new HostEventRelay(error => {
    throw error;
  });
  const server = new HostServer(runtime, relay, { warn });
  const sink = relay.tee({
    streamEvent: () => undefined,
    sessionSummary: () => undefined,
    sessionStatus: () => undefined,
    queueChanged: () => undefined,
    taskDecisions: () => undefined,
    loopChanged: () => undefined,
    historyChanged: () => undefined,
    backgroundChanged: () => undefined,
  });
  const client = () => {
    const received: HostNotification[] = [];
    const connection = server.connect(message => received.push(message));
    let id = 0;
    const call = (method: string, params?: unknown): Promise<HostResponse> =>
      connection.handle(hostRequest(++id, method, params));
    return { received, call, connection };
  };
  return { runtime, server, sink, client, warn };
}

const resultOf = (response: HostResponse): unknown => {
  if (!('result' in response)) throw new Error(`Expected a result, got ${JSON.stringify(response.error)}`);
  return response.result;
};
const errorOf = (response: HostResponse) => {
  if (!('error' in response)) throw new Error('Expected an error');
  return response.error;
};

describe('HostServer', () => {
  it('serves every protocol method, leaving none pending', () => {
    expect(pendingHostMethods).toEqual([]);
  });

  it('answers an unknown method with method not found', async () => {
    const response = await serve().client().call('session/explode');
    expect(response).toMatchObject({ id: 1, error: { code: HOST_ERROR_CODES.methodNotFound } });
  });

  const invalidParams: Array<[Exclude<HostMethod, (typeof pendingHostMethods)[number]>, unknown]> = [
    ['session/get', { sessionId: 7 }],
    ['session/rename', { sessionId: 's1' }],
    ['session/delete', {}],
    ['session/delete', { sessionId: 's1', allowDiscard: 'yes' }],
    ['session/deleteTree', { sessionId: 's1', nestedIds: 'c1' }],
    ['session/create', 'nope'],
    ['session/setArchived', { sessionId: 's1' }],
    ['request/respond', { kind: 'approval', requestId: 'r1' }],
    ['request/respond', { kind: 'taskDecision', requestId: 'r1', answer: { decision: 'once' } }],
    ['background/stop', { sessionId: 's1' }],
    ['background/list', { sessionId: 's1', extra: 1 }],
    ['background/read', { sessionId: 's1', processId: 'p1', cursor: -1 }],
    ['background/moveToBackground', { sessionId: 's1' }],
    ['loop/command', { sessionId: 's1' }],
    ['loop/get', { sessionId: 's1', extra: 1 }],
    ['fs/browse', { path: 3 }],
    ['fs/createDirectory', { parent: '/home/dev' }],
    ['fs/createDirectory', { parent: '/home/dev', name: '' }],
    ['project/recent', 'all'],
    ['session/subscribe', { sessionId: 's1', after: { epoch: '', seq: 0 } }],
    ['session/unsubscribe', {}],
    ['turn/send', { sessionId: 's1' }],
    ['turn/stop', null],
    ['queue/list', {}],
    ['queue/cancel', { sessionId: 's1' }],
    ['queue/sendNow', { queuedId: 'q1' }],
    ['model/list', { force: 'remote' }],
    ['session/list', 'all'],
    ['session/page', { limit: 'ten' }],
    ['session/statuses', 3],
    ['draft/defaults', []],
    ['taskDecision/list', 'all'],
    ['project/forgetRecent', {}],
    ['project/inspect', { directory: 3 }],
    ['host/initialize', { clientId: 'c1' }],
    ['host/info', 'now'],
    ['host/auth/start', 3],
    ['host/auth/status', []],
    ['session/configure', { sessionId: 's1', patch: { model: 'm', unknown: 1 } }],
    ['turn/continue', {}],
    ['turn/edit', { sessionId: 's1', messageId: 'm1' }],
    ['turn/regenerate', { sessionId: 's1', messageId: 3 }],
    ['session/clearContext', { sessionId: 's1', extra: 1 }],
    ['session/compact', { sessionId: 's1', focus: 3 }],
    ['session/setPinned', { sessionId: 's1' }],
    ['task/action', { sessionId: 's1', action: { kind: 'report', report: { status: 'blocked' } } }],
    ['history/setForSession', { sessionId: 's1' }],
    ['history/search', { query: 'moon', limit: 0 }],
    ['history/search', { query: 3 }],
    ['history/state', { extra: 1 }],
    ['history/clear', { extra: 1 }],
    ['history/searchMessages', { query: 'moon', mode: 'notes' }],
    ['history/messageSearch', { extra: 1 }],
    ['history/setMessageSearch', { nudgeDismissed: false }],
    ['client/focus', { extra: 1 }],
    ['session/turnCursor', { sessionId: '' }],
    ['usage/local', { window: 'last-year' }],
    ['skills/list', { scope: { sessionId: 's1', draftDirectory: '/repo' } }],
    ['skills/list', { scope: {} }],
    ['skills/setProjectTrusted', { scope: { sessionId: 's1' }, trusted: 'yes', expectedProjectDirectory: '/repo' }],
    ['skills/setProjectTrusted', { scope: { sessionId: 's1' }, trusted: true, expectedProjectDirectory: '' }],
    ['attachment/uploadBegin', { sessionId: 's1', name: 'a.txt' }],
    ['attachment/uploadBeginTruncated', { sessionId: 's1', name: 'a.txt', byteSize: 1 }],
    ['attachment/uploadChunk', { uploadId: 'u1', index: -1, data: 'aGk=' }],
    ['attachment/uploadCommit', { uploadId: 'u1', sha256: 'short' }],
    ['attachment/uploadAbort', {}],
    ['attachment/read', { sessionId: 's1' }],
    ['attachment/discard', { attachmentId: 'a1' }],
    ['attachment/copyDraft', { draftId: 's1', sessionId: 's2', attachmentIds: [] }],
    ['attachment/discardDraft', { draftId: 'not-a-draft' }],
    ['attachment/fromMedia', { sessionId: 's1', ref: { source: 'remote', url: 'https://x.test/a.png' } }],
    ['attachment/fromPath', { sessionId: 's1', path: 'x'.repeat(2000) }],
  ];
  it.each(invalidParams)('rejects invalid params for %s without calling the runtime', async (method, params) => {
    const { client, runtime } = serve();
    const response = await client().call(method, params);
    expect(errorOf(response).code).toBe(HOST_ERROR_CODES.invalidParams);
    for (const fn of Object.values(runtime)) if (vi.isMockFunction(fn)) expect(fn).not.toHaveBeenCalled();
  });

  it('answers session/configure of an unknown session with sessionNotFound', async () => {
    const runtime = Object.assign(fakeRuntime(), { configureSession: vi.fn(async () => null) });
    const response = await serve(runtime)
      .client()
      .call('session/configure', {
        sessionId: 'gone',
        patch: { approvalMode: 'auto' },
      });
    expect(errorOf(response).code).toBe(HOST_ERROR_CODES.sessionNotFound);
  });

  describe('skills', () => {
    it('lists through the runtime and wraps the state', async () => {
      const { client, runtime } = serve();
      expect(resultOf(await client().call('skills/list', { scope: { draftDirectory: '/repo' } }))).toEqual({
        state: skillsState,
      });
      expect(runtime.listSkills).toHaveBeenCalledExactlyOnceWith({ draftDirectory: '/repo' });
    });

    it('trusts a project through the runtime with the folder the picker showed', async () => {
      const { client, runtime } = serve();
      const params = { scope: { sessionId: 's1' }, trusted: true, expectedProjectDirectory: '/repo' };
      expect(resultOf(await client().call('skills/setProjectTrusted', params))).toEqual({ state: skillsState });
      expect(runtime.setProjectSkillsTrusted).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1' }, true, '/repo');
    });
  });

  describe('session actions', () => {
    it('clears and compacts through the runtime and answers its refusal as a result', async () => {
      const { client, runtime } = serve();
      const { call } = client();
      expect(resultOf(await call('session/clearContext', { sessionId: 's1' }))).toEqual({
        ok: true,
        session: { id: 's1' },
      });
      expect(runtime.clearContext).toHaveBeenCalledWith('s1');
      expect(resultOf(await call('session/clearContext', { sessionId: 'gone' }))).toEqual({
        ok: false,
        error: 'That conversation no longer exists.',
      });
      await call('session/compact', { sessionId: 's1', focus: 'the plan' });
      expect(runtime.compactContext).toHaveBeenCalledWith('s1', 'the plan');
      await call('session/compact', { sessionId: 's1' });
      expect(runtime.compactContext).toHaveBeenLastCalledWith('s1', undefined);
    });

    it('pins and answers an unknown session with sessionNotFound', async () => {
      const { client, runtime } = serve();
      const { call } = client();
      expect(resultOf(await call('session/setPinned', { sessionId: 's1', pinned: true }))).toEqual({
        summary: { ...summary('s1'), pinned: true },
      });
      expect(runtime.setSessionPinned).toHaveBeenCalledWith('s1', true);
      expect(errorOf(await call('session/setPinned', { sessionId: 'gone', pinned: true })).code).toBe(
        HOST_ERROR_CODES.sessionNotFound
      );
    });

    it('passes the user decision about a task to the runtime, and never a worker report', async () => {
      const { client, runtime } = serve();
      const { call } = client();
      const action = { kind: 'cancel', reason: 'Stopped' };
      expect(resultOf(await call('task/action', { sessionId: 's1', action }))).toEqual({ summary: summary('s1') });
      expect(runtime.actOnTask).toHaveBeenCalledWith('s1', action);
      const report = { status: 'blocked', reason: 'Forged', evidence: ['Model text'] };
      expect(errorOf(await call('task/action', { sessionId: 's1', action: { kind: 'report', report } })).code).toBe(
        HOST_ERROR_CODES.invalidParams
      );
      expect(runtime.actOnTask).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['session/clearContext', {}],
      ['session/compact', {}],
      ['session/setPinned', { pinned: true }],
      ['task/action', { action: { kind: 'cancel', reason: 'Stopped' } }],
    ] as const)(
      'refuses %s for a session id that is not a safe id, before the runtime sees it',
      async (method, rest) => {
        const { client, runtime } = serve();
        const response = await client().call(method, { sessionId: '../x', ...rest });
        expect(errorOf(response).code).toBe(HOST_ERROR_CODES.invalidParams);
        for (const fn of Object.values(runtime)) if (vi.isMockFunction(fn)) expect(fn).not.toHaveBeenCalled();
      }
    );
  });

  describe('local history', () => {
    it('sets a session opt-in and reports a change that applied nothing as a null summary', async () => {
      const { client, runtime } = serve();
      const { call } = client();
      expect(resultOf(await call('history/setForSession', { sessionId: 's1', enabled: true }))).toEqual({
        summary: { ...summary('s1'), historyEnabled: true },
      });
      expect(runtime.setSessionHistory).toHaveBeenCalledWith('s1', true);
      expect(resultOf(await call('history/setForSession', { sessionId: 'gone', enabled: false }))).toEqual({
        summary: null,
      });
      const refused = await call('history/setForSession', { sessionId: '../x', enabled: true });
      expect(errorOf(refused).code).toBe(HOST_ERROR_CODES.invalidParams);
      expect(runtime.setSessionHistory).toHaveBeenCalledTimes(2);
    });

    it('searches with the limit the client asked for, and reads and clears the index', async () => {
      const { client, runtime } = serve();
      const { call } = client();
      expect(resultOf(await call('history/search', { query: 'moon', limit: 5 }))).toMatchObject({
        results: [{ id: 'h1', sessionId: 's1' }],
      });
      expect(runtime.searchHistory).toHaveBeenCalledWith('moon', 5);
      await call('history/search', { query: 'moon' });
      expect(runtime.searchHistory).toHaveBeenLastCalledWith('moon', undefined);
      expect(resultOf(await call('history/state'))).toEqual({ state: { entries: 7 } });
      expect(resultOf(await call('history/clear'))).toEqual({ state: { entries: 0 } });
    });

    it('serves message search and its preference', async () => {
      const { client, runtime } = serve();
      const { call } = client();
      expect(resultOf(await call('history/searchMessages', { query: 'moon', mode: 'code', limit: 5 }))).toEqual({
        messages: [],
        pages: [],
      });
      expect(runtime.searchMessages).toHaveBeenCalledWith('moon', 'code', 5);
      expect(resultOf(await call('history/messageSearch'))).toEqual({
        state: { enabled: false, explicit: false, nudgeDismissed: false },
      });
      expect(resultOf(await call('history/setMessageSearch', { nudgeDismissed: true }))).toEqual({
        state: { enabled: false, explicit: false, nudgeDismissed: true },
      });
      expect(runtime.setMessageSearch).toHaveBeenCalledWith({ nudgeDismissed: true });
      await call('history/setMessageSearch', { enabled: true });
      expect(runtime.setMessageSearch).toHaveBeenLastCalledWith({ enabled: true });
    });

    it('broadcasts indexing progress and preference changes', () => {
      const { client, sink } = serve();
      const { received } = client();
      sink.historyIndexing?.({ done: 25, total: 40 });
      sink.messageSearchChanged?.({ enabled: true, explicit: true, nudgeDismissed: false });
      expect(received).toEqual([
        { jsonrpc: '2.0', method: 'history/indexing', params: { done: 25, total: 40 } },
        {
          jsonrpc: '2.0',
          method: 'history/messageSearchChanged',
          params: { state: { enabled: true, explicit: true, nudgeDismissed: false } },
        },
      ]);
    });

    it('answers an unavailable index with capabilityUnavailable, not an empty result', async () => {
      const runtime = fakeRuntime();
      runtime.hasHistory = false;
      const { call } = serve(runtime).client();
      for (const [method, params] of [
        ['history/state', undefined],
        ['history/search', { query: 'moon' }],
        ['history/clear', undefined],
        ['history/setForSession', { sessionId: 's1', enabled: true }],
        ['history/searchMessages', { query: 'moon', mode: 'chat' }],
        ['history/messageSearch', undefined],
        ['history/setMessageSearch', { enabled: true }],
      ] as const) {
        expect(errorOf(await call(method, params)).code).toBe(HOST_ERROR_CODES.capabilityUnavailable);
      }
      expect(runtime.setSessionHistory).not.toHaveBeenCalled();
      expect(resultOf(await call('history/setForSession', { sessionId: 's1', enabled: false }))).toMatchObject({
        summary: { id: 's1' },
      });
    });

    it('tells every connection the index as it now stands, and survives one it cannot read', () => {
      const { client, sink, runtime, warn } = serve();
      const first = client();
      const second = client();
      sink.historyChanged?.();
      for (const { received } of [first, second]) {
        expect(received).toEqual([{ jsonrpc: '2.0', method: 'history/changed', params: { state: { entries: 7 } } }]);
      }
      runtime.historyState.mockImplementation(() => {
        throw new Error('closed');
      });
      expect(() => sink.historyChanged?.()).not.toThrow();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not report a history change'));
    });
  });

  it.each([
    ['turn/continue', {}],
    ['turn/edit', { messageId: 'm1', text: 'hi' }],
    ['turn/regenerate', { messageId: 'm1' }],
  ] as const)('refuses %s for a session id that is not a safe id, before the runtime sees it', async (method, rest) => {
    const { client, runtime } = serve();
    const response = await client().call(method, { sessionId: '../x', ...rest });
    expect(errorOf(response).code).toBe(HOST_ERROR_CODES.invalidParams);
    for (const fn of Object.values(runtime)) if (vi.isMockFunction(fn)) expect(fn).not.toHaveBeenCalled();
  });

  it('answers the attachment methods with capabilityUnavailable on a runtime without a store', async () => {
    const { call } = serve().client();
    const begin = await call('attachment/uploadBegin', { sessionId: 's1', name: 'a.txt', byteSize: 1 });
    expect(errorOf(begin).code).toBe(HOST_ERROR_CODES.capabilityUnavailable);
    const read = await call('attachment/read', { sessionId: 's1', attachmentId: 'a1' });
    expect(errorOf(read).code).toBe(HOST_ERROR_CODES.capabilityUnavailable);
  });

  it('covers every method in either the served table or the pending list', () => {
    expect(new Set([...invalidParams.map(([method]) => method), ...pendingHostMethods])).toEqual(
      new Set(Object.keys(hostMethods))
    );
  });

  it('serves session/list and session/statuses in the protocol shapes', async () => {
    const { client } = serve();
    const { call } = client();
    expect(resultOf(await call('session/list'))).toEqual({ sessions: [summary('s1'), summary('s2')] });
    expect(resultOf(await call('session/statuses', {}))).toEqual({ statuses: [status('s1')] });
  });

  it('serves session/page from the runtime with the validated request', async () => {
    const { client, runtime } = serve();
    const { call } = client();
    expect(resultOf(await call('session/page', { limit: 1, cursor: null }))).toEqual({
      sessions: [summary('s1')],
      related: [],
      nextCursor: 'c1',
      total: 2,
    });
    expect(runtime.listSessionPage).toHaveBeenCalledWith({ limit: 1, cursor: null });
  });

  it('serves the project methods from the runtime in the protocol shapes', async () => {
    const { client, runtime } = serve();
    const { call } = client();
    expect(resultOf(await call('project/forgetRecent', { path: '/work' }))).toEqual({ folders: [] });
    expect(runtime.forgetRecentFolder).toHaveBeenCalledWith('/work');
    expect(resultOf(await call('project/inspect', { directory: '/work' }))).toEqual({
      inspection: { directory: '/work', isRepository: false, branches: [] },
    });
  });

  it('serves session/get without the persisted sent field and with its cursor', async () => {
    const { client, runtime } = serve();
    const result = resultOf(await client().call('session/get', { sessionId: 's1', viewed: true }));
    expect(runtime.getSession).toHaveBeenCalledWith('s1', true);
    expect(result).toMatchObject({ cursor: { epoch: 'epoch-1', seq: 0 } });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('serves session/get with the held context notices in force, and none when there are none', async () => {
    const { client } = serve();
    const { call } = client();
    expect(resultOf(await call('session/get', { sessionId: 's1' }))).toMatchObject({
      notices: [{ kind: 'run-budget', message: 'At 80%' }],
    });
    expect(resultOf(await call('session/get', { sessionId: 's2' }))).not.toHaveProperty('notices');
  });

  it('answers session/get for a missing session with a null session and the log cursor', async () => {
    const result = resultOf(await serve().client().call('session/get', { sessionId: 'missing' }));
    expect(result).toEqual({ session: null, cursor: { epoch: 'epoch-1', seq: 0 } });
  });

  it('maps the remaining served methods onto the runtime', async () => {
    const { client, runtime } = serve();
    const { call } = client();
    expect(resultOf(await call('session/rename', { sessionId: 's1', title: 'New' }))).toEqual({
      summary: { id: 's1', title: 'New' },
    });
    expect(resultOf(await call('session/delete', { sessionId: 's1' }))).toEqual({});
    expect(runtime.deleteSession).toHaveBeenCalledWith('s1', false, false);
    expect(resultOf(await call('turn/send', { sessionId: 's1', text: 'hi' }))).toEqual({ ok: true });
    expect(resultOf(await call('turn/stop', { sessionId: 's1' }))).toEqual({});
    expect(runtime.stopReply).toHaveBeenCalledWith('s1');
    expect(resultOf(await call('queue/list', { sessionId: 's1' }))).toEqual({
      queued: [{ id: 'q1', sessionId: 's1' }],
    });
    expect(resultOf(await call('queue/cancel', { sessionId: 's1', queuedId: 'q1' }))).toEqual({});
    expect(runtime.cancelQueued).toHaveBeenCalledWith('s1', 'q1');
    expect(resultOf(await call('queue/sendNow', { sessionId: 's1', queuedId: 'q1' }))).toEqual({});
    expect(runtime.sendQueuedNow).toHaveBeenCalledWith('s1', 'q1');
    expect(resultOf(await call('model/list', {}))).toEqual({ models: { models: [] } });
    expect(runtime.listModels).toHaveBeenCalledWith(false);
    expect(resultOf(await call('draft/defaults'))).toEqual({ defaults: { model: 'model-a', approvalMode: 'ask' } });
    expect(resultOf(await call('taskDecision/list'))).toEqual({
      decisions: [{ sessionId: 's1', rootId: 'r1', title: 'Fix it', decision: { kind: 'stopped' } }],
    });
  });

  describe('session lifecycle', () => {
    it('starts a plain chat session when session/create has no params', async () => {
      const { client, runtime } = serve();
      expect(resultOf(await client().call('session/create'))).toEqual({ ok: true, session: summary('chat-1') });
      expect(runtime.createSession).toHaveBeenCalledWith();
      expect(runtime.createCodeSession).not.toHaveBeenCalled();
    });

    it('starts a Code session from session/create params and passes a refusal through as a result', async () => {
      const { client, runtime } = serve();
      const { call } = client();
      expect(resultOf(await call('session/create', { directory: '/work', branch: 'main' }))).toEqual({
        ok: true,
        session: summary('code-1'),
      });
      expect(runtime.createCodeSession).toHaveBeenCalledWith({ directory: '/work', branch: 'main' });
      expect(resultOf(await call('session/create', { directory: '/gone' }))).toEqual({
        ok: false,
        error: 'That folder no longer exists',
      });
    });

    it('answers session/setArchived with the question first, then archives once confirmed', async () => {
      const { client, runtime } = serve();
      const { call } = client();
      expect(resultOf(await call('session/setArchived', { sessionId: 'parent', archived: true }))).toEqual({
        summary: null,
        confirmationRequired: { parentTitle: 'Parent', finished: [], kept: [] },
      });
      const confirmed = { sessionId: 'parent', archived: true, confirmed: true, archiveChildIds: ['c1'] };
      expect(resultOf(await call('session/setArchived', confirmed))).toEqual({
        summary: { id: 'parent', title: 'parent', archived: true },
      });
      expect(runtime.setSessionArchived).toHaveBeenLastCalledWith('parent', true, {
        confirmed: true,
        archiveChildIds: ['c1'],
      });
    });

    it('deletes with discard only when the client asks for it', async () => {
      const { client, runtime } = serve();
      const { call } = client();
      await call('session/delete', { sessionId: 's1', removeWorktree: true });
      expect(runtime.deleteSession).toHaveBeenLastCalledWith('s1', true, false);
      await call('session/delete', { sessionId: 's1', removeWorktree: true, allowDiscard: true });
      expect(runtime.deleteSession).toHaveBeenLastCalledWith('s1', true, true);
    });

    it('deletes a session tree and reports what went', async () => {
      const { client, runtime } = serve();
      const result = await client().call('session/deleteTree', { sessionId: 'p', nestedIds: ['c1', 'c2'] });
      expect(resultOf(result)).toEqual({ deleted: ['c1', 'c2', 'p'], error: null });
      expect(runtime.deleteSessionTree).toHaveBeenCalledWith('p', ['c1', 'c2'], false, [], false);
    });

    it('passes the discard opt-in and worktree removal through to the runtime', async () => {
      const { client, runtime } = serve();
      await client().call('session/deleteTree', {
        sessionId: 'p',
        nestedIds: ['c1'],
        removeWorktree: true,
        nestedWorktreeIds: ['c1'],
        allowDiscard: true,
      });
      expect(runtime.deleteSessionTree).toHaveBeenCalledWith('p', ['c1'], true, ['c1'], true);
    });

    it('relays a partial failure with what was deleted before it', async () => {
      const { client, runtime } = serve();
      runtime.deleteSessionTree.mockResolvedValueOnce({ deleted: ['c1'], error: 'c2 is busy' });
      const result = await client().call('session/deleteTree', { sessionId: 'p', nestedIds: ['c1', 'c2'] });
      expect(resultOf(result)).toEqual({ deleted: ['c1'], error: 'c2 is busy' });
    });
  });

  const workerId = '0f8fad5b-d9cb-469f-a165-70867728950e';
  it('routes request/respond to the approval or the task decision by kind', async () => {
    const { client, runtime } = serve();
    const { call } = client();
    expect(
      resultOf(await call('request/respond', { kind: 'approval', requestId: 'r1', answer: { decision: 'once' } }))
    ).toEqual({});
    expect(runtime.respondToApproval).toHaveBeenCalledWith('r1', { decision: 'once' });
    const decision = { kind: 'taskDecision', sessionId: workerId, decisionId: 'd1', answer: { status: 'skipped' } };
    expect(resultOf(await call('request/respond', decision))).toEqual({});
    expect(runtime.answerTaskDecision).toHaveBeenCalledWith(workerId, 'd1', { status: 'skipped' });
    expect(runtime.respondToApproval).toHaveBeenCalledTimes(1);
  });

  const tooMany = { selected: ['a', 'b', 'c', 'd', 'e'] };
  it.each([
    ['a session id that is not one', { sessionId: 's1' }],
    ['an empty decision id', { decisionId: '' }],
    ['an over-long decision id', { decisionId: 'd'.repeat(101) }],
    ['an answer with extra keys', { answer: { status: 'skipped', note: 'x' } }],
    ['an answer over its bounds', { answer: { status: 'answered', answers: [tooMany] } }],
  ])('refuses a task decision answer with %s, before the runtime sees it', async (_case, change) => {
    const { client, runtime } = serve();
    const decision = { kind: 'taskDecision', sessionId: workerId, decisionId: 'd1', answer: { status: 'skipped' } };
    const error = errorOf(await client().call('request/respond', { ...decision, ...change }));
    expect(error.code).toBe(HOST_ERROR_CODES.invalidParams);
    expect(runtime.answerTaskDecision).not.toHaveBeenCalled();
  });

  it('stops a background process, and answers an unknown one with processNotFound', async () => {
    const { client, warn } = serve();
    const { call } = client();
    expect(resultOf(await call('background/stop', { sessionId: 's1', processId: 'p1' }))).toEqual({
      process: { id: 'p1', sessionId: 's1', status: 'killed' },
    });
    const error = errorOf(await call('background/stop', { sessionId: 's1', processId: 'p9' }));
    expect(error).toMatchObject({
      code: HOST_ERROR_CODES.processNotFound,
      data: { sessionId: 's1', processId: 'p9' },
    });
    expect(hostErrorData.processNotFound.safeParse(error.data).success).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  describe('background processes', () => {
    it("lists a session's processes and reads their output by cursor", async () => {
      const { call } = serve().client();
      expect(resultOf(await call('background/list', { sessionId: 's1' }))).toMatchObject({
        processes: [{ id: 'p1', sessionId: 's1' }],
      });
      expect(resultOf(await call('background/read', { sessionId: 's1', processId: 'p1' }))).toMatchObject({
        text: 'tail',
        cursor: 12,
      });
      expect(resultOf(await call('background/read', { sessionId: 's1', processId: 'p1', cursor: 4 }))).toMatchObject({
        text: 'more',
      });
    });

    it('answers a read of an unknown process with processNotFound', async () => {
      const error = errorOf(await serve().client().call('background/read', { sessionId: 's1', processId: 'p9' }));
      expect(error).toMatchObject({
        code: HOST_ERROR_CODES.processNotFound,
        data: { sessionId: 's1', processId: 'p9' },
      });
      expect(hostErrorData.processNotFound.safeParse(error.data).success).toBe(true);
    });

    it('moves a foreground command, and returns a refusal as a result', async () => {
      const { call } = serve().client();
      expect(resultOf(await call('background/moveToBackground', { sessionId: 's1', callId: 'c1' }))).toMatchObject({
        ok: true,
        process: { id: 'p2' },
      });
      expect(resultOf(await call('background/moveToBackground', { sessionId: 's1', callId: 'gone' }))).toEqual({
        ok: false,
        message: 'That command is no longer running.',
      });
    });

    it("tells every connection the session's list as it now stands", () => {
      const { client, sink } = serve();
      const first = client();
      const second = client();
      sink.backgroundChanged?.('s1');
      for (const { received } of [first, second]) {
        expect(received).toEqual([
          {
            jsonrpc: '2.0',
            method: 'background/changed',
            params: { sessionId: 's1', processes: [expect.objectContaining({ id: 'p1' })] },
          },
        ]);
      }
    });
  });

  describe('loops', () => {
    it('runs a command and returns a refusal as a result', async () => {
      const { call } = serve().client();
      expect(resultOf(await call('loop/command', { sessionId: 's1', command: '5m /review' }))).toMatchObject({
        ok: true,
        state: { sessionId: 's1', phase: 'scheduled' },
        notice: 'Loop started.',
      });
      expect(resultOf(await call('loop/command', { sessionId: 's1', command: 'bad' }))).toEqual({
        ok: false,
        error: 'Invalid interval.',
      });
    });

    it("reads a session's loop, null when none is running", async () => {
      const { call } = serve().client();
      expect(resultOf(await call('loop/get', { sessionId: 's1' }))).toMatchObject({ state: { sessionId: 's1' } });
      expect(resultOf(await call('loop/get', { sessionId: 'idle' }))).toEqual({ state: null });
    });

    it('tells every connection a loop change, and that it stopped', () => {
      const { client, sink } = serve();
      const first = client();
      const second = client();
      sink.loopChanged?.('s1', loopState);
      sink.loopChanged?.('s1', null);
      for (const { received } of [first, second]) {
        expect(received).toEqual([
          { jsonrpc: '2.0', method: 'session/loopChanged', params: { sessionId: 's1', state: loopState } },
          { jsonrpc: '2.0', method: 'session/loopChanged', params: { sessionId: 's1', state: null } },
        ]);
      }
    });
  });

  it('browses a directory, and answers one it cannot read with pathUnavailable', async () => {
    const { client, runtime } = serve();
    const { call } = client();
    expect(resultOf(await call('fs/browse'))).toMatchObject({ path: '/home/dev', truncated: false });
    expect(runtime.browseDirectory).toHaveBeenCalledWith(undefined);
    const error = errorOf(await call('fs/browse', { path: '/gone' }));
    expect(error).toMatchObject({
      code: HOST_ERROR_CODES.pathUnavailable,
      data: { path: '/gone', reason: 'notFound' },
    });
    expect(hostErrorData.pathUnavailable.safeParse(error.data).success).toBe(true);
  });

  it('creates a folder, and answers a refusal with pathUnavailable and a readable message', async () => {
    const { client, runtime } = serve();
    const { call } = client();
    expect(resultOf(await call('fs/createDirectory', { parent: '/home/dev', name: 'notes' }))).toEqual({
      path: '/home/dev/notes',
    });
    expect(runtime.createDirectory).toHaveBeenCalledWith('/home/dev', 'notes');
    const error = errorOf(await call('fs/createDirectory', { parent: '/home/dev', name: ' app ' }));
    expect(error).toMatchObject({
      code: HOST_ERROR_CODES.pathUnavailable,
      message: '/home/dev/app already exists',
      data: { path: '/home/dev/app', reason: 'exists' },
    });
  });

  it.each([
    ['invalidName', '/home/dev', '"bad" is not a valid folder name'],
    ['notFound', '/gone', 'Cannot find /gone'],
    ['notDirectory', '/home/dev/file.txt', '/home/dev/file.txt is not a folder'],
    ['permissionDenied', '/home/dev/bad', 'No permission to create /home/dev/bad'],
    ['nameTooLong', '/home/dev/bad', '/home/dev/bad is too long a path'],
    ['readOnly', '/home/dev/bad', '/home/dev/bad is on a read-only disk'],
    ['noSpace', '/home/dev/bad', 'No space left to create /home/dev/bad'],
  ] as const)('answers a %s refusal with its own message', async (reason, path, message) => {
    const { client, runtime } = serve();
    runtime.createDirectory.mockResolvedValueOnce({ ok: false, reason, path });
    const error = errorOf(await client().call('fs/createDirectory', { parent: '/home/dev', name: ' bad ' }));
    expect(error).toMatchObject({ code: HOST_ERROR_CODES.pathUnavailable, message, data: { path, reason } });
  });

  it('serves project/recent from the runtime', async () => {
    const { client } = serve();
    expect(resultOf(await client().call('project/recent'))).toEqual({ folders: [{ path: '/work', name: 'work' }] });
  });

  it('answers a runtime failure with an internal error and logs it', async () => {
    const { client, runtime, warn } = serve();
    runtime.listSessions.mockRejectedValueOnce(new Error('disk gone'));
    const error = errorOf(await client().call('session/list'));
    expect(error).toEqual({ code: HOST_ERROR_CODES.internalError, message: 'disk gone' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk gone'));
  });

  it('answers a result the protocol does not allow with an internal error', async () => {
    const { client, runtime } = serve();
    runtime.sessionStatuses.mockReturnValueOnce([{ sessionId: 's1' } as ChatSessionStatusEvent]);
    expect(errorOf(await client().call('session/statuses')).code).toBe(HOST_ERROR_CODES.internalError);
  });

  describe('subscriptions', () => {
    it('sends a session event only to the connections subscribed to it', async () => {
      const { client, sink, runtime } = serve();
      const subscribed = client();
      const other = client();
      await subscribed.call('session/subscribe', { sessionId: 's1' });
      await other.call('session/subscribe', { sessionId: 's2' });

      sink.streamEvent(runtime.eventLog.append(token('s1', 'a')));

      expect(subscribed.received).toEqual([
        {
          jsonrpc: '2.0',
          method: 'session/event',
          params: {
            sessionId: 's1',
            seq: 1,
            epoch: 'epoch-1',
            event: expect.objectContaining({ text: 'a', seq: 1 }),
          },
        },
      ]);
      expect(other.received).toEqual([]);
    });

    it('stops sending after unsubscribe and after close', async () => {
      const { client, sink, runtime } = serve();
      const first = client();
      const second = client();
      await first.call('session/subscribe', { sessionId: 's1' });
      await second.call('session/subscribe', { sessionId: 's1' });
      await first.call('session/unsubscribe', { sessionId: 's1' });
      second.connection.close();

      sink.streamEvent(runtime.eventLog.append(token('s1', 'a')));

      expect(first.received).toEqual([]);
      expect(second.received).toEqual([]);
    });

    it('replays the events after the cursor, then streams live', async () => {
      const { client, sink, runtime } = serve();
      const log = runtime.eventLog;
      sink.streamEvent(log.append(token('s1', 'a')));
      sink.streamEvent(log.append(token('s1', 'b')));
      sink.streamEvent(log.append(token('s1', 'c')));
      const { call, received } = client();

      const result = resultOf(
        await call('session/subscribe', { sessionId: 's1', after: { epoch: 'epoch-1', seq: 1 } })
      );
      sink.streamEvent(log.append(token('s1', 'd')));

      expect(result).toEqual({ cursor: { epoch: 'epoch-1', seq: 3 } });
      expect(received.map(message => message.params)).toEqual([
        expect.objectContaining({ seq: 2 }),
        expect.objectContaining({ seq: 3 }),
        expect.objectContaining({ seq: 4 }),
      ]);
    });

    it('returns the current cursor and replays nothing for a subscribe with no cursor', async () => {
      const { client, sink, runtime } = serve();
      sink.streamEvent(runtime.eventLog.append(token('s1', 'a')));
      const { call, received } = client();
      expect(resultOf(await call('session/subscribe', { sessionId: 's1' }))).toEqual({
        cursor: { epoch: 'epoch-1', seq: 1 },
      });
      expect(received).toEqual([]);
    });

    it('requires a snapshot for a cursor from another epoch and does not subscribe', async () => {
      const { client, sink, runtime } = serve();
      const { call, received } = client();
      const response = await call('session/subscribe', { sessionId: 's1', after: { epoch: 'before-restart', seq: 0 } });
      expect(errorOf(response)).toMatchObject({ code: HOST_ERROR_CODES.snapshotRequired, data: { sessionId: 's1' } });

      sink.streamEvent(runtime.eventLog.append(token('s1', 'a')));
      expect(received).toEqual([]);
    });

    it('requires a snapshot when the events after the cursor are no longer held', async () => {
      const log = new SessionEventLog({ epoch: 'epoch-1', maxEvents: 2 });
      const { client, sink } = serve(fakeRuntime(log));
      for (const text of ['a', 'b', 'c', 'd']) sink.streamEvent(log.append(token('s1', text)));

      const response = await client().call('session/subscribe', {
        sessionId: 's1',
        after: { epoch: 'epoch-1', seq: 1 },
      });

      expect(errorOf(response).code).toBe(HOST_ERROR_CODES.snapshotRequired);
    });
  });

  it('sends the list-level changes to every connection, subscribed or not', () => {
    const { client, sink } = serve();
    const first = client();
    const second = client();

    sink.sessionSummary(summary('s1'));
    sink.sessionStatus(status('s2'), false);
    sink.queueChanged({ sessionId: 's1', queued: [] });
    sink.taskDecisions([]);

    const expected = [
      { jsonrpc: '2.0', method: 'session/summaryChanged', params: { summary: summary('s1') } },
      { jsonrpc: '2.0', method: 'session/statusChanged', params: { event: status('s2') } },
      { jsonrpc: '2.0', method: 'session/queueChanged', params: { event: { sessionId: 's1', queued: [] } } },
      { jsonrpc: '2.0', method: 'session/taskDecisionsChanged', params: { decisions: [] } },
    ];
    expect(first.received).toEqual(expected);
    expect(second.received).toEqual(expected);
  });

  it('announces a failed spawn to every connection, besides the event to the subscribers', async () => {
    const { client, sink, runtime } = serve();
    const subscribed = client();
    const other = client();
    await subscribed.call('session/subscribe', { sessionId: 'c1' });

    sink.streamEvent(
      runtime.eventLog.append({ type: 'spawn-failed', sessionId: 'c1', title: 'Fix it', message: 'No model' })
    );

    const announced = {
      jsonrpc: '2.0',
      method: 'session/spawnFailed',
      params: { sessionId: 'c1', title: 'Fix it', message: 'No model' },
    };
    expect(other.received).toEqual([announced]);
    expect(subscribed.received.map(message => message.method)).toEqual(['session/event', 'session/spawnFailed']);
  });

  it('broadcasts a context notice and its withdrawal to every connection', () => {
    const { client, sink, runtime } = serve();
    const first = client();

    sink.streamEvent(
      runtime.eventLog.append({ type: 'context-notice', sessionId: 's2', message: 'At 80%', kind: 'run-budget' })
    );
    sink.streamEvent(runtime.eventLog.append({ type: 'context-notice-cleared', sessionId: 's2', kind: 'run-budget' }));

    expect(first.received).toEqual([
      {
        jsonrpc: '2.0',
        method: 'session/contextNotice',
        params: { event: { type: 'context-notice', sessionId: 's2', message: 'At 80%', kind: 'run-budget' } },
      },
      {
        jsonrpc: '2.0',
        method: 'session/contextNotice',
        params: { event: { type: 'context-notice-cleared', sessionId: 's2', kind: 'run-budget' } },
      },
    ]);
  });

  it('stops watching the runtime once disposed', () => {
    const { client, sink, server } = serve();
    const { received } = client();
    server.dispose();
    sink.sessionSummary(summary('s1'));
    expect(received).toEqual([]);
  });
});

describe('HostServer session/turnCursor', () => {
  it("answers where the session's open reply starts and when it opened, and null once it ended", async () => {
    const eventLog = new SessionEventLog({ epoch: 'epoch-1', now: () => 1_760_000_000_000 });
    const { client } = serve(fakeRuntime(eventLog));
    const { call } = client();
    eventLog.append({
      type: 'background-output',
      sessionId: 's1',
      processId: 'p1',
      stream: 'stdout',
      text: 'x',
    } as ChatStreamEvent);
    eventLog.append({ type: 'start', sessionId: 's1', messageId: 'm1' });
    expect(resultOf(await call('session/turnCursor', { sessionId: 's1' }))).toEqual({
      turn: { phase: 'replying', turnStart: { epoch: 'epoch-1', seq: 1 }, startedAt: 1_760_000_000_000 },
    });
    eventLog.append({ type: 'done', sessionId: 's1', messageId: 'm1', content: 'ok' } as ChatStreamEvent);
    expect(resultOf(await call('session/turnCursor', { sessionId: 's1' }))).toEqual({ turn: null });
  });
});

describe('HostServer usage/local', () => {
  function withLocalUsage(scan: LocalUsageServiceDeps['scan']) {
    const runtime = Object.assign(fakeRuntime(), {
      localUsage: new LocalUsageService({
        logger: { warn: vi.fn() },
        scan,
        scopeKey: () => 'scope-1',
        serverNames: async () => new Map(),
        now: () => Date.parse('2026-12-01T10:00:00.000Z'),
      }),
    });
    return serve(runtime);
  }

  it('answers every client from one scan of the stored conversations', async () => {
    let finish: (value: Awaited<ReturnType<LocalUsageServiceDeps['scan']>>) => void = () => undefined;
    const scan = vi.fn(() => new Promise<Awaited<ReturnType<LocalUsageServiceDeps['scan']>>>(r => (finish = r)));
    const { client } = withLocalUsage(scan);
    const [first, second] = [client(), client()];
    const answers = Promise.all([
      first.call('usage/local', { window: 'last-24-hours' }),
      second.call('usage/local', { window: 'last-30-days' }),
    ]);
    await new Promise(resolve => setTimeout(resolve, 0));
    finish({ scope: 'device', buckets: [] });
    const [day, month] = (await answers).map(resultOf);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(day).toMatchObject({ ok: true, usage: { window: 'last-24-hours', scope: 'device' } });
    expect(month).toMatchObject({ ok: true, usage: { window: 'last-30-days', scope: 'device' } });
  });

  it('reads again when a client forces it', async () => {
    const scan = vi.fn(async () => ({ scope: 'device' as const, buckets: [] }));
    const { client } = withLocalUsage(scan);
    const connection = client();
    resultOf(await connection.call('usage/local', { window: 'last-24-hours' }));
    resultOf(await connection.call('usage/local', { window: 'last-24-hours' }));
    resultOf(await connection.call('usage/local', { window: 'last-24-hours', force: true }));
    expect(scan.mock.calls).toEqual([[false], [true]]);
  });

  it('answers a failed read as a result the screen shows, not a protocol error', async () => {
    const { client } = withLocalUsage(async () => {
      throw new Error('disk gone');
    });
    expect(resultOf(await client().call('usage/local', { window: 'last-24-hours' }))).toEqual({
      ok: false,
      error: 'Could not read local model usage: disk gone',
    });
  });

  it.each([
    [{ window: 'last-year' }],
    [{ window: 'last-24-hours', force: 'yes' }],
    [{ window: 'last-24-hours', scope: 'device' }],
  ])('refuses %j before it scans', async params => {
    const scan = vi.fn(async () => ({ scope: 'device' as const, buckets: [] }));
    const response = await withLocalUsage(scan).client().call('usage/local', params);
    expect(errorOf(response).code).toBe(HOST_ERROR_CODES.invalidParams);
    expect(scan).not.toHaveBeenCalled();
  });
});
