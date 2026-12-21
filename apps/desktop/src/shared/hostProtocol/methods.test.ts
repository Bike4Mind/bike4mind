import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import type { ChatAttachment } from '../chat';
import { chatAttachmentSchema } from './attachments';
import { hostErrorData, hostMethods, hostNotifications, type HostMethod, type HostNotificationName } from './methods';

const cursor = { epoch: 'e1', seq: 4 };
const summary = { id: 's1' };
const account = { userId: 'u1', environmentUrl: 'https://example.test' };
const protocol = { major: 1, minor: 0 };
const info = {
  hostId: 'h1',
  hostName: 'box',
  hostVersion: '1.0.0',
  protocol,
  capabilities: ['queue', 'someFutureThing'],
  platform: 'linux',
  homeDirectory: '/home/dev',
  account,
};
const queued = { id: 'q1', sessionId: 's1', text: 'hi' };
const loopState = {
  sessionId: 's1',
  prompt: '/review',
  intervalMs: 300_000,
  phase: 'scheduled',
  nextRunAt: 1_700_000_000_000,
};
const sessionStatus = { sessionId: 's1', status: 'processing' };
const turnResult = { ok: true, queued: false, messageId: 'm1' };
const attachment = {
  id: 'a1',
  kind: 'image',
  name: 'a.png',
  mediaType: 'image/png',
  byteSize: 10,
  sourceBytes: 10,
};

