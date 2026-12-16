import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { HOST_STOPPED_STOP, type ChatMessage, type ChatSessionSummary } from '@shared/chat';
import { MISSING_TASK_RESULT_EVIDENCE, MISSING_TASK_RESULT_REASON } from '@shared/agentState';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_WAKES_PAUSED_NOTICE, type AgentWakeLedger, MAX_AGENT_WAKES_PER_PARENT } from './agentWake';
import { ChatService } from './ChatService';
import { MessageQueue } from './MessageQueue';
import { SessionActivity } from './SessionActivity';
import { SessionStore } from './SessionStore';
import type { AccessStore } from './tools/AccessStore';
import type { CompletionMessage } from './completions';
import type { WireTool } from './deferredTools';
import { changedPromptBlocks, promptFootprint } from '../../../test-utils/requestFootprint';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

function frame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

const WAIT = { timeout: 5000, interval: 5 };

/**
 * An Orchestrate parent is woken once its agents have all settled, and only then.
 *
 * The project is a plain folder, so every agent shares it (no worktree to cut) and the tests are
 * about the wake alone. Each test counts the wakes exactly, because the failure being guarded is
 * a loop of automatic turns spending credits nobody typed.
 */
describe('ChatService waking an Orchestrate parent', () => {
  let store: SessionStore;
  let service: ChatService;
  let post: ReturnType<typeof vi.fn>;
  let streams: PassThrough[];
  let project: string;
  let build: (extra?: Partial<ConstructorParameters<typeof ChatService>[0]>) => ChatService;

  beforeEach(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'b4m-wake-')));
    await writeFile(join(project, 'CLAUDE.md'), 'Required fixture project rule: preserve verification evidence.');
    const userInstructionsRoot = await mkdtemp(join(tmpdir(), 'b4m-wake-instructions-'));
    await writeFile(join(userInstructionsRoot, 'CLAUDE.md'), 'Required fixture user rule: respect granted access.');
    store = new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-wake-sessions-')), 'test-model');
    const opened: PassThrough[] = [];
    streams = opened;
    const boundPost = vi.fn().mockImplementation(() => {
      const stream = new PassThrough();
      opened.push(stream);
      return Promise.resolve({ data: stream, status: 200 });
    });
    post = boundPost;
    build = (extra = {}) =>
      new ChatService({
        store,
        queue: new MessageQueue(() => {}),
        access: { list: async () => [] } as unknown as AccessStore,
        logger: { debug: vi.fn(), warn: vi.fn() },
        getApiClient: () =>
          ({
            get: vi.fn().mockResolvedValue({}),
            getAxiosInstance: () => ({ post: boundPost }),
          }) as unknown as AuthenticatedApiClient,
        getEnvironmentUrl: () => 'http://localhost:3000',
        userInstructionsRoot,
        emit: () => {},
        ...extra,
      });
    service = build();
  });

  afterEach(() => {
    service.dispose();
    for (const stream of streams) stream.end();
  });

  async function orchestrator(): Promise<ChatSessionSummary> {
    const created = await service.createCodeSession({ directory: project, branch: '', workspace: false });
    if (!created.ok) throw new Error(created.error);
    await service.setSessionOrchestrate(created.session.id, true);
    await store.setApprovalMode(created.session.id, 'auto');
    return created.session;
  }

  /** Index of every stream whose request was for the session whose first prompt was `prompt`. */
  function streamIndexesOf(prompt: string): number[] {
    const found: number[] = [];
    for (let index = 0; index < streams.length; index++) {
      const messages = post.mock.calls[index]?.[1]?.messages as { content: unknown }[] | undefined;
      if (messages?.[1]?.content === prompt) found.push(index);
    }
    return found;
  }

  /** The `count`-th (1-based) stream opened for `prompt`, once it exists. */
  function nthStreamOf(prompt: string, count: number): Promise<PassThrough> {
    return vi.waitUntil(() => {
      const index = streamIndexesOf(prompt)[count - 1];
      return index === undefined ? undefined : streams[index];
    }, WAIT);
  }

  function reply(stream: PassThrough, text: string): void {
    stream.write(frame({ type: 'content', text }));
    stream.write(frame('[DONE]'));
  }

  function callTools(stream: PassThrough, tools: { id: string; name: string; arguments: object }[]): void {
    stream.write(
      frame({
        type: 'tool_use',
        tools: tools.map(tool => ({ ...tool, arguments: JSON.stringify(tool.arguments) })),
      })
    );
    stream.write(frame('[DONE]'));
  }

  function spawnTools(prefix: string, count: number) {
    return Array.from({ length: count }, (_unused, index) => ({
      id: `${prefix}-${index}`,
      name: 'session_spawn',
      arguments: { prompt: `task ${prefix}-${index}`, title: `${prefix}-${index}` },
    }));
  }

  async function messagesOf(sessionId: string): Promise<ChatMessage[]> {
    return (await store.get(sessionId))?.messages ?? [];
  }

  async function wakes(sessionId: string): Promise<ChatMessage[]> {
    return (await messagesOf(sessionId)).filter(message => message.automatic?.kind === 'agents-settled');
  }

  async function reports(sessionId: string, title: string): Promise<ChatMessage[]> {
    return (await messagesOf(sessionId)).filter(
      message => message.system && !message.automatic && message.content.includes(`"${title}"`)
    );
  }

  async function childId(title: string): Promise<string> {
    const found = await vi.waitUntil(async () => (await store.list()).find(entry => entry.title === title), WAIT);
    return found.id;
  }

  function idle(sessionId: string): Promise<boolean> {
    return vi.waitUntil(() => !service.isSessionBusy(sessionId), WAIT);
  }

  /** Long enough for a wrongly started wake to have reached the store. */
  function settleTime(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, 150));
  }

  /** A parent that has started `count` agents and ended its own turn. */
  async function idleParentWithAgents(count: number): Promise<ChatSessionSummary> {
    const parent = await orchestrator();
    await service.send(parent.id, 'go');
    callTools(await nthStreamOf('go', 1), spawnTools('a', count));
    reply(await nthStreamOf('go', 2), 'Started them.');
    await idle(parent.id);
    return parent;
  }

  it('wakes an idle parent exactly once, when the last of its agents settles', async () => {
    const parent = await idleParentWithAgents(2);

    const request = (prompt: string, round: number) => {
      const index = streamIndexesOf(prompt)[round];
      expect(index, `${prompt} round ${round}`).toBeDefined();
      return post.mock.calls[index][1] as {
        messages: CompletionMessage[];
        options: { tools: WireTool[] };
      };
    };
    const footprint = (prompt: string, round: number) => {
      const body = request(prompt, round);
      const system = body.messages[0].content;
      expect(system).toContain('Required fixture user rule: respect granted access.');
      expect(system).toContain('Required fixture project rule: preserve verification evidence.');
      return promptFootprint(body.messages, body.options.tools);
    };
    const initial = footprint('go', 0);
    const afterSpawn = footprint('go', 1);
    expect(changedPromptBlocks(initial, afterSpawn)).toEqual(['history']);
    await nthStreamOf('task a-0', 1);
    await nthStreamOf('task a-1', 1);
    const workers = [footprint('task a-0', 0), footprint('task a-1', 0)];
    expect(changedPromptBlocks(workers[0], workers[1])).toEqual(['system', 'history']);
    for (const title of ['a-0', 'a-1']) {
      const child = await store.get(await childId(title));
      expect(child?.origin?.parentSessionId).toBe(parent.id);
      expect(child?.approvalMode).toBe('auto');
    }

    reply(await nthStreamOf('task a-0', 1), 'did a-0');
    await vi.waitUntil(async () => (await reports(parent.id, 'a-0')).length === 1, WAIT);
    await settleTime();
    expect(await wakes(parent.id)).toHaveLength(0);

    reply(await nthStreamOf('task a-1', 1), 'did a-1');
    const [wake] = await vi.waitUntil(async () => {
      const found = await wakes(parent.id);
      return found.length > 0 ? found : undefined;
    }, WAIT);
    expect(wake.content).toContain('"a-0"');
    expect(wake.content).toContain('Its last reply began: "did a-0"');
    expect(wake.content).toContain('"a-1"');
    expect(wake.automatic).toMatchObject({ kind: 'agents-settled', summary: '2 agents: 2 done' });

    const wakeStream = await nthStreamOf('go', 3);
    const afterWake = footprint('go', 2);
    expect(changedPromptBlocks(afterSpawn, afterWake)).toEqual(['history']);
    expect(afterWake.find(block => block.block === 'history')!.bytes).toBeGreaterThan(
      afterSpawn.find(block => block.block === 'history')!.bytes
    );
    if (process.env.B4M_PROMPT_BASELINE === '1') {
      console.info(
        JSON.stringify({
          kind: 'orchestration-request-shape',
          stages: [initial, afterSpawn, ...workers, afterWake].map((blocks, index) => ({
            stage: ['parent-initial', 'parent-after-spawn', 'worker-first', 'worker-second', 'parent-wake'][index],
            blocks: blocks.map(({ block, bytes, estimatedTokens }) => ({ block, bytes, estimatedTokens })),
          })),
          providerUsage: null,
          providerCost: null,
          acceptedLiveResult: null,
        })
      );
    }
    reply(wakeStream, 'All done: here is the summary.');
    await idle(parent.id);
    await settleTime();
    expect(await wakes(parent.id)).toHaveLength(1);
    expect(streamIndexesOf('go')).toHaveLength(3);
  });

  it('wakes a parent that was busy when its agents settled once, after its own turn ends', async () => {
    const parent = await orchestrator();
    await service.send(parent.id, 'go');
    callTools(await nthStreamOf('go', 1), spawnTools('a', 2));
    const stillRunning = await nthStreamOf('go', 2);

    reply(await nthStreamOf('task a-0', 1), 'did a-0');
    reply(await nthStreamOf('task a-1', 1), 'did a-1');
    await vi.waitUntil(async () => {
      const children = (await store.list()).filter(entry => entry.origin);
      return children.length === 2 && children.every(entry => !service.isSessionBusy(entry.id));
    }, WAIT);
    await settleTime();
    expect(await wakes(parent.id)).toHaveLength(0);

    reply(stillRunning, 'Started them.');
    await vi.waitUntil(async () => (await wakes(parent.id)).length === 1, WAIT);
    reply(await nthStreamOf('go', 3), 'Summary.');
    await idle(parent.id);
    await settleTime();
    expect(await wakes(parent.id)).toHaveLength(1);
  });

  it('reports an agent re-run by session_send again, and wakes the parent for that round too', async () => {
    const parent = await idleParentWithAgents(1);
    const agentId = await childId('a-0');
    reply(await nthStreamOf('task a-0', 1), 'first pass');
    await vi.waitUntil(async () => (await wakes(parent.id)).length === 1, WAIT);

    // Woken, the parent sends the agent a correction and ends its turn.
    callTools(await nthStreamOf('go', 3), [
      { id: 'redo', name: 'session_send', arguments: { session_id: agentId, message: 'fix the edge case' } },
    ]);
    reply(await nthStreamOf('task a-0', 2), 'second pass');
    reply(await nthStreamOf('go', 4), 'Sent a correction.');

    await vi.waitUntil(async () => (await reports(parent.id, 'a-0')).length === 2, WAIT);
    const [, second] = await vi.waitUntil(async () => {
      const found = await wakes(parent.id);
      return found.length === 2 ? found : undefined;
    }, WAIT);
    expect(second.content).toContain('Its last reply began: "second pass"');
  });

  it('never wakes a parent the user stopped, until they type there again', async () => {
    const parent = await orchestrator();
    await service.send(parent.id, 'go');
    callTools(await nthStreamOf('go', 1), spawnTools('a', 1));
    await nthStreamOf('go', 2);
    service.stop(parent.id);
    await idle(parent.id);

    reply(await nthStreamOf('task a-0', 1), 'did a-0');
    await vi.waitUntil(async () => (await reports(parent.id, 'a-0')).length === 1, WAIT);
    await settleTime();
    expect(await wakes(parent.id)).toHaveLength(0);
    expect(streamIndexesOf('go')).toHaveLength(2);
  });

  it('drops the news the user already answered, so their turn is not followed by a second one', async () => {
    const parent = await idleParentWithAgents(2);
    reply(await nthStreamOf('task a-0', 1), 'did a-0');
    await vi.waitUntil(async () => (await reports(parent.id, 'a-0')).length === 1, WAIT);

    await service.send(parent.id, 'how is it going?');
    reply(await nthStreamOf('go', 3), 'a-0 is done, a-1 is still running.');
    await idle(parent.id);
    await settleTime();
    expect(await wakes(parent.id)).toHaveLength(0);

    reply(await nthStreamOf('task a-1', 1), 'did a-1');
    const [wake] = await vi.waitUntil(async () => {
      const found = await wakes(parent.id);
      return found.length > 0 ? found : undefined;
    }, WAIT);
    expect(wake.content).toContain('"a-1"');
    expect(wake.content).not.toContain('"a-0"');
  });

  it('says in the thread, once, that the cap paused the wakes, and starts no turn', async () => {
    const parent = await idleParentWithAgents(1);
    const ledger = (service as unknown as { agentWakes: AgentWakeLedger }).agentWakes;
    for (let wake = 0; wake < MAX_AGENT_WAKES_PER_PARENT; wake++) {
      ledger.record(parent.id, { sessionId: 'earlier', title: 'earlier', outcome: 'finished', lastReply: null });
      const claim = ledger.claim(parent.id);
      ledger.finish(parent.id, true, claim.ok ? claim.agents : []);
    }

    reply(await nthStreamOf('task a-0', 1), 'did a-0');
    const notices = await vi.waitUntil(async () => {
      const found = (await messagesOf(parent.id)).filter(message => message.content === AGENT_WAKES_PAUSED_NOTICE);
      return found.length > 0 ? found : undefined;
    }, WAIT);
    expect(notices).toHaveLength(1);
    expect(notices[0].system).toBe(true);
    await settleTime();
    expect(await wakes(parent.id)).toHaveLength(0);
    expect(streamIndexesOf('go')).toHaveLength(2);
  });

  it('collects nothing for a parent while Orchestrate is off, to wake it for later', async () => {
    const parent = await idleParentWithAgents(2);
    await service.setSessionOrchestrate(parent.id, false);
    reply(await nthStreamOf('task a-0', 1), 'did a-0');
    await vi.waitUntil(async () => (await reports(parent.id, 'a-0')).length === 1, WAIT);

    await service.setSessionOrchestrate(parent.id, true);
    reply(await nthStreamOf('task a-1', 1), 'did a-1');
    const [wake] = await vi.waitUntil(async () => {
      const found = await wakes(parent.id);
      return found.length > 0 ? found : undefined;
    }, WAIT);
    expect(wake.content).toContain('"a-1"');
    expect(wake.content).not.toContain('"a-0"');
  });

  it('does not wake a parent without Orchestrate', async () => {
    const parent = await idleParentWithAgents(1);
    await service.setSessionOrchestrate(parent.id, false);

    reply(await nthStreamOf('task a-0', 1), 'did a-0');
    await vi.waitUntil(async () => (await reports(parent.id, 'a-0')).length === 1, WAIT);
    await settleTime();
    expect(await wakes(parent.id)).toHaveLength(0);
  });

  describe('for an agent the user closed or drove by hand', () => {
    const archivedNotes = async (parentId: string) =>
      (await messagesOf(parentId)).filter(
        message => message.system && message.content.includes('archived the session')
      );

    /** A parent woken once for its one agent, `a-0`, and idle again after answering that wake. */
    async function parentAfterFirstWake(): Promise<{ parent: ChatSessionSummary; agentId: string }> {
      const parent = await idleParentWithAgents(1);
      const agentId = await childId('a-0');
      reply(await nthStreamOf('task a-0', 1), 'did a-0');
      await vi.waitUntil(async () => (await wakes(parent.id)).length === 1, WAIT);
      reply(await nthStreamOf('go', 3), 'Noted.');
      await idle(parent.id);
      return { parent, agentId };
    }

    it("wakes an idle parent with an archived note carrying the agent's last known state", async () => {
      const pullRequestOf = vi.fn().mockResolvedValue({ url: 'https://github.com/o/r/pull/7', lastState: 'OPEN' });
      service.dispose();
      service = build({ pullRequestOf });
      const { parent, agentId } = await parentAfterFirstWake();

      await service.setSessionArchived(agentId, true);

      const [note] = await vi.waitUntil(async () => {
        const found = await archivedNotes(parent.id);
        return found.length > 0 ? found : undefined;
      }, WAIT);
      expect(pullRequestOf).toHaveBeenCalledWith(agentId);
      expect(note.content).toContain(`"a-0" (${agentId})`);
      expect(note.content).toContain('pull request https://github.com/o/r/pull/7, open');
      expect(note.content).toContain('no branch of its own');
      expect(note.content).toContain('it was not waiting on the user');
      expect(note.display).toBe('The user archived "a-0", a session you started.');
      const [, wake] = await vi.waitUntil(async () => {
        const found = await wakes(parent.id);
        return found.length === 2 ? found : undefined;
      }, WAIT);
      expect(wake.content).toContain('archived by the user (its last turn: done)');
      expect(wake.automatic).toMatchObject({ kind: 'agents-settled', summary: '1 agent: 1 archived' });

      reply(await nthStreamOf('go', 4), 'Moving on.');
      await idle(parent.id);
      await service.setSessionArchived(agentId, true);
      await settleTime();
      expect(await archivedNotes(parent.id)).toHaveLength(1);
      expect(await wakes(parent.id)).toHaveLength(2);
    });

    it('tells a parent without Orchestrate, but does not wake it', async () => {
      const { parent, agentId } = await parentAfterFirstWake();
      await service.setSessionOrchestrate(parent.id, false);

      await service.setSessionArchived(agentId, true);

      await vi.waitUntil(async () => (await archivedNotes(parent.id)).length === 1, WAIT);
      await settleTime();
      expect(await wakes(parent.id)).toHaveLength(1);
    });

    it('does not wake a parent that is waiting on the user', async () => {
      const activity = new SessionActivity(() => {});
      service.dispose();
      service = build({ activity });
      const { parent, agentId } = await parentAfterFirstWake();
      activity.approvalRequested(parent.id);

      await service.setSessionArchived(agentId, true);

      await vi.waitUntil(async () => (await archivedNotes(parent.id)).length === 1, WAIT);
      await settleTime();
      expect(await wakes(parent.id)).toHaveLength(1);
    });

    it("wakes the parent for an agent archived while its task waited on the user's decision", async () => {
      const parent = await orchestrator();
      const child = await store.create('test-model', {
        origin: { parentSessionId: parent.id, depth: 1, seedPrompt: 'task stuck' },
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
          state: {
            status: 'blocked',
            reason: 'Needs a call',
            evidence: ['Two ways to go'],
            decision: {
              id: 'd1',
              askedAt: '2026-12-01',
              question: {
                question: 'Which way?',
                header: 'Way',
                options: [
                  { label: 'Left', description: 'Go left.' },
                  { label: 'Right', description: 'Go right.' },
                ],
              },
            },
          },
        },
      });
      expect(await service.listTaskDecisions()).toHaveLength(1);

      await service.setSessionArchived(child.id, true);

      const [note] = await archivedNotes(parent.id);
      expect(note.content).toContain('it was waiting on the user when archived');
      expect(await service.listTaskDecisions()).toHaveLength(0);
      const [wake] = await vi.waitUntil(async () => {
        const found = await wakes(parent.id);
        return found.length > 0 ? found : undefined;
      }, WAIT);
      expect(wake.automatic).toMatchObject({ kind: 'agents-settled', sessionIds: [child.id] });

      const restarted = build();
      expect(await restarted.listTaskDecisions()).toHaveLength(0);
      restarted.dispose();

      await service.setSessionArchived(child.id, false);
      expect(await service.listTaskDecisions()).toHaveLength(1);
    });

    it('wakes the parent once for an agent archived while parked on an approval', async () => {
      const activity = new SessionActivity(() => {});
      service.dispose();
      service = build({ activity });
      const parent = await idleParentWithAgents(1);
      const agentId = await childId('a-0');
      const agentStream = await nthStreamOf('task a-0', 1);
      agentStream.write(frame({ type: 'content', text: 'about to run a command' }));
      activity.approvalRequested(agentId);

      await service.setSessionArchived(agentId, true);

      await vi.waitUntil(async () => (await wakes(parent.id)).length === 1, WAIT);
      // The note can land after the wake, if the aborted turn reported first: it waits for that turn.
      reply(await nthStreamOf('go', 3), 'Noted.');
      await idle(parent.id);
      await settleTime();
      expect(await wakes(parent.id)).toHaveLength(1);
      expect(await archivedNotes(parent.id)).toHaveLength(1);
    });

    it('wakes the parent again for a user-typed agent turn parked on an approval when it is archived', async () => {
      const activity = new SessionActivity(() => {});
      service.dispose();
      service = build({ activity });
      const { parent, agentId } = await parentAfterFirstWake();
      const stop = vi.spyOn(service, 'stop');

      await service.send(agentId, 'also update the docs');
      const agentStream = await nthStreamOf('task a-0', 2);
      agentStream.write(frame({ type: 'content', text: 'about to run a command' }));
      activity.approvalRequested(agentId);

      await service.setSessionArchived(agentId, true);

      expect(stop).toHaveBeenCalledWith(agentId);
      await vi.waitUntil(async () => (await wakes(parent.id)).length === 2, WAIT);
      await settleTime();
      expect(await wakes(parent.id)).toHaveLength(2);
    });

    it('wakes the parent once for an agent whose aborted turn ended before its archive was written', async () => {
      const activity = new SessionActivity(() => {});
      service.dispose();
      service = build({ activity });
      const parent = await idleParentWithAgents(1);
      const agentId = await childId('a-0');
      const agentStream = await nthStreamOf('task a-0', 1);
      agentStream.write(frame({ type: 'content', text: 'about to run a command' }));
      activity.approvalRequested(agentId);
      // Hold the archive's write until the aborted turn has reported and woken the parent.
      const setArchived = store.setArchived.bind(store);
      vi.spyOn(store, 'setArchived').mockImplementation(async (...args) => {
        await vi.waitUntil(async () => (await wakes(parent.id)).length === 1, WAIT);
        return setArchived(...args);
      });

      await service.setSessionArchived(agentId, true);

      const [wake] = await wakes(parent.id);
      expect(wake.content).toContain('archived by the user');
      reply(await nthStreamOf('go', 3), 'Noted.');
      await idle(parent.id);
      await settleTime();
      expect(await wakes(parent.id)).toHaveLength(1);
      expect(await archivedNotes(parent.id)).toHaveLength(1);
    });

    it('wakes the parent once for an agent whose task waited on a decision when its aborted turn ended before its archive was written', async () => {
      const activity = new SessionActivity(() => {});
      service.dispose();
      service = build({ activity });
      const create = store.create.bind(store);
      vi.spyOn(store, 'create').mockImplementation((model, init) =>
        create(
          model,
          init?.origin
            ? {
                ...init,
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
                  state: { status: 'queued' },
                },
              }
            : init
        )
      );
      const parent = await idleParentWithAgents(1);
      const agentId = await childId('a-0');
      const agentStream = await nthStreamOf('task a-0', 1);
      agentStream.write(frame({ type: 'content', text: 'about to run a command' }));
      activity.approvalRequested(agentId);
      await store.updateWorkerTask(agentId, task => ({
        ...task,
        state: {
          status: 'blocked',
          reason: 'Needs a call',
          evidence: ['Two ways to go'],
          decision: {
            id: 'd1',
            askedAt: '2026-12-01',
            question: {
              question: 'Which way?',
              header: 'Way',
              options: [
                { label: 'Left', description: 'Go left.' },
                { label: 'Right', description: 'Go right.' },
              ],
            },
          },
        },
      }));
      // Hold the archive's write until the aborted turn has reported and woken the parent.
      const setArchived = store.setArchived.bind(store);
      vi.spyOn(store, 'setArchived').mockImplementation(async (...args) => {
        await vi.waitUntil(async () => (await wakes(parent.id)).length === 1, WAIT);
        return setArchived(...args);
      });

      await service.setSessionArchived(agentId, true);

      const [wake] = await wakes(parent.id);
      expect(wake.content).toContain('archived by the user');
      reply(await nthStreamOf('go', 3), 'Noted.');
      await idle(parent.id);
      await settleTime();
      expect(await wakes(parent.id)).toHaveLength(1);
    });

    it('wakes the parent for a user-typed agent turn that ended after its archive was reported', async () => {
      const activity = new SessionActivity(() => {});
      service.dispose();
      service = build({ activity });
      const { parent, agentId } = await parentAfterFirstWake();
      await service.send(agentId, 'also update the docs');
      const agentStream = await nthStreamOf('task a-0', 2);
      agentStream.write(frame({ type: 'content', text: 'about to run a command' }));
      activity.approvalRequested(agentId);
      // The abort lands only after the archive has told the parent, as on a busy host.
      const stopNow = service.stop.bind(service);
      const stop = vi.spyOn(service, 'stop').mockImplementation(() => {});

      await service.setSessionArchived(agentId, true);
      expect(stop).toHaveBeenCalledWith(agentId);
      stopNow(agentId);

      await vi.waitUntil(async () => (await wakes(parent.id)).length === 2, WAIT);
      await settleTime();
      expect(await wakes(parent.id)).toHaveLength(2);
    });

    it('counts an agent archived with only a background process running toward the parent wake', async () => {
      const running = [{ status: 'running' }];
      service.dispose();
      service = build({
        background: {
          list: () => running,
          sessionsWithRunning: () => new Set<string>(),
          killSession: async () => {},
        } as unknown as ConstructorParameters<typeof ChatService>[0]['background'],
      });
      const { parent, agentId } = await parentAfterFirstWake();

      await service.setSessionArchived(agentId, true);

      await vi.waitUntil(async () => (await archivedNotes(parent.id)).length === 1, WAIT);
      const [, wake] = await vi.waitUntil(async () => {
        const found = await wakes(parent.id);
        return found.length === 2 ? found : undefined;
      }, WAIT);
      expect(wake.content).toContain('archived by the user');
    });

    it('counts an agent archived with only a held queue toward the parent wake', async () => {
      const queue = new MessageQueue(() => {});
      service.dispose();
      service = build({ queue });
      const { parent, agentId } = await parentAfterFirstWake();
      queue.enqueue(agentId, 'held follow-up');

      await service.setSessionArchived(agentId, true);

      await vi.waitUntil(async () => (await archivedNotes(parent.id)).length === 1, WAIT);
      const [, wake] = await vi.waitUntil(async () => {
        const found = await wakes(parent.id);
        return found.length === 2 ? found : undefined;
      }, WAIT);
      expect(wake.content).toContain('archived by the user');
    });

    it('tells the parent once when the same agent is archived twice at the same time', async () => {
      const { parent, agentId } = await parentAfterFirstWake();

      await Promise.all([service.setSessionArchived(agentId, true), service.setSessionArchived(agentId, true)]);

      await vi.waitUntil(async () => (await wakes(parent.id)).length === 2, WAIT);
      await settleTime();
      expect(await archivedNotes(parent.id)).toHaveLength(1);
      expect(await wakes(parent.id)).toHaveLength(2);
    });

    it('reports a turn the user continued in an agent, and wakes the parent for it', async () => {
      const { parent, agentId } = await parentAfterFirstWake();
      await store.appendMessage(agentId, {
        id: 'partial',
        role: 'assistant',
        content: 'partway',
        createdAt: new Date().toISOString(),
        stopReason: 'tool_turn_limit',
      });

      expect(await service.continueReply(agentId)).toMatchObject({ ok: true });
      reply(await nthStreamOf('task a-0', 2), 'carried on');

      const [, report] = await vi.waitUntil(async () => {
        const found = await reports(parent.id, 'a-0');
        return found.length === 2 ? found : undefined;
      }, WAIT);
      expect(report.content).toContain('the user took this turn in that conversation themselves');
      expect(report.content).toContain('carried on');
      await vi.waitUntil(async () => (await wakes(parent.id)).length === 2, WAIT);
    });

    it('leaves a plain chat parked on an approval running when it is archived', async () => {
      const activity = new SessionActivity(() => {});
      service.dispose();
      service = build({ activity });
      const created = await service.createCodeSession({ directory: project, branch: '', workspace: false });
      if (!created.ok) throw new Error(created.error);
      const stop = vi.spyOn(service, 'stop');
      await service.send(created.session.id, 'plain');
      const stream = await nthStreamOf('plain', 1);
      stream.write(frame({ type: 'content', text: 'about to run a command' }));
      activity.approvalRequested(created.session.id);

      await service.setSessionArchived(created.session.id, true);

      expect(stop).not.toHaveBeenCalled();
    });

    it('still reports an archive when reading the pull request fails', async () => {
      const warn = vi.fn();
      service.dispose();
      service = build({
        pullRequestOf: vi.fn().mockRejectedValue(new Error('monitor down')),
        logger: { debug: vi.fn(), warn },
      });
      const { parent, agentId } = await parentAfterFirstWake();

      await service.setSessionArchived(agentId, true);

      const [note] = await vi.waitUntil(async () => {
        const found = await archivedNotes(parent.id);
        return found.length > 0 ? found : undefined;
      }, WAIT);
      expect(note.content).toContain('no pull request');
      await vi.waitUntil(async () => (await wakes(parent.id)).length === 2, WAIT);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not read the pull request'));
    });

    it('archives the session even when the parent cannot be told', async () => {
      const warn = vi.fn();
      service.dispose();
      service = build({ logger: { debug: vi.fn(), warn } });
      const { parent, agentId } = await parentAfterFirstWake();
      const realGet = store.get.bind(store);
      const failing = vi.spyOn(store, 'get').mockImplementation(async id => {
        if (id === parent.id) throw new Error('store unavailable');
        return realGet(id);
      });

      const summary = await service.setSessionArchived(agentId, true);
      failing.mockRestore();

      expect(summary?.archived).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not tell the parent'));
      expect(await archivedNotes(parent.id)).toHaveLength(0);
    });

    it('keeps the archived note when the agent then ends the turn it was archived in', async () => {
      const parent = await orchestrator();
      await service.send(parent.id, 'go');
      callTools(await nthStreamOf('go', 1), spawnTools('a', 1));
      const stillRunning = await nthStreamOf('go', 2);
      const agentId = await childId('a-0');
      const agentStream = await nthStreamOf('task a-0', 1);

      await service.setSessionArchived(agentId, true);
      reply(agentStream, 'did a-0');
      await idle(agentId);
      reply(stillRunning, 'Started it.');

      await vi.waitUntil(async () => (await reports(parent.id, 'a-0')).length === 2, WAIT);
      expect(await archivedNotes(parent.id)).toHaveLength(1);
      const [wake] = await vi.waitUntil(async () => {
        const found = await wakes(parent.id);
        return found.length > 0 ? found : undefined;
      }, WAIT);
      expect(wake.content).toContain('archived by the user');
      expect(await wakes(parent.id)).toHaveLength(1);
    });

    it('tells the parent of each finished agent the bulk archive put away', async () => {
      const { parent, agentId } = await parentAfterFirstWake();

      await service.archiveFinishedChildren(parent.id, [agentId], store.scopeKey());

      await vi.waitUntil(async () => (await archivedNotes(parent.id)).length === 1, WAIT);
      await vi.waitUntil(async () => (await wakes(parent.id)).length === 2, WAIT);
    });

    it('keeps the queued report of an agent archived while its busy parent had not read it', async () => {
      const parent = await orchestrator();
      await service.send(parent.id, 'go');
      callTools(await nthStreamOf('go', 1), spawnTools('a', 1));
      const stillRunning = await nthStreamOf('go', 2);
      const agentId = await childId('a-0');
      reply(await nthStreamOf('task a-0', 1), 'did a-0');
      await idle(agentId);

      await service.setSessionArchived(agentId, true);
      reply(stillRunning, 'Started it.');

      await vi.waitUntil(async () => (await reports(parent.id, 'a-0')).length === 2, WAIT);
      const [wake] = await vi.waitUntil(async () => {
        const found = await wakes(parent.id);
        return found.length > 0 ? found : undefined;
      }, WAIT);
      expect(wake.content).toContain('Its last reply began: "did a-0"');
    });

    it('reports a turn the user typed in an agent, and wakes the parent for it', async () => {
      const { parent, agentId } = await parentAfterFirstWake();

      await service.send(agentId, 'also update the docs');
      reply(await nthStreamOf('task a-0', 2), 'docs updated');

      const [, report] = await vi.waitUntil(async () => {
        const found = await reports(parent.id, 'a-0');
        return found.length === 2 ? found : undefined;
      }, WAIT);
      expect(report.content).toContain('the user took this turn in that conversation themselves');
      expect(report.content).toContain('docs updated');
      const [, wake] = await vi.waitUntil(async () => {
        const found = await wakes(parent.id);
        return found.length === 2 ? found : undefined;
      }, WAIT);
      expect(wake.content).toContain('Its last reply began: "docs updated"');
    });

    it('does not report a user-typed agent turn while more is queued there', async () => {
      const { parent, agentId } = await parentAfterFirstWake();

      await service.send(agentId, 'first');
      await nthStreamOf('task a-0', 2);
      await service.send(agentId, 'second');
      reply(await nthStreamOf('task a-0', 2), 'answered first');
      reply(await nthStreamOf('task a-0', 3), 'answered second');

      const [, report] = await vi.waitUntil(async () => {
        const found = await reports(parent.id, 'a-0');
        return found.length >= 2 ? found : undefined;
      }, WAIT);
      await settleTime();
      expect(await reports(parent.id, 'a-0')).toHaveLength(2);
      expect(report.content).toContain('answered second');
    });
  });

  describe('for an agent the startup sweep blocked', () => {
    /** A child as a host that stopped under it leaves it once the sweep has settled it. */
    async function sweptChild(parentId: string): Promise<string> {
      const child = await store.create('test-model', {
        origin: { parentSessionId: parentId, depth: 1, seedPrompt: 'task swept' },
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
          state: { status: 'blocked', reason: MISSING_TASK_RESULT_REASON, evidence: [MISSING_TASK_RESULT_EVIDENCE] },
        },
      });
      return child.id;
    }

    const reportOf = async (parentId: string, childId: string) =>
      (await messagesOf(parentId)).filter(message => message.reportedChildId === childId);

    it('tells an Orchestrate parent, and wakes it to carry its plan on', async () => {
      const parent = await orchestrator();
      const child = await sweptChild(parent.id);

      await service.reportRecoveredAgents([child]);

      const [report] = await reportOf(parent.id, child);
      expect(report.content).toContain(MISSING_TASK_RESULT_REASON);
      const [wake] = await vi.waitUntil(async () => {
        const found = await wakes(parent.id);
        return found.length > 0 ? found : undefined;
      }, WAIT);
      expect(wake.automatic).toMatchObject({ kind: 'agents-settled', sessionIds: [child] });
    });

    it('leaves the report where the next turn of a parent the host also stopped under reads it', async () => {
      const parent = await store.create('test-model');
      await store.appendMessage(parent.id, { id: 'p1', role: 'user', content: 'start a helper', createdAt: 'then' });
      await store.appendMessage(parent.id, {
        id: 'host-stopped-p1',
        role: 'assistant',
        content: '',
        stopReason: HOST_STOPPED_STOP,
        createdAt: 'now',
      });
      const child = await sweptChild(parent.id);

      await service.reportRecoveredAgents([child]);
      await settleTime();

      const messages = await messagesOf(parent.id);
      expect(messages.map(message => message.id).slice(0, 2)).toEqual(['p1', 'host-stopped-p1']);
      expect(messages.at(-1)).toMatchObject({ system: true, reportedChildId: child });
      expect(messages.at(-1)?.content).toContain(MISSING_TASK_RESULT_REASON);
      // Not an Orchestrate parent, so nothing spends a turn until the user takes one.
      expect(await wakes(parent.id)).toHaveLength(0);
      expect(post).not.toHaveBeenCalled();
    });

    it('gets past a parent that is gone, or a task that is', async () => {
      const orphan = await sweptChild('gone');

      await expect(service.reportRecoveredAgents([orphan, 'missing'])).resolves.toBeUndefined();
    });
  });
});
