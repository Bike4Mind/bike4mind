import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthState } from '@shared/auth';
import type { ChatSessionStatusEvent } from '@shared/chat';
import { NO_SKILLS, type SkillsState } from '@shared/skills';
import { hostErrorData, hostMethods, type HostResult } from '@shared/hostProtocol';
import { AttachmentStore } from '../main/chat/AttachmentStore';
import { HostRuntime, hostProtectedLocations, type HostEnvironment, type HostEventSink } from '.';
import { HostEventRelay, HostServer, createInProcessTransport } from './server';

// A headless host has no Electron to load: any import of it from src/host (src/host/server
// included), direct or through a dependency, fails the file here, whether or not the importer ever touches what it imported.
vi.mock('electron', () => {
  throw new Error('src/host loaded electron');
});

const signedOut: AuthState = {
  status: 'signed-out',
  environment: { preset: 'hosted', url: 'http://localhost:3000', label: 'Test' },
  hostedAvailable: true,
  storage: 'available',
  busy: 'idle',
};

const execFileAsync = promisify(execFile);

const roots: string[] = [];
const runtimes: HostRuntime[] = [];

afterEach(async () => {
  runtimes.splice(0).forEach(runtime => runtime.service.dispose());
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

function recordingSink() {
  const statuses: ChatSessionStatusEvent[] = [];
  const changed: string[] = [];
  const loops: string[] = [];
  const events: HostEventSink = {
    streamEvent: vi.fn(),
    sessionSummary: vi.fn(),
    sessionStatus: event => statuses.push(event),
    queueChanged: vi.fn(),
    taskDecisions: vi.fn(),
    loopChanged: (sessionId, state) => loops.push(`${sessionId}:${state?.phase ?? 'none'}`),
    backgroundChanged: sessionId => changed.push(sessionId),
  };
  return { events, statuses, changed, loops };
}

async function headlessRuntime(
  pullRequests?: {
    forget: (sessionId: string) => Promise<void>;
    bindingOf?: (sessionId: string) => Promise<null>;
  },
  withAttachments = false,
  /** Another run's directory, to start a host where a previous one stopped. */
  existingDirectory?: string
) {
  const dataDirectory = existingDirectory ?? (await mkdtemp(join(tmpdir(), 'b4m-host-runtime-')));
  if (!existingDirectory) roots.push(dataDirectory);
  const environment: HostEnvironment = {
    dataDirectory,
    homeDirectory: join(dataDirectory, 'home'),
    appName: 'Bike4Mind Test',
    platform: process.platform,
  };
  const logger = { debug: vi.fn(), warn: vi.fn() };
  const { events, statuses, changed, loops } = recordingSink();
  const attachments = withAttachments ? new AttachmentStore(join(dataDirectory, 'attachments'), logger) : undefined;
  const runtime = new HostRuntime({
    environment,
    events,
    auth: { getApiClient: () => null, getState: () => signedOut },
    logger,
    protection: hostProtectedLocations(environment, logger),
    collaborators: {
      ...(pullRequests && {
        pullRequests: () => ({
          bindForAgent: vi.fn(),
          bindingOf: pullRequests.bindingOf ?? vi.fn().mockResolvedValue(null),
          dismiss: vi.fn(),
          forget: pullRequests.forget,
        }),
      }),
      ...(attachments && { attachments }),
    },
  });
  runtimes.push(runtime);
  return { runtime, dataDirectory, statuses, attachments, changed, loops };
}

describe('HostRuntime without Electron', () => {
  it('tells a parent, on the next start, about a child task the stopped host left running', async () => {
    const stopped = await headlessRuntime();
    const parent = await stopped.runtime.store.create();
    const child = await stopped.runtime.store.create(undefined, {
      origin: { parentSessionId: parent.id, depth: 1, seedPrompt: 'task' },
      workerSelection: { role: 'implementation', effectiveModel: 'test-model', source: 'override', rootRunId: 'run' },
      workerTask: {
        version: 1,
        contract: {
          version: 1,
          outcome: 'Bounded task',
          rationale: 'Focused scope',
          role: 'implementation',
          paths: [],
          contextReferences: [],
          ownedChanges: [],
          coordinationConstraints: [],
          nonGoals: [],
          acceptanceCriteria: ['Observed result'],
          verification: [],
          assumptions: [],
          escalationConditions: [],
        },
        automaticUpgrades: 0,
        resolvedDecisions: [],
        attempts: [{ id: 'attempt', model: 'test-model', startedAt: '2026-11-30', trigger: 'initial' }],
        state: { status: 'running' },
      },
    });
    await stopped.runtime.store.appendMessage(child.id, {
      id: 'task-prompt',
      role: 'user',
      content: 'Do the task',
      createdAt: '2026-11-30T11:00:00.000Z',
    });
    stopped.runtime.service.dispose();

    const next = await headlessRuntime(undefined, false, stopped.dataDirectory);
    await next.runtime.listSessions();

    const report = await vi.waitUntil(
      async () =>
        (await next.runtime.store.get(parent.id))?.messages.find(message => message.reportedChildId === child.id),
      { timeout: 5000, interval: 10 }
    );
    expect(report).toMatchObject({
      system: true,
      display: 'The session "Do the task" was stopped before it finished.',
    });
    const swept = await next.runtime.store.get(child.id);
    expect(swept?.workerTask?.state.status).toBe('blocked');
    expect(swept?.messages.at(-1)?.stopReason).toBe('host_stopped');
  });

  it('lists no sessions on a fresh data directory', async () => {
    const { runtime } = await headlessRuntime();

    await expect(runtime.listSessions()).resolves.toEqual([]);
  });

  it('writes a created session under <dataDirectory>/sessions', async () => {
    const { runtime, dataDirectory } = await headlessRuntime();

    const created = await runtime.createSession();
    const files = await readdir(join(dataDirectory, 'sessions'), { recursive: true });

    expect(files.some(file => file.includes(created.id))).toBe(true);
    await expect(runtime.listSessions()).resolves.toEqual([expect.objectContaining({ id: created.id })]);
  });

  it('pushes the session status while an approval waits, and settles it through respondToApproval', async () => {
    const { runtime, statuses } = await headlessRuntime();
    const session = await runtime.createSession();
    let approvalId = '';

    const settlement = runtime.approvals.request(session.id, 'tool', new AbortController().signal, id => {
      approvalId = id;
    });
    await vi.waitFor(() => expect(approvalId).not.toBe(''));
    expect(statuses).toContainEqual(expect.objectContaining({ sessionId: session.id }));
    const pushedWhileWaiting = statuses.length;

    runtime.respondToApproval(approvalId, { decision: 'once' });

    await expect(settlement).resolves.toMatchObject({ decision: 'once' });
    expect(statuses.length).toBeGreaterThan(pushedWhileWaiting);
  });

  it('archives a parent with sub-sessions only once the decision is confirmed', async () => {
    const { runtime } = await headlessRuntime();
    const parent = await runtime.createSession();
    const child = await runtime.store.create(undefined, {
      origin: { parentSessionId: parent.id, depth: 1, seedPrompt: 'child task' },
    });

    const asked = await runtime.setSessionArchived(parent.id, true);
    expect(asked).toEqual({
      summary: null,
      confirmationRequired: {
        parentTitle: parent.title,
        finished: [{ id: child.id, title: child.title }],
        kept: [],
      },
    });
    expect((await runtime.getSession(parent.id, false))?.archived).toBeFalsy();

    await expect(
      runtime.setSessionArchived(parent.id, true, { confirmed: true, archiveChildIds: [child.id] })
    ).resolves.toMatchObject({ summary: { id: parent.id, archived: true } });
    expect((await runtime.getSession(child.id, false))?.archived).toBe(true);
  });

  it('archives a session with no sub-sessions without asking', async () => {
    const { runtime } = await headlessRuntime();
    const session = await runtime.createSession();

    await expect(runtime.setSessionArchived(session.id, true)).resolves.toMatchObject({
      summary: { archived: true },
    });
  });

  it('forgets the pull request of a deleted session, after the session is gone', async () => {
    const forget = vi.fn(async (_sessionId: string): Promise<void> => undefined);
    const { runtime } = await headlessRuntime({ forget });
    const session = await runtime.createSession();
    forget.mockImplementation(async () => {
      expect(await runtime.getSession(session.id, false)).toBeNull();
    });

    await runtime.deleteSession(session.id, false);

    expect(forget).toHaveBeenCalledWith(session.id);
  });

  it("reads an archived agent's pull request from the monitor when telling its parent", async () => {
    const bindingOf = vi.fn(async (_sessionId: string) => ({
      url: 'https://github.com/o/r/pull/7',
      lastState: 'OPEN',
      role: 'author',
    }));
    const { runtime } = await headlessRuntime({
      forget: async () => undefined,
      bindingOf: bindingOf as unknown as (sessionId: string) => Promise<null>,
    });
    const parent = await runtime.store.create();
    const child = await runtime.store.create(undefined, {
      origin: { parentSessionId: parent.id, depth: 1, seedPrompt: 'task' },
      workerSelection: { role: 'implementation', effectiveModel: 'test-model', source: 'override', rootRunId: 'run' },
    });

    await runtime.setSessionArchived(child.id, true);

    expect(bindingOf).toHaveBeenCalledWith(child.id);
    const messages = (await runtime.store.get(parent.id))?.messages ?? [];
    expect(messages.some(message => message.content.includes('https://github.com/o/r/pull/7'))).toBe(true);
  });

  it('deletes a session when no pull request monitor is wired', async () => {
    const { runtime } = await headlessRuntime();
    const session = await runtime.createSession();

    await runtime.deleteSession(session.id, false);

    await expect(runtime.listSessions()).resolves.toEqual([]);
  });
});

describe('HostServer without Electron', () => {
  it('serves a runtime over the in-process transport', async () => {
    const { runtime } = await headlessRuntime();
    const created = await runtime.createSession();
    const server = new HostServer(runtime, new HostEventRelay(vi.fn()), { warn: vi.fn() });
    const transport = createInProcessTransport(server, vi.fn());

    await expect(transport.request('session/list')).resolves.toEqual({
      sessions: [expect.objectContaining({ id: created.id })],
    });
    transport.close();
    server.dispose();
  });
});

describe('turn/send and typed text', () => {
  async function sendThroughProtocol(params: { text: string; typedText?: string }) {
    const { runtime } = await headlessRuntime();
    const created = await runtime.createSession();
    const send = vi.spyOn(runtime.service, 'send').mockResolvedValue({ ok: true } as never);
    const server = new HostServer(runtime, new HostEventRelay(vi.fn()), { warn: vi.fn() });
    const transport = createInProcessTransport(server, vi.fn());
    await transport.request('turn/send', { sessionId: created.id, ...params });
    transport.close();
    server.dispose();
    return send.mock.calls[0];
  }

  it('gives a send that carries no typed text no typed mark', async () => {
    const [, , , options] = (await sendThroughProtocol({ text: 'open mail.example.com' })) ?? [];
    expect(options).not.toHaveProperty('typedText');
  });

  it('passes the typed part of a send that carries it to the service', async () => {
    const [, text, , options] =
      (await sendThroughProtocol({ text: 'Regarding:\n> quoted\n\nmine', typedText: 'mine' })) ?? [];
    expect(text).toBe('Regarding:\n> quoted\n\nmine');
    expect(options).toMatchObject({ typedText: 'mine' });
  });

  it('caps a typed part at the length of the text it came with', async () => {
    const [, , , options] = (await sendThroughProtocol({ text: 'abc', typedText: 'abcdef' })) ?? [];
    expect(options).toMatchObject({ typedText: 'abc' });
  });

  it('ignores a typed part that is not a string', async () => {
    const [, , , options] = (await sendThroughProtocol({ text: 'x', typedText: 5 as never })) ?? [];
    expect(options).not.toHaveProperty('typedText');
  });
});

describe('HostRuntime projects without Electron', () => {
  it('creates a Code session in a repository and remembers its folder in the data directory', async () => {
    const { runtime, dataDirectory } = await headlessRuntime();
    const repository = await gitRepository(dataDirectory, 'app');

    const result = await runtime.createCodeSession({ directory: repository });

    expect(result).toMatchObject({ ok: true, session: { project: { directory: repository } } });
    await expect(runtime.listRecentFolders()).resolves.toEqual([{ path: repository, name: 'app' }]);
    const saved = JSON.parse(await readFile(join(dataDirectory, 'recent-folders.json'), 'utf8')) as unknown;
    expect(saved).toEqual({ folders: [repository] });
  });

  it('inspects a repository and a plain folder', async () => {
    const { runtime, dataDirectory } = await headlessRuntime();
    const repository = await gitRepository(dataDirectory, 'app');
    const plain = join(dataDirectory, 'plain');
    await mkdir(plain);

    await expect(runtime.inspectProject(repository)).resolves.toMatchObject({
      directory: repository,
      isRepository: true,
      branches: ['main'],
      currentBranch: 'main',
    });
    await expect(runtime.inspectProject(plain)).resolves.toMatchObject({
      directory: plain,
      isRepository: false,
      branches: [],
    });
  });

  it('allows repository operations only on a remembered folder, until it is forgotten', async () => {
    const { runtime, dataDirectory } = await headlessRuntime();
    const repository = await gitRepository(dataDirectory, 'app');
    const stranger = await gitRepository(dataDirectory, 'stranger');

    await runtime.rememberRecentFolder(repository);
    await expect(runtime.isKnownRepository(repository)).resolves.toBe(true);
    await expect(runtime.isKnownRepository(stranger)).resolves.toBe(false);

    await expect(runtime.forgetRecentFolder(repository)).resolves.toEqual([]);
    await expect(runtime.isKnownRepository(repository)).resolves.toBe(false);
  });

  it('browses the home directory by default', async () => {
    const { runtime, dataDirectory } = await headlessRuntime();
    const home = join(dataDirectory, 'home');
    await mkdir(join(home, 'code'), { recursive: true });

    const result = await runtime.browseDirectory();

    expect(result).toMatchObject({ ok: true, listing: { path: await realpath(home) } });
    expect(result.ok && result.listing.entries.map(entry => entry.name)).toEqual(['code']);
    await expect(runtime.browseDirectory('~/missing')).resolves.toMatchObject({ ok: false, reason: 'notFound' });
  });

  it('creates a folder in the home directory and answers in the fs/createDirectory shape', async () => {
    const { runtime, dataDirectory } = await headlessRuntime();
    const home = join(dataDirectory, 'home');
    await mkdir(home, { recursive: true });

    const created = await runtime.createDirectory('~', 'fresh');

    if (!created.ok) throw new Error(`unexpected ${created.reason}`);
    expect(created.path).toBe(join(await realpath(home), 'fresh'));
    expect(hostMethods['fs/createDirectory'].result.safeParse({ path: created.path }).success).toBe(true);
    await expect(runtime.createDirectory('~', 'fresh')).resolves.toMatchObject({ ok: false, reason: 'exists' });
  });
});

describe('HostRuntime readAttachment', () => {
  async function runtimeWithAttachment(name: string, data: Uint8Array) {
    const { runtime, attachments } = await headlessRuntime(undefined, true);
    if (!attachments) throw new Error('expected an attachment store');
    const session = await runtime.createSession();
    const { attachments: added } = await attachments.add(session.id, [{ source: 'bytes', name, data }]);
    return { runtime, attachments, sessionId: session.id, attachmentId: added[0].id };
  }

  it('refuses a stored PDF from its head, without reading the whole file', async () => {
    const { runtime, attachments, sessionId, attachmentId } = await runtimeWithAttachment(
      'doc.txt',
      new TextEncoder().encode('%PDF-1.7 body')
    );
    const read = vi.spyOn(attachments, 'read');

    await expect(runtime.readAttachment(sessionId, attachmentId)).resolves.toEqual({
      ok: false,
      reason: 'notReadable',
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('answers null content for an attachment whose file is gone', async () => {
    const { runtime, sessionId } = await runtimeWithAttachment('notes.txt', new TextEncoder().encode('hi'));

    await expect(runtime.readAttachment(sessionId, 'no-such-attachment')).resolves.toEqual({
      ok: true,
      content: null,
    });
  });

  it('reads the text of a stored text file', async () => {
    const { runtime, sessionId, attachmentId } = await runtimeWithAttachment(
      'notes.txt',
      new TextEncoder().encode('hi')
    );

    await expect(runtime.readAttachment(sessionId, attachmentId)).resolves.toEqual({ ok: true, content: 'hi' });
  });
});

describe('HostRuntime skills without Electron', () => {
  const listed: SkillsState = {
    skills: [{ name: 'lint', description: 'Lint.', source: 'global', filePath: '/home/.claude/skills/lint/SKILL.md' }],
    projectDirectory: null,
    untrustedProject: null,
  };

  async function withServiceSpies() {
    const { runtime, dataDirectory } = await headlessRuntime();
    const list = vi.spyOn(runtime.service, 'listSkills').mockResolvedValue(listed);
    const trust = vi.spyOn(runtime.service, 'setProjectSkillsTrusted').mockResolvedValue(listed);
    return { runtime, dataDirectory, list, trust };
  }

  it('lists nothing, without asking the service, for a relative draft folder', async () => {
    const { runtime, list } = await withServiceSpies();
    await expect(runtime.listSkills({ draftDirectory: 'relative/repo' })).resolves.toEqual(NO_SKILLS);
    expect(list).not.toHaveBeenCalled();
  });

  it('forwards a session scope, an absolute draft folder and a Chat draft to the service', async () => {
    const { runtime, dataDirectory, list } = await withServiceSpies();
    await expect(runtime.listSkills({ sessionId: 's1' })).resolves.toEqual(listed);
    await expect(runtime.listSkills({ draftDirectory: dataDirectory })).resolves.toEqual(listed);
    await expect(runtime.listSkills({ draftDirectory: null })).resolves.toEqual(listed);
    expect(list.mock.calls.map(([scope]) => scope)).toEqual([
      { sessionId: 's1' },
      { draftDirectory: dataDirectory },
      { draftDirectory: null },
    ]);
  });

  it('refuses a relative draft folder or a relative trust target without trusting anything', async () => {
    const { runtime, dataDirectory, trust } = await withServiceSpies();
    await expect(runtime.setProjectSkillsTrusted({ draftDirectory: 'repo' }, true, dataDirectory)).resolves.toEqual(
      NO_SKILLS
    );
    await expect(runtime.setProjectSkillsTrusted({ draftDirectory: dataDirectory }, true, 'repo')).resolves.toEqual(
      NO_SKILLS
    );
    expect(trust).not.toHaveBeenCalled();
  });

  it('forwards a valid trust request with the resolved target', async () => {
    const { runtime, dataDirectory, trust } = await withServiceSpies();
    await expect(runtime.setProjectSkillsTrusted({ sessionId: 's1' }, true, dataDirectory)).resolves.toEqual(listed);
    expect(trust).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1' }, true, dataDirectory);
  });
});

describe('HostRuntime background processes without Electron', () => {
  it('stops a running process and reports one it does not know', async () => {
    const { runtime, dataDirectory } = await headlessRuntime();
    const session = await runtime.createSession();
    const started = await runtime.background.start({
      sessionId: session.id,
      command: 'sleep 30',
      cwd: dataDirectory,
      roots: [dataDirectory],
      protectedPaths: [],
    });

    await expect(runtime.stopBackgroundProcess(session.id, started.id)).resolves.toMatchObject({
      ok: true,
      process: { id: started.id, status: 'killed' },
    });
    await expect(runtime.stopBackgroundProcess('another-session', started.id)).resolves.toEqual({
      ok: false,
      reason: 'notFound',
    });
    await expect(runtime.stopBackgroundProcess(session.id, 'no-such-process')).resolves.toEqual({
      ok: false,
      reason: 'notFound',
    });
  });
});

describe('HostRuntime loops without Electron', () => {
  it('tells the sink when a loop starts, and that it stopped', async () => {
    const { runtime, loops } = await headlessRuntime();
    const session = await runtime.createSession();

    const started = await runtime.loopCommand(session.id, '1d tick');
    expect(started.ok).toBe(true);
    expect(loops[0]).toBe(`${session.id}:scheduled`);

    await runtime.loopCommand(session.id, 'stop');
    expect(loops.at(-1)).toBe(`${session.id}:none`);
  });

  it('answers loop commands as results, never as throws', async () => {
    const { runtime } = await headlessRuntime();
    const session = await runtime.createSession();

    expect(runtime.getLoop(session.id)).toBeNull();
    expect(await runtime.loopCommand(session.id, 'stop')).toMatchObject({ ok: true, state: null });
    expect(await runtime.loopCommand(session.id, 'help')).toMatchObject({ ok: true, notice: expect.any(String) });
    expect(await runtime.loopCommand(session.id, '1s tick')).toMatchObject({ ok: false });
    expect(await runtime.loopCommand('not a session id', '5m tick')).toEqual({
      ok: false,
      error: 'That conversation no longer exists.',
    });
  });
});

describe('HostRuntime background wiring without Electron', () => {
  it('reads output per session, with and without a cursor, and never across sessions', async () => {
    const { runtime, dataDirectory } = await headlessRuntime();
    const session = await runtime.createSession();
    const started = await runtime.background.start({
      sessionId: session.id,
      command: 'echo hello-bg; sleep 30',
      cwd: dataDirectory,
      roots: [dataDirectory],
      protectedPaths: [],
    });
    await vi.waitFor(() => expect(runtime.readBackgroundOutput(session.id, started.id)?.text).toContain('hello-bg'));

    const tail = runtime.readBackgroundOutput(session.id, started.id);
    const fromStart = runtime.readBackgroundOutput(session.id, started.id, 0);
    const fromEnd = runtime.readBackgroundOutput(session.id, started.id, tail?.cursor);

    expect(fromStart?.text).toContain('hello-bg');
    expect(fromEnd?.text).toBe('');
    expect(runtime.readBackgroundOutput('another-session', started.id)).toBeNull();
    expect(runtime.readBackgroundOutput('another-session', started.id, 0)).toBeNull();
    await runtime.stopBackgroundProcess(session.id, started.id);
  });

  it('fires the backgroundChanged sink for the owning session when a process starts and when it finishes', async () => {
    const { runtime, dataDirectory, changed } = await headlessRuntime();
    const session = await runtime.createSession();
    const started = await runtime.background.start({
      sessionId: session.id,
      command: 'sleep 30',
      cwd: dataDirectory,
      roots: [dataDirectory],
      protectedPaths: [],
    });
    expect(changed).toEqual([session.id]);

    await runtime.stopBackgroundProcess(session.id, started.id);

    expect(changed).toEqual([session.id, session.id]);
  });
});

describe('HostRuntime results on the host protocol', () => {
  it('fit the protocol result of each method they back, with no reshaping beyond unwrapping', async () => {
    const { runtime, dataDirectory } = await headlessRuntime();
    const repository = await gitRepository(dataDirectory, 'app');
    await mkdir(join(dataDirectory, 'home'));
    const parent = await runtime.createSession();
    await runtime.store.create(undefined, { origin: { parentSessionId: parent.id, depth: 1, seedPrompt: 'task' } });

    const created: HostResult<'session/create'> = await runtime.createCodeSession({ directory: repository });
    const archived: HostResult<'session/setArchived'> = await runtime.setSessionArchived(parent.id, true);
    const inspection = await runtime.inspectProject(repository);
    const inspected: HostResult<'project/inspect'> = { inspection };
    const recent: HostResult<'project/recent'> = { folders: await runtime.listRecentFolders() };
    const forgotten: HostResult<'project/forgetRecent'> = { folders: await runtime.forgetRecentFolder(repository) };
    const browsed = await runtime.browseDirectory();
    const missing = await runtime.browseDirectory('~/gone');
    const stopped = await runtime.stopBackgroundProcess(parent.id, 'no-such-process');

    expect(hostMethods['session/create'].result.safeParse(created).success).toBe(true);
    expect(hostMethods['session/setArchived'].result.safeParse(archived).success).toBe(true);
    expect(archived.confirmationRequired).toBeDefined();
    expect(hostMethods['project/inspect'].result.safeParse(inspected).success).toBe(true);
    expect(hostMethods['project/recent'].result.safeParse(recent).success).toBe(true);
    expect(hostMethods['project/forgetRecent'].result.safeParse(forgotten).success).toBe(true);
    if (!browsed.ok || missing.ok || stopped.ok) throw new Error('unexpected outcome');
    const listing: HostResult<'fs/browse'> = browsed.listing;
    expect(hostMethods['fs/browse'].result.safeParse(listing).success).toBe(true);
    expect(hostErrorData.pathUnavailable.safeParse({ path: missing.path, reason: missing.reason }).success).toBe(true);
  });
});

async function gitRepository(parent: string, name: string): Promise<string> {
  const directory = join(await realpath(parent), name);
  await mkdir(directory, { recursive: true });
  const git = (...args: string[]) => execFileAsync('git', args, { cwd: directory });
  await git('init', '--initial-branch=main');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init');
  return directory;
}