const methodSamples: Record<HostMethod, { params: unknown; badParams: unknown; result: unknown }> = {
  'host/initialize': {
    params: { clientId: 'c1', clientName: 'Desktop', clientVersion: '1.0.0', protocol },
    badParams: { clientId: 'c1' },
    result: info,
  },
  'host/info': { params: {}, badParams: 'nope', result: info },
  'host/auth/start': {
    params: {},
    badParams: 'nope',
    result: { verificationUrl: 'https://x.test', userCode: 'AB-12', expiresAt: 1 },
  },
  'host/auth/status': { params: {}, badParams: 'nope', result: { account: null } },
  'session/list': { params: {}, badParams: 'nope', result: { sessions: [summary] } },
  'session/page': {
    params: { limit: 100, cursor: null, include: ['s1'] },
    badParams: { limit: -1 },
    result: { sessions: [summary], related: [], nextCursor: null, total: 1 },
  },
  'session/get': {
    params: { sessionId: 's1', viewed: true },
    badParams: { viewed: true },
    result: { session: null, cursor },
  },
  'session/create': { params: { directory: '/work' }, badParams: 'nope', result: { ok: true, session: summary } },
  'session/rename': {
    params: { sessionId: 's1', title: 'T' },
    badParams: { sessionId: 's1' },
    result: { summary: null },
  },
  'session/setArchived': {
    params: { sessionId: 's1', archived: true, confirmed: true, archiveChildIds: ['c1'] },
    badParams: { sessionId: 's1', archived: true, archiveChildIds: 'c1' },
    result: { summary },
  },
  'session/delete': {
    params: { sessionId: 's1', removeWorktree: true, allowDiscard: true },
    badParams: { sessionId: 's1', allowDiscard: 'yes' },
    result: {},
  },
  'session/deleteTree': {
    params: { sessionId: 's1', nestedIds: ['c1'], removeWorktree: true, nestedWorktreeIds: ['c1'] },
    badParams: { sessionId: 's1', nestedIds: 'c1' },
    result: { deleted: ['c1'], error: 'checkout busy' },
  },
  'session/subscribe': {
    params: { sessionId: 's1', after: cursor },
    badParams: { sessionId: 's1', after: { epoch: '' } },
    result: { cursor },
  },
  'session/unsubscribe': { params: { sessionId: 's1' }, badParams: {}, result: {} },
  'session/statuses': { params: {}, badParams: 'nope', result: { statuses: [sessionStatus] } },
  'turn/send': {
    params: { sessionId: 's1', text: 'hi' },
    badParams: { sessionId: 's1' },
    result: { ok: true, queued: false, messageId: 'm1' },
  },
  'turn/stop': { params: { sessionId: 's1' }, badParams: {}, result: {} },
  'request/respond': {
    params: { kind: 'approval', requestId: 'r1', answer: { decision: 'once' } },
    badParams: { kind: 'approval', requestId: 'r1' },
    result: {},
  },
  'queue/list': { params: { sessionId: 's1' }, badParams: {}, result: { queued: [queued] } },
  'queue/cancel': { params: { sessionId: 's1', queuedId: 'q1' }, badParams: { sessionId: 's1' }, result: {} },
  'queue/sendNow': { params: { sessionId: 's1', queuedId: 'q1' }, badParams: { queuedId: 'q1' }, result: {} },
  'background/stop': {
    params: { sessionId: 's1', processId: 'p1' },
    badParams: { sessionId: 's1' },
    result: { process: { id: 'p1', sessionId: 's1', status: 'killed' } },
  },
  'fs/browse': {
    params: { path: '/home/dev' },
    badParams: { path: 3 },
    result: {
      path: '/home/dev',
      parent: '/home',
      entries: [{ name: 'repo', path: '/home/dev/repo', isGitRepository: true, isHidden: false, isSymlink: false }],
      truncated: false,
    },
  },
  'project/recent': { params: {}, badParams: 'nope', result: { folders: [{ path: '/work', name: 'work' }] } },
  'project/forgetRecent': { params: { path: '/work' }, badParams: {}, result: { folders: [] } },
  'project/inspect': {
    params: { directory: '/work' },
    badParams: { directory: 1 },
    result: { inspection: { directory: '/work', name: 'work', isRepository: true, branches: ['main'] } },
  },
  'model/list': { params: { force: 'local' }, badParams: { force: 'remote' }, result: { models: { models: [] } } },
  'draft/defaults': { params: {}, badParams: 'nope', result: { defaults: { model: 'm', approvalMode: 'ask' } } },
  'taskDecision/list': {
    params: {},
    badParams: 'nope',
    result: { decisions: [{ sessionId: 's1', rootId: 'r1', title: 't', decision: { kind: 'stopped' } }] },
  },
  'session/configure': {
    params: { sessionId: 's1', patch: { model: 'm', approvalMode: 'auto' } },
    badParams: { sessionId: 's1', patch: { model: 'm', colour: 'red' } },
    result: { summary },
  },
  'session/clearContext': {
    params: { sessionId: 's1' },
    badParams: { sessionId: 's1', extra: 1 },
    result: { ok: true, session: { id: 's1' } },
  },
  'session/compact': {
    params: { sessionId: 's1', focus: 'the auth work' },
    badParams: { sessionId: 's1', focus: 3 },
    result: { ok: false, error: 'Still replying', localCopy: 'context' },
  },
  'session/setPinned': {
    params: { sessionId: 's1', pinned: true },
    badParams: { sessionId: 's1' },
    result: { summary },
  },
  'task/action': {
    params: { sessionId: 's1', action: { kind: 'cancel', reason: 'Stopped' } },
    badParams: { sessionId: 's1', action: { kind: 'wipe' } },
    result: { summary },
  },
  'client/focus': { params: {}, badParams: { extra: 1 }, result: {} },
  'turn/continue': { params: { sessionId: 's1' }, badParams: { sessionId: 's1', extra: 1 }, result: turnResult },
  'turn/edit': {
    params: { sessionId: 's1', messageId: 'm1', text: 'again' },
    badParams: { sessionId: 's1', messageId: 'm1', text: '' },
    result: turnResult,
  },
  'session/turnCursor': {
    params: { sessionId: 's1' },
    badParams: { sessionId: 's1', extra: 1 },
    result: { turn: { phase: 'replying', turnStart: { epoch: 'e1', seq: 4 }, startedAt: 1_760_000_000_000 } },
  },
  'usage/local': {
    params: { window: 'last-30-days', force: true },
    badParams: { window: 'last-year' },
    result: { ok: false, error: 'Could not read local model usage.' },
  },
  'history/state': { params: undefined, badParams: { extra: 1 }, result: { state: { entries: 3 } } },
  'history/setForSession': {
    params: { sessionId: 's1', enabled: true },
    badParams: { sessionId: 's1', enabled: 'true' },
    result: { summary: null },
  },
  'history/search': {
    params: { query: 'moon', limit: 10 },
    badParams: { query: 'moon', limit: 101 },
    result: {
      results: [
        { id: 'h1', kind: 'page', sessionId: 's1', title: 'T', url: 'https://x.test/', snippet: 's', capturedAt: 't' },
      ],
    },
  },
  'history/clear': { params: undefined, badParams: { extra: 1 }, result: { state: { entries: 0 } } },
  'history/searchMessages': {
    params: { query: 'moon', mode: 'chat', limit: 10 },
    badParams: { query: 'moon', mode: 'notes' },
    result: {
      messages: [
        {
          id: 'h1',
          kind: 'session',
          sessionId: 's1',
          title: 'T',
          snippet: 's',
          capturedAt: 't',
          mode: 'chat',
          archived: false,
        },
      ],
      pages: [],
    },
  },
  'history/messageSearch': {
    params: undefined,
    badParams: { extra: 1 },
    result: { state: { enabled: false, explicit: false, nudgeDismissed: false } },
  },
  'history/setMessageSearch': {
    params: { enabled: true },
    badParams: { nudgeDismissed: false },
    result: { state: { enabled: true, explicit: true, nudgeDismissed: false } },
  },
  'background/list': {
    params: { sessionId: 's1' },
    badParams: { sessionId: '' },
    result: { processes: [{ id: 'p1', sessionId: 's1', status: 'running' }] },
  },
  'background/read': {
    params: { sessionId: 's1', processId: 'p1', cursor: 4 },
    badParams: { sessionId: 's1', processId: 'p1', cursor: -1 },
    result: { process: { id: 'p1', sessionId: 's1', status: 'running' }, text: 'x', cursor: 5, missed: 0 },
  },
  'background/moveToBackground': {
    params: { sessionId: 's1', callId: 'c1' },
    badParams: { sessionId: 's1', callId: '' },
    result: { ok: false, message: 'That command is no longer running.' },
  },
  'loop/command': {
    params: { sessionId: 's1', command: '5m /review' },
    badParams: { sessionId: 's1' },
    result: { ok: true, state: loopState, notice: 'Loop started.' },
  },
  'loop/get': {
    params: { sessionId: 's1' },
    badParams: { sessionId: '' },
    result: { state: null },
  },
  'skills/list': {
    params: { scope: { sessionId: 's1' } },
    badParams: { scope: { sessionId: 's1', draftDirectory: '/repo' } },
    result: { state: { skills: [], projectDirectory: null, untrustedProject: null } },
  },
  'fs/createDirectory': {
    params: { parent: '/home/dev', name: 'app' },
    badParams: { parent: '/home/dev', name: 'app', recursive: true },
    result: { path: '/home/dev/app' },
  },
  'skills/setProjectTrusted': {
    params: { scope: { draftDirectory: '/repo' }, trusted: true, expectedProjectDirectory: '/repo' },
    badParams: { scope: { draftDirectory: '/repo' }, trusted: 'yes', expectedProjectDirectory: '/repo' },
    result: {
      state: {
        skills: [
          { name: 'lint', description: 'Lint.', source: 'global', filePath: '/home/.claude/skills/lint/SKILL.md' },
        ],
        projectDirectory: '/repo',
        untrustedProject: null,
      },
    },
  },
  'turn/regenerate': { params: { sessionId: 's1' }, badParams: { messageId: 'm1' }, result: turnResult },
  'attachment/uploadBegin': {
    params: { sessionId: 'draft-1', name: 'a.png', mediaType: 'image/png', byteSize: 10 },
    badParams: { sessionId: 'draft-1', name: 'a.png', byteSize: -1 },
    result: { uploadId: 'u1', chunkBytes: 262144 },
  },
  'attachment/uploadBeginTruncated': {
    params: { sessionId: 'draft-1', name: 'big.log', byteSize: 10, sourceBytes: 100 },
    badParams: { sessionId: 'draft-1', name: 'big.log', byteSize: 10 },
    result: { uploadId: 'u1', chunkBytes: 262144 },
  },
  'attachment/uploadChunk': {
    params: { uploadId: 'u1', index: 0, data: 'aGk=' },
    badParams: { uploadId: 'u1', index: 0, data: 'not base64!' },
    result: { receivedBytes: 2 },
  },
  'attachment/uploadCommit': {
    params: { uploadId: 'u1', sha256: 'a'.repeat(64) },
    badParams: { uploadId: 'u1', sha256: 'A'.repeat(64) },
    result: { attachment },
  },
  'attachment/uploadAbort': { params: { uploadId: 'u1' }, badParams: {}, result: {} },
  'attachment/read': {
    params: { sessionId: 's1', attachmentId: 'a1' },
    badParams: { sessionId: 's1', attachmentId: 'a1', mediaType: 'image/png' },
    result: { content: null },
  },
  'attachment/discard': { params: { sessionId: 's1', attachmentId: 'a1' }, badParams: { sessionId: 's1' }, result: {} },
  'attachment/copyDraft': {
    params: { draftId: 'draft-1', sessionId: 's1', attachmentIds: ['a1'] },
    badParams: { draftId: 's2', sessionId: 's1', attachmentIds: ['a1'] },
    result: {},
  },
  'attachment/discardDraft': { params: { draftId: 'draft-1' }, badParams: { draftId: 's1' }, result: {} },
  'attachment/fromMedia': {
    params: { sessionId: 's1', ref: { source: 'media', url: 'b4m-media://s1/a.png' } },
    badParams: { sessionId: 's1', ref: { source: 'remote', url: 'https://x.test/a.png' } },
    result: { attachments: [attachment], rejected: [] },
  },
  'attachment/fromPath': {
    params: { sessionId: 's1', path: '/w/a.txt' },
    badParams: { sessionId: 's1', path: '' },
    result: { attachments: [], rejected: [{ name: 'a.txt', reason: 'gone' }] },
  },
};

const notificationSamples: Record<HostNotificationName, { params: unknown; badParams: unknown }> = {
  'session/event': {
    params: { sessionId: 's1', seq: 1, epoch: 'e1', event: { type: 'start', sessionId: 's1' } },
    badParams: { sessionId: 's1', seq: -1, event: {} },
  },
  'session/spawnFailed': {
    params: { sessionId: 's1', title: 'Fix the build', message: 'No model' },
    badParams: { sessionId: 's1', title: 'Fix the build' },
  },
  'session/contextNotice': {
    params: { event: { type: 'context-notice', sessionId: 's1', message: 'Budget at 80%', kind: 'run-budget' } },
    badParams: { event: { type: 'context-notice-cleared', sessionId: 's1' } },
  },
  'background/changed': {
    params: { sessionId: 's1', processes: [{ id: 'p1', sessionId: 's1', status: 'running' }] },
    badParams: { sessionId: 's1', processes: 'none' },
  },
  'history/changed': { params: { state: { entries: 2 } }, badParams: { state: { entries: -1 } } },
  'history/indexing': { params: { done: 25, total: 200 }, badParams: { done: 1.5, total: 2 } },
  'history/messageSearchChanged': {
    params: { state: { enabled: true, explicit: true, nudgeDismissed: true } },
    badParams: { state: { enabled: true } },
  },
  'session/loopChanged': {
    params: { sessionId: 's1', state: loopState },
    badParams: { sessionId: 's1', state: { ...loopState, phase: 'sleeping' } },
  },
  'session/summaryChanged': { params: { summary }, badParams: { summary: null } },
  'session/statusChanged': { params: { event: sessionStatus }, badParams: { event: {} } },
  'session/queueChanged': {
    params: { event: { sessionId: 's1', queued: [queued] } },
    badParams: { event: { sessionId: 's1' } },
  },
  'session/taskDecisionsChanged': {
    params: { decisions: [{ sessionId: 's1', rootId: 'r1', title: 't', decision: { kind: 'stopped' } }] },
    badParams: { decisions: 'none' },
  },
  'host/stateChanged': { params: { account: null }, badParams: { account: { userId: 'u1' } } },
  'session/resyncRequired': { params: { sessionId: 's1' }, badParams: {} },
};

describe('hostMethods', () => {
  it('has a test sample for every method', () => {
    expect(Object.keys(methodSamples).sort()).toEqual(Object.keys(hostMethods).sort());
  });

  it.each(Object.keys(hostMethods) as HostMethod[])('%s accepts valid params and result, rejects bad params', name => {
    const { params, badParams, result } = methodSamples[name];
    expect(hostMethods[name].params.safeParse(params).success).toBe(true);
    expect(hostMethods[name].params.safeParse(badParams).success).toBe(false);
    expect(hostMethods[name].result.safeParse(result).success).toBe(true);
  });

  it('lets no-argument methods omit params, and session/create start a plain chat', () => {
    expect(hostMethods['host/info'].params.safeParse(undefined).success).toBe(true);
    expect(hostMethods['session/create'].params.safeParse(undefined).success).toBe(true);
    expect(hostMethods['fs/browse'].params.safeParse(undefined).success).toBe(true);
  });

  it('carries the archive question when a parent needs confirming, and rejects a malformed one', () => {
    const { result } = hostMethods['session/setArchived'];
    const confirmationRequired = {
      parentTitle: 'Parent',
      finished: [{ id: 'c1', title: 'Done' }],
      kept: [{ id: 'c2', title: 'Busy', status: 'running' }],
    };
    expect(result.safeParse({ summary: null, confirmationRequired }).success).toBe(true);
    expect(result.safeParse({ summary: null, confirmationRequired: { parentTitle: 'Parent' } }).success).toBe(false);
  });

  it('accepts the fs/browse result of a 1.0 host, which has no flags or truncation', () => {
    const legacy = { path: '/a', parent: '/', entries: [{ name: 'b', path: '/a/b', isGitRepository: false }] };
    expect(hostMethods['fs/browse'].result.safeParse(legacy).success).toBe(true);
  });

  it('accepts the session/delete params of a 1.1 client, which has no allowDiscard', () => {
    expect(hostMethods['session/delete'].params.safeParse({ sessionId: 's1', removeWorktree: true }).success).toBe(
      true
    );
  });

  it('rejects a session/deleteTree result without the list of what was deleted', () => {
    expect(hostMethods['session/deleteTree'].result.safeParse({ error: null }).success).toBe(false);
  });

  it('rejects a background/stop result whose process is not one', () => {
    expect(hostMethods['background/stop'].result.safeParse({}).success).toBe(true);
    expect(hostMethods['background/stop'].result.safeParse({ process: { id: 'p1' } }).success).toBe(false);
  });

  it('rejects a project/inspect result without the fields a client relies on', () => {
    expect(
      hostMethods['project/inspect'].result.safeParse({ inspection: { directory: '/w', isRepository: true } }).success
    ).toBe(false);
  });

  it('accepts the session/event of a 1.2 host, which sends no epoch, and rejects an empty epoch', () => {
    const { params } = hostNotifications['session/event'];
    const event = { type: 'start', sessionId: 's1' };
    expect(params.safeParse({ sessionId: 's1', seq: 1, event }).success).toBe(true);
    expect(params.safeParse({ sessionId: 's1', seq: 1, epoch: '', event }).success).toBe(false);
  });

  it('discriminates request/respond on kind', () => {
    const { params } = hostMethods['request/respond'];
    expect(
      params.safeParse({ kind: 'taskDecision', sessionId: 's1', decisionId: 'd1', answer: { status: 'skipped' } })
        .success
    ).toBe(true);
    expect(params.safeParse({ kind: 'taskDecision', requestId: 'r1', answer: { decision: 'once' } }).success).toBe(
      false
    );
    expect(params.safeParse({ kind: 'other', requestId: 'r1' }).success).toBe(false);
  });
});

describe('the host account across protocol minors', () => {
  // The account as Desktop 1.4 parses it: host/initialize and host/auth/status predate 1.4, so
  // their shapes are not strict and an object key a client does not know is dropped.
  const accountAt14 = z.object({ userId: z.string(), environmentUrl: z.string() });
  const named = {
    userId: 'u1',
    environmentUrl: 'https://b4m.example.com',
    displayName: 'Rider',
    email: 'r@example.com',
  };

  it('lets a 1.4 client read a 1.5 host account, dropping the name and email it does not know', () => {
    expect(z.object({ account: accountAt14.nullable() }).parse({ account: named })).toEqual({
      account: { userId: 'u1', environmentUrl: 'https://b4m.example.com' },
    });
  });

  it('lets a 1.5 client read a 1.4 host account, which has no name or email', () => {
    const plain = { userId: 'u1', environmentUrl: 'https://b4m.example.com' };
    expect(hostMethods['host/auth/status'].result.parse({ account: plain })).toEqual({ account: plain });
    expect(hostMethods['host/auth/status'].result.parse({ account: named })).toEqual({ account: named });
  });
});

describe('hostNotifications', () => {
  it('has a test sample for every notification', () => {
    expect(Object.keys(notificationSamples).sort()).toEqual(Object.keys(hostNotifications).sort());
  });

  it.each(Object.keys(hostNotifications) as HostNotificationName[])(
    '%s accepts valid params, rejects bad params',
    name => {
      const { params, badParams } = notificationSamples[name];
      expect(hostNotifications[name].params.safeParse(params).success).toBe(true);
      expect(hostNotifications[name].params.safeParse(badParams).success).toBe(false);
    }
  );
});

describe('hostErrorData', () => {
  it('types the data of a path that cannot be browsed and of an unknown process', () => {
    expect(hostErrorData.pathUnavailable.safeParse({ path: '/gone', reason: 'notFound' }).success).toBe(true);
    expect(hostErrorData.pathUnavailable.safeParse({ reason: 'notFound' }).success).toBe(false);
    expect(hostErrorData.processNotFound.safeParse({ sessionId: 's1', processId: 'p1' }).success).toBe(true);
    expect(hostErrorData.processNotFound.safeParse({ sessionId: 's1' }).success).toBe(false);
  });
});

describe('the methods added in 1.4', () => {
  it('refuse an unknown key in their results as well as their params', () => {
    expect(
      hostMethods['attachment/uploadBegin'].result.safeParse({ uploadId: 'u1', chunkBytes: 1, x: 1 }).success
    ).toBe(false);
    expect(
      hostMethods['attachment/uploadCommit'].result.safeParse({ attachment: { ...attachment, x: 1 } }).success
    ).toBe(false);
    expect(hostMethods['session/configure'].result.safeParse({ summary, extra: true }).success).toBe(false);
  });

  it('refuse an empty configure patch and a value its own setter would refuse', () => {
    const { params } = hostMethods['session/configure'];
    expect(params.safeParse({ sessionId: 's1', patch: {} }).success).toBe(false);
    expect(params.safeParse({ sessionId: 's1', patch: { approvalMode: 'yolo' } }).success).toBe(false);
    expect(params.safeParse({ sessionId: 's1', patch: { promptCacheTtl: '3d' } }).success).toBe(false);
    expect(params.safeParse({ sessionId: 's1', patch: { reasoningEffort: 'extreme' } }).success).toBe(false);
    expect(params.safeParse({ sessionId: 's1', patch: { generation: { temperature: 'hot' } } }).success).toBe(false);
  });

  it('keep the worker report out of task/action and refuse unknown result shapes', () => {
    const { params, result } = hostMethods['task/action'];
    const report = { status: 'blocked', reason: 'Forged', evidence: ['Model text'] };
    expect(params.safeParse({ sessionId: 's1', action: { kind: 'report', report } }).success).toBe(false);
    expect(
      params.safeParse({ sessionId: 's1', action: { kind: 'cancel', reason: 'Stopped' }, taskId: 't' }).success
    ).toBe(false);
    expect(result.safeParse({ summary, extra: 1 }).success).toBe(false);
    expect(hostMethods['session/compact'].result.safeParse({ ok: false, error: 'x', localCopy: 'nope' }).success).toBe(
      false
    );
    expect(hostMethods['session/clearContext'].result.safeParse({ ok: true, summary }).success).toBe(false);
  });

  it('take an empty generation set, which clears the overrides', () => {
    const parsed = hostMethods['session/configure'].params.safeParse({ sessionId: 's1', patch: { generation: {} } });
    expect(parsed.success && parsed.data.patch.generation).toEqual({});
  });
});

describe('chatAttachmentSchema', () => {
  // A strict result schema refuses a key it does not know, so a field added to ChatAttachment
  // alone would fail every upload commit at runtime; checked both ways at compile time.
  it('has exactly the shape of ChatAttachment', () => {
    expectTypeOf<z.infer<typeof chatAttachmentSchema>>().toEqualTypeOf<ChatAttachment>();
  });
});
