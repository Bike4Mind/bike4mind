import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { ChatModels } from '@bike4mind/common';
import { isTurnBudgetStop, type ChatStreamEvent } from '@shared/chat';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService, type ChatServiceDeps } from './ChatService';
import type { ModelCatalog } from './ModelCatalog';
import { SessionStore } from './SessionStore';
import type { AccessStore } from './tools/AccessStore';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

function frame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

function waitFor(events: ChatStreamEvent[], type: ChatStreamEvent['type']): Promise<ChatStreamEvent> {
  return vi.waitUntil(() => events.find(event => event.type === type), { timeout: 3000, interval: 5 });
}

describe('ChatService tool loop', () => {
  let service: ChatService;
  let events: ChatStreamEvent[];
  let post: ReturnType<typeof vi.fn>;
  let streams: PassThrough[];
  let root: string;
  let store: SessionStore;

  /** `turnLimits` is how a test reaches a budget whose real values it could not afford to. */
  function build(
    turnLimits?: ChatServiceDeps['turnLimits'],
    turnExtensions?: ChatServiceDeps['turnExtensions']
  ): ChatService {
    // Bound to this test's sinks: a previous service replying late must not write into the next test's.
    const emitted = events;
    const boundPost = post;
    return new ChatService({
      store,
      models: {
        list: async () => ({
          models: [
            { id: 'test-model', name: 'Test', backend: 'anthropic' },
            { id: ChatModels.CLAUDE_5_SONNET, name: 'Sonnet', backend: 'anthropic' },
            { id: ChatModels.CLAUDE_4_5_SONNET, name: 'Older Sonnet', backend: 'anthropic' },
            { id: ChatModels.CLAUDE_5_OPUS, name: 'Opus', backend: 'anthropic' },
          ],
        }),
        cached: () => [],
      } as unknown as ModelCatalog,
      access: { list: async () => [root] } as unknown as AccessStore,
      logger: { debug: vi.fn(), warn: vi.fn() },
      ...(turnLimits ? { turnLimits } : {}),
      ...(turnExtensions ? { turnExtensions } : {}),
      getApiClient: () =>
        ({
          get: vi.fn().mockResolvedValue({}),
          getAxiosInstance: () => ({ post: boundPost }),
        }) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: event => emitted.push(event),
    });
  }

  /**
   * Wait for the request itself, not the 'start' event: 'start' is emitted before the endpoint
   * is resolved and the POST issued, so there is no stream to write to yet when it fires.
   */
  function firstRequest(): Promise<unknown> {
    return vi.waitUntil(() => streams.length === 1, { timeout: 3000, interval: 5 });
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-loop-')));
    await writeFile(join(root, 'huge.bin'), 'z'.repeat(4096), 'utf8');
    await writeFile(join(root, 'tiny.txt'), 'z', 'utf8');

    store = new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-loop-sessions-')), 'test-model');
    events = [];
    const opened: PassThrough[] = [];
    streams = opened;
    // A fresh stream per POST, so each turn of the loop has its own response.
    post = vi.fn().mockImplementation(() => {
      const stream = new PassThrough();
      opened.push(stream);
      return Promise.resolve({ data: stream, status: 200 });
    });

    service = build();
  });

  it('declares every tool once a folder is granted', async () => {
    const { id } = await service.createSession();
    await service.send(id, 'hi');
    await firstRequest();

    const declared = post.mock.calls[0][1].options.tools.map(
      (entry: { toolSchema: { name: string } }) => entry.toolSchema.name
    );
    expect(declared).toEqual([
      'file_read',
      'glob_files',
      'grep_search',
      'bash_execute',
      'file_write',
      'file_edit',
      'bash_background',
      'bash_output',
      'bash_list',
      'bash_kill',
      'todo_write',
      'orchestrator_label',
      'explore',
      'web_search',
      'web_fetch',
      'list_artifacts',
      'get_artifact',
      'list_lakes',
      'search_lakes',
      'list_files',
      'get_file',
      'read_file',
      'ask_user',
      'request_directory',
      'loop',
    ]);
  });

  describe('explore gating', () => {
    async function declaredFor(model: string): Promise<{ names: string[]; system: string }> {
      const { id } = await service.createSession();
      await service.setSessionModel(id, model);
      await service.send(id, 'hi');
      await firstRequest();
      const request = post.mock.calls[0][1];
      return {
        names: request.options.tools.map((entry: { toolSchema: { name: string } }) => entry.toolSchema.name),
        system: request.messages[0].content,
      };
    }

    it('withholds explore and its prompt lines from an Opus session', async () => {
      const { names, system } = await declaredFor(ChatModels.CLAUDE_5_OPUS);
      expect(names).not.toContain('explore');
      expect(names).toContain('file_read');
      expect(system).not.toMatch(/explore/);
    });

    it('offers explore, and says so, to a smaller session model', async () => {
      const { names, system } = await declaredFor(ChatModels.CLAUDE_4_5_SONNET);
      expect(names).toContain('explore');
      expect(system).toContain('call explore instead');
    });

    it('withholds explore when the explore model would be the session model', async () => {
      const { names, system } = await declaredFor(ChatModels.CLAUDE_5_SONNET);
      expect(names).not.toContain('explore');
      expect(system).not.toMatch(/explore/);
    });
  });

  it('names the granted roots so the model looks them up instead of guessing a path', async () => {
    const { id } = await service.createSession();
    await service.send(id, 'what is in my shared folder?');
    await firstRequest();

    const [shared, sessionTail] = post.mock.calls[0][1].messages;
    expect([shared.role, sessionTail.role]).toEqual(['system', 'system']);
    expect(sessionTail.content).toContain(root);
    const preamble = shared;
    expect(preamble.content).toMatch(/absolute paths/);
  });

  it('asks for a line of intent before a batch of calls, including the first of a turn', async () => {
    const { id } = await service.createSession();
    await service.send(id, 'how are transactions modelled?');
    await firstRequest();

    const preamble = post.mock.calls[0][1].messages[0];
    expect(preamble.content).toMatch(/say in one short sentence what you are after/);
    expect(preamble.content).toMatch(/first batch of the turn/);
  });

  it('runs the tool the model asks for and feeds the result back as a second turn', async () => {
    const { id } = await service.createSession();
    await service.send(id, 'what is the largest file?');
    await firstRequest();

    streams[0].write(
      frame({
        type: 'tool_use',
        tools: [{ id: 'call_1', name: 'glob_files', arguments: JSON.stringify({ pattern: '*', sort: 'size' }) }],
      })
    );
    streams[0].write(frame('[DONE]'));

    // A second POST only happens once the tool has actually run.
    await vi.waitUntil(() => post.mock.calls.length === 2, { timeout: 3000, interval: 5 });
    streams[1].write(frame({ type: 'content', text: 'huge.bin is the largest.' }));
    streams[1].write(frame('[DONE]'));

    const done = await waitFor(events, 'done');
    expect(done).toMatchObject({ content: 'huge.bin is the largest.' });

    const toolEnd = events.find(event => event.type === 'tool-end');
    expect(events.find(event => event.type === 'tool-start')).toMatchObject({
      call: { name: 'glob_files', status: 'running' },
    });
    expect(toolEnd).toMatchObject({ call: { name: 'glob_files', status: 'done' } });
    expect(toolEnd && 'call' in toolEnd ? toolEnd.call.preview : '').toContain('huge.bin');

    // The second request must carry the provider's tool_use / tool_result pair.
    // Indexes 0 and 1 are the two halves of the system prompt, 2 the user prompt.
    const second = post.mock.calls[1][1].messages;
    expect(second[3]).toMatchObject({ role: 'assistant', content: [{ type: 'tool_use', id: 'call_1' }] });
    expect(second[4]).toMatchObject({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1' }] });

    const persisted = (await service.getSession(id))?.messages[1];
    expect(persisted?.toolCalls).toHaveLength(1);
    expect(persisted?.toolCalls?.[0]).toMatchObject({ name: 'glob_files', status: 'done' });
  });

  it('reports a denied path back to the model rather than failing the turn', async () => {
    const { id } = await service.createSession();
    await service.send(id, 'read /etc/passwd');
    await firstRequest();

    streams[0].write(
      frame({
        type: 'tool_use',
        tools: [{ id: 'call_1', name: 'file_read', arguments: JSON.stringify({ path: '/etc/passwd' }) }],
      })
    );
    streams[0].write(frame('[DONE]'));

    await vi.waitUntil(() => post.mock.calls.length === 2, { timeout: 3000, interval: 5 });
    expect(events.find(event => event.type === 'tool-end')).toMatchObject({ call: { status: 'denied' } });

    const result = post.mock.calls[1][1].messages[4].content[0];
    expect(result).toMatchObject({ type: 'tool_result', is_error: true });
    expect(result.content).toMatch(/outside the folders shared with you/);

    streams[1].write(frame({ type: 'content', text: 'I cannot read that.' }));
    streams[1].write(frame('[DONE]'));
    await expect(waitFor(events, 'done')).resolves.toMatchObject({ content: 'I cannot read that.' });
  });

  it('reports an unknown tool without aborting the turn', async () => {
    const { id } = await service.createSession();
    await service.send(id, 'go');
    await firstRequest();

    streams[0].write(frame({ type: 'tool_use', tools: [{ id: 'c1', name: 'launch_missiles', arguments: '{}' }] }));
    streams[0].write(frame('[DONE]'));

    await vi.waitUntil(() => post.mock.calls.length === 2, { timeout: 3000, interval: 5 });
    expect(events.find(event => event.type === 'tool-end')).toMatchObject({ call: { status: 'error' } });
  });

  /**
   * Drive `rounds` replies that each ask for one tool, giving the model whatever `argumentsFor`
   * says so a test can choose between a stuck model (the same call every round) and a busy one.
   */
  async function driveRounds(rounds: number, argumentsFor: (round: number) => string): Promise<void> {
    for (let round = 0; round < rounds; round++) {
      await vi.waitUntil(() => streams.length === round + 1, { timeout: 3000, interval: 5 });
      streams[round].write(
        frame({ type: 'tool_use', tools: [{ id: `c${round}`, name: 'glob_files', arguments: argumentsFor(round) }] })
      );
      streams[round].write(frame('[DONE]'));
    }
  }

  it('stops a model repeating the same round, well short of the round ceiling', async () => {
    const { id } = await service.createSession();
    await service.send(id, 'loop');
    await firstRequest();

    // The identical call every round IS the runaway: no result it gets back changes what it
    // asks for next, so it would otherwise run until some far larger budget noticed.
    await driveRounds(6, () => '{"pattern":"*"}');

    const done = await waitFor(events, 'done');
    expect(done).toMatchObject({ stopReason: 'tool_stall_limit' });
    expect(post).toHaveBeenCalledTimes(6);
  });

  it('lets a model that varies its calls run on, then stops it at the round ceiling', async () => {
    service = build({ rounds: 12 });
    const { id } = await service.createSession();
    await service.send(id, 'work');
    await firstRequest();

    // Past the stall budget on purpose: work that keeps changing is not a runaway, and the
    // only thing that may end it is the ceiling.
    await driveRounds(12, round => `{"pattern":"*${round}"}`);

    const done = await waitFor(events, 'done');
    expect(done).toMatchObject({ stopReason: 'tool_turn_limit' });
    expect(post).toHaveBeenCalledTimes(12);
  });

  it('stops a turn that outruns its wall clock', async () => {
    service = build({ wallClockMs: 0 });
    const { id } = await service.createSession();
    await service.send(id, 'slow');
    await firstRequest();

    await driveRounds(1, () => '{"pattern":"*"}');

    const done = await waitFor(events, 'done');
    expect(done).toMatchObject({ stopReason: 'turn_time_limit' });
    // The round that was already in flight still finished; nothing after it started.
    expect(post).toHaveBeenCalledTimes(1);
  });

  describe('automatic extension of a productive turn', () => {
    const sentText = (call: number): string => JSON.stringify(post.mock.calls[call][1].messages);

    it('carries a varied turn past its round budget, tells the model, and stops once the cap is spent', async () => {
      service = build({ rounds: 2 }, async () => 1);
      const { id } = await service.createSession();
      await service.send(id, 'work');
      await firstRequest();

      // Round 2 reaches the budget and is extended once (two more rounds); round 4 has no extension left.
      await driveRounds(4, round => `{"pattern":"*${round}"}`);

      expect(await waitFor(events, 'done')).toMatchObject({ stopReason: 'tool_turn_limit' });
      expect(post).toHaveBeenCalledTimes(4);
      expect(sentText(2)).toContain('extended automatically (1 of 1)');
      // One extension, one note: the stopping round adds none.
      expect(sentText(3).split('extended automatically').length - 1).toBe(1);
    });

    it('carries a turn past its time budget the same way', async () => {
      service = build({ wallClockMs: 0 }, async () => 1);
      const { id } = await service.createSession();
      await service.send(id, 'slow');
      await firstRequest();

      await driveRounds(2, round => `{"pattern":"*${round}"}`);

      expect(await waitFor(events, 'done')).toMatchObject({ stopReason: 'turn_time_limit' });
      expect(post).toHaveBeenCalledTimes(2);
    });

    it('never extends a turn that is repeating the same round', async () => {
      service = build({ rounds: 3 }, async () => 3);
      const { id } = await service.createSession();
      await service.send(id, 'loop');
      await firstRequest();

      // Two repeats in a row by the budget round: short of the stall stop, but not progress either.
      await driveRounds(3, () => '{"pattern":"*"}');

      expect(await waitFor(events, 'done')).toMatchObject({ stopReason: 'tool_turn_limit' });
      expect(post).toHaveBeenCalledTimes(3);
    });

    it('still stops a stalled turn immediately, whatever the setting allows', async () => {
      service = build(undefined, async () => 10);
      const { id } = await service.createSession();
      await service.send(id, 'loop');
      await firstRequest();

      await driveRounds(6, () => '{"pattern":"*"}');

      expect(await waitFor(events, 'done')).toMatchObject({ stopReason: 'tool_stall_limit' });
      expect(post).toHaveBeenCalledTimes(6);
    });

    it('stops at the budget as before when the setting is "always stop"', async () => {
      service = build({ rounds: 2 }, async () => 0);
      const { id } = await service.createSession();
      await service.send(id, 'work');
      await firstRequest();

      await driveRounds(2, round => `{"pattern":"*${round}"}`);

      expect(await waitFor(events, 'done')).toMatchObject({ stopReason: 'tool_turn_limit' });
      expect(post).toHaveBeenCalledTimes(2);
      expect(sentText(1)).not.toContain('extended automatically');
    });
  });

  it('continues a budget-stopped turn in the same message, keeping what it already said', async () => {
    service = build({ rounds: 1 });
    const { id } = await service.createSession();
    const sent = await service.send(id, 'build it');
    await firstRequest();

    streams[0].write(
      frame({
        type: 'content',
        text: 'Reading the config.',
        usage: { inputTokens: 1000, outputTokens: 200, cacheReadInputTokens: 50 },
        credits: { used: 20 },
      })
    );
    await driveRounds(1, () => '{"pattern":"*"}');
    const stopped = await waitFor(events, 'done');
    expect(stopped).toMatchObject({ stopReason: 'tool_turn_limit' });

    events.length = 0;
    const resumed = await service.continueReply(id);
    expect(resumed).toMatchObject({ ok: true, messageId: sent.ok && !sent.queued ? sent.messageId : '' });
    // The resumed run opens by saying what the interrupted one had already spent, so a consumer
    // reads the earlier part from here instead of inferring it from the resumed totals.
    expect(await waitFor(events, 'start')).toMatchObject({
      baseUsage: { inputTokens: 1000, outputTokens: 200, cacheReadInputTokens: 50, creditsUsed: 20 },
    });
    await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });

    // The resumed request replays the interrupted turn's own tool call and its result, which is
    // the whole point: the model carries on with what it already found rather than starting over.
    const replayed = post.mock.calls[1][1].messages;
    expect(replayed[replayed.length - 2].content).toContainEqual(
      expect.objectContaining({ type: 'tool_use', name: 'glob_files' })
    );
    expect(replayed[replayed.length - 1].content[0]).toMatchObject({ type: 'tool_result' });

    streams[1].write(frame({ type: 'content', text: 'Done.' }));
    streams[1].write(frame('[DONE]'));

    const finished = await waitFor(events, 'done');
    expect(finished).toMatchObject({
      messageId: resumed.ok && !resumed.queued ? resumed.messageId : '',
      stopReason: undefined,
    });
    // One message, both rounds, one blank line between them - and the budget stop cleared.
    expect(finished).toMatchObject({ content: 'Reading the config.\n\nDone.' });

    const session = await service.getSession(id);
    expect(session?.messages.filter(message => message.role === 'assistant')).toHaveLength(1);

    // The resumed round is a round of its own rather than being folded into the one before it,
    // so the thread still draws the tool call where it happened.
    const reply = session?.messages.find(message => message.role === 'assistant');
    expect(reply?.rounds).toEqual([
      {
        text: 'Reading the config.',
        toolCallIds: [expect.any(String)],
        timing: expect.any(Object),
        usage: { inputTokens: 1000, outputTokens: 200, cacheReadInputTokens: 50, creditsUsed: 20 },
        model: 'test-model',
        sent: { text: 'Reading the config.' },
      },
      { text: 'Done.', toolCallIds: [], timing: expect.any(Object), model: 'test-model', sent: { text: 'Done.' } },
    ]);
  });

  it('stamps each round of a continued reply with the model its own request went to', async () => {
    service = build({ rounds: 1 });
    const { id } = await service.createSession();
    await service.send(id, 'build it');
    await firstRequest();

    streams[0].write(frame({ type: 'content', text: 'Reading the config.' }));
    await driveRounds(1, () => '{"pattern":"*"}');
    expect(await waitFor(events, 'done')).toMatchObject({ stopReason: 'tool_turn_limit' });

    await service.setSessionModel(id, ChatModels.CLAUDE_5_SONNET);
    events.length = 0;
    expect(await service.continueReply(id)).toMatchObject({ ok: true });
    await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });
    expect(post.mock.calls[1][1].model).toBe(ChatModels.CLAUDE_5_SONNET);
    streams[1].write(frame({ type: 'content', text: 'Done.' }));
    streams[1].write(frame('[DONE]'));
    await waitFor(events, 'done');

    const reply = (await service.getSession(id))?.messages.find(message => message.role === 'assistant');
    expect(reply?.rounds?.map(round => [round.text, round.model])).toEqual([
      ['Reading the config.', 'test-model'],
      ['Done.', ChatModels.CLAUDE_5_SONNET],
    ]);
  });

  describe('a continued reply keeps the model it started on', () => {
    async function stopThenSwitch(firstRound: () => void): Promise<string> {
      service = build({ rounds: 1 });
      const { id } = await service.createSession();
      await service.send(id, 'build it');
      await firstRequest();
      firstRound();
      await driveRounds(1, () => '{"pattern":"*"}');
      expect(await waitFor(events, 'done')).toMatchObject({ stopReason: 'tool_turn_limit' });

      await service.setSessionModel(id, ChatModels.CLAUDE_5_SONNET);
      events.length = 0;
      expect(await service.continueReply(id)).toMatchObject({ ok: true });
      await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });
      return id;
    }

    const reply = async (id: string) =>
      (await service.getSession(id))?.messages.find(message => message.role === 'assistant');

    it('after a budget stop, a switch and Continue', async () => {
      const id = await stopThenSwitch(() => streams[0].write(frame({ type: 'content', text: 'Reading the config.' })));
      streams[1].write(frame({ type: 'content', text: 'Done.' }));
      streams[1].write(frame('[DONE]'));
      await waitFor(events, 'done');

      const finished = await reply(id);
      expect(finished?.model).toBe('test-model');
      expect(finished?.rounds?.map(round => round.model)).toEqual(['test-model', ChatModels.CLAUDE_5_SONNET]);
    });

    it('after a stop before the first token', async () => {
      const id = await stopThenSwitch(() => undefined);
      streams[1].write(frame({ type: 'content', text: 'Done.' }));
      streams[1].write(frame('[DONE]'));
      await waitFor(events, 'done');

      const finished = await reply(id);
      expect(finished?.model).toBe('test-model');
      expect(finished?.rounds?.map(round => [round.text, round.model])).toEqual([
        ['', 'test-model'],
        ['Done.', ChatModels.CLAUDE_5_SONNET],
      ]);
    });

    it('when the stored message has no rounds, stamping the one it resumes as', async () => {
      service = build({ rounds: 1 });
      const { id } = await service.createSession();
      await service.send(id, 'build it');
      await firstRequest();
      streams[0].write(frame({ type: 'content', text: 'Reading the config.' }));
      await driveRounds(1, () => '{"pattern":"*"}');
      await waitFor(events, 'done');
      const stopped = await reply(id);
      await store.updateMessage(id, stopped?.id ?? '', { rounds: undefined });

      await service.setSessionModel(id, ChatModels.CLAUDE_5_SONNET);
      events.length = 0;
      expect(await service.continueReply(id)).toMatchObject({ ok: true });
      await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });
      streams[1].write(frame({ type: 'content', text: 'Done.' }));
      streams[1].write(frame('[DONE]'));
      await waitFor(events, 'done');

      expect((await reply(id))?.rounds?.map(round => round.model)).toEqual(['test-model', ChatModels.CLAUDE_5_SONNET]);
    });

    it('when the continued run fails after finishing a round of its own, keeping that round too', async () => {
      service = build({ rounds: 2 });
      const { id } = await service.createSession();
      await service.send(id, 'build it');
      await firstRequest();
      streams[0].write(frame({ type: 'content', text: 'Reading the config.' }));
      await driveRounds(2, () => '{"pattern":"*"}');
      expect(await waitFor(events, 'done')).toMatchObject({ stopReason: 'tool_turn_limit' });

      events.length = 0;
      expect(await service.continueReply(id)).toMatchObject({ ok: true });
      await vi.waitUntil(() => streams.length === 3, { timeout: 3000, interval: 5 });
      streams[2].write(frame({ type: 'content', text: 'Found it.' }));
      streams[2].write(
        frame({ type: 'tool_use', tools: [{ id: 'c2', name: 'glob_files', arguments: '{"pattern":"*"}' }] })
      );
      streams[2].write(frame('[DONE]'));
      await vi.waitUntil(() => streams.length === 4, { timeout: 3000, interval: 5 });
      streams[3].destroy(new Error('the server fell over'));
      await waitFor(events, 'error');

      const failed = await reply(id);
      expect(failed?.rounds?.map(round => [round.toolCallIds, round.text])).toEqual([
        [['c0'], 'Reading the config.'],
        [['c1'], ''],
        [['c2'], 'Found it.'],
      ]);

      await service.send(id, 'try again');
      await vi.waitUntil(() => streams.length === 5, { timeout: 3000, interval: 5 });
      const wire = JSON.stringify(post.mock.calls[4][1].messages);
      expect(wire).toContain('"id":"c2"');
      expect(wire).toContain('Found it.');
    });

    it('keeps a round for a continued run that called no tools, so its model can be told', async () => {
      service = build({ wallClockMs: 0 });
      const { id } = await service.createSession();
      await service.send(id, 'build it');
      await firstRequest();
      streams[0].write(frame({ type: 'content', text: 'Thinking.' }));
      streams[0].write(frame('[DONE]'));
      await waitFor(events, 'done');
      const stopped = await reply(id);
      expect(stopped?.rounds).toBeUndefined();
      await store.updateMessage(id, stopped?.id ?? '', { stopReason: 'turn_time_limit' });

      service = build();
      await service.setSessionModel(id, ChatModels.CLAUDE_5_SONNET);
      events.length = 0;
      expect(await service.continueReply(id)).toMatchObject({ ok: true });
      await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });
      streams[1].write(frame({ type: 'content', text: 'Done.', usage: { inputTokens: 5, outputTokens: 2 } }));
      streams[1].write(frame('[DONE]'));
      await waitFor(events, 'done');

      const finished = await reply(id);
      expect(finished?.model).toBe('test-model');
      expect(finished?.rounds?.map(round => round.model)).toEqual(['test-model', ChatModels.CLAUDE_5_SONNET]);
    });

    it('carries the context snapshot model for a reply stored before it was stamped', async () => {
      service = build({ rounds: 1 });
      const { id } = await service.createSession();
      await service.send(id, 'build it');
      await firstRequest();
      streams[0].write(frame({ type: 'content', text: 'Reading the config.' }));
      await driveRounds(1, () => '{"pattern":"*"}');
      await waitFor(events, 'done');
      const stopped = await reply(id);
      await store.updateMessage(id, stopped?.id ?? '', {
        model: undefined,
        rounds: undefined,
        contextSnapshot: { model: 'test-model', inputTokens: 10, overhead: [] },
      });

      await service.setSessionModel(id, ChatModels.CLAUDE_5_SONNET);
      events.length = 0;
      expect(await service.continueReply(id)).toMatchObject({ ok: true });
      await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });
      streams[1].write(frame({ type: 'content', text: 'Done.' }));
      streams[1].write(frame('[DONE]'));
      await waitFor(events, 'done');

      const finished = await reply(id);
      expect(finished?.model).toBe('test-model');
      expect(finished?.rounds?.[0].model).toBe('test-model');
    });

    it('attributes an empty context-limit round to the model that overflowed', async () => {
      const id = await stopThenSwitch(() => streams[0].write(frame({ type: 'content', text: 'Reading the config.' })));
      streams[1].destroy(new Error('context window exceeded'));

      const expected = {
        model: 'test-model',
        stopReason: 'context_limit',
        contextLimitModel: ChatModels.CLAUDE_5_SONNET,
        rounds: [{ model: 'test-model' }],
      };
      expect(await waitFor(events, 'done')).toMatchObject(expected);
      expect(await reply(id)).toMatchObject(expected);
    });

    it('when the continued run fails', async () => {
      const id = await stopThenSwitch(() => streams[0].write(frame({ type: 'content', text: 'Reading the config.' })));
      streams[1].destroy(new Error('the server fell over'));
      await waitFor(events, 'error');

      const failed = await reply(id);
      expect(failed).toMatchObject({ model: 'test-model', error: 'the server fell over' });
      expect(failed?.rounds?.map(round => [round.text, round.model])).toEqual([['Reading the config.', 'test-model']]);
    });

    it('when the continued run fails, keeping the artifacts the reply already published', async () => {
      service = build({ rounds: 1 });
      const { id } = await service.createSession();
      await service.send(id, 'build it');
      await firstRequest();
      streams[0].write(frame({ type: 'content', text: 'Reading the config.' }));
      await driveRounds(1, () => '{"pattern":"*"}');
      await waitFor(events, 'done');
      const stopped = await reply(id);
      const artifact = { id: 'a1', type: 'code', title: 'Plan', content: 'step 1', mimeType: 'text/plain' };
      await store.updateMessage(id, stopped?.id ?? '', { artifacts: [artifact] });

      events.length = 0;
      expect(await service.continueReply(id)).toMatchObject({ ok: true });
      await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });
      streams[1].destroy(new Error('the server fell over'));
      await waitFor(events, 'error');

      expect((await reply(id))?.artifacts).toEqual([artifact]);
    });
  });

  it('records each round with the calls it made, so a reply can be drawn in order', async () => {
    const { id } = await service.createSession();
    await service.send(id, 'go');
    await firstRequest();

    streams[0].write(frame({ type: 'content', text: 'Looking for the config.' }));
    await driveRounds(1, () => '{"pattern":"*.json"}');
    await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });
    streams[1].write(frame({ type: 'content', text: 'Now reading it.' }));
    await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });
    streams[1].write(
      frame({ type: 'tool_use', tools: [{ id: 'c2', name: 'glob_files', arguments: '{"pattern":"*"}' }] })
    );
    streams[1].write(frame('[DONE]'));
    await vi.waitUntil(() => streams.length === 3, { timeout: 3000, interval: 5 });
    streams[2].write(frame({ type: 'content', text: 'Here is what I found.' }));
    streams[2].write(frame('[DONE]'));

    const done = await waitFor(events, 'done');
    expect(done).toMatchObject({
      content: 'Looking for the config.\n\nNow reading it.\n\nHere is what I found.',
      rounds: [
        { text: 'Looking for the config.', toolCallIds: [expect.any(String)] },
        { text: 'Now reading it.', toolCallIds: ['c2'] },
        // The round that ends the turn ran nothing, and is still a round: it carries the answer.
        { text: 'Here is what I found.', toolCallIds: [] },
      ],
    });
  });

  it('ends a turn whose context ran out with its own reason, keeping the work before it', async () => {
    const { id } = await service.createSession();
    await service.send(id, 'a long one');
    await firstRequest();

    streams[0].write(frame({ type: 'content', text: 'Working through it.' }));
    await driveRounds(1, () => '{"pattern":"*"}');
    await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });

    // What a provider says when the conversation has outgrown the window. It arrives as a
    // failed request, and the turn must not be thrown away over it.
    streams[1].destroy(new Error('prompt is too long: 213000 tokens > 200000 maximum'));

    const done = await waitFor(events, 'done');
    expect(done).toMatchObject({ stopReason: 'context_limit', content: 'Working through it.' });
    // Not a budget stop, so no Continue is offered: the same oversized request cannot succeed.
    expect(isTurnBudgetStop('context_limit')).toBe(false);
  });

  it('still fails the reply on an error that is not the context running out', async () => {
    const { id } = await service.createSession();
    await service.send(id, 'go');
    await firstRequest();

    streams[0].destroy(new Error('the server fell over'));

    await expect(waitFor(events, 'error')).resolves.toMatchObject({ message: 'the server fell over' });
  });

  it('refuses to continue a turn that was not stopped by a budget', async () => {
    const { id } = await service.createSession();
    await service.send(id, 'hi');
    await firstRequest();
    streams[0].write(frame({ type: 'content', text: 'All done.' }));
    streams[0].write(frame('[DONE]'));
    await waitFor(events, 'done');

    await expect(service.continueReply(id)).resolves.toMatchObject({ ok: false });
  });

  it('stamps each round and tool call with when it ran, and keeps the stamps off the wire', async () => {
    let clock = 1_000;
    const tick = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 10));
    try {
      const { id } = await service.createSession();
      await service.send(id, 'what is the largest file?');
      await firstRequest();
      streams[0].write(
        frame({
          type: 'tool_use',
          tools: [{ id: 'call_1', name: 'glob_files', arguments: JSON.stringify({ pattern: '*' }) }],
        })
      );
      streams[0].write(frame('[DONE]'));
      await vi.waitUntil(() => post.mock.calls.length === 2, { timeout: 3000, interval: 5 });
      streams[1].write(frame({ type: 'content', text: 'huge.bin.' }));
      streams[1].write(frame('[DONE]'));
      await waitFor(events, 'done');

      const stored = (await service.getSession(id))?.messages[1];
      expect(stored?.rounds).toHaveLength(2);
      for (const round of stored?.rounds ?? []) {
        const timing = round.timing;
        expect(timing?.firstTokenAt).toBeDefined();
        expect(timing!.startedAt).toBeLessThanOrEqual(timing!.firstTokenAt!);
        expect(timing!.firstTokenAt!).toBeLessThanOrEqual(timing!.endedAt);
      }
      expect(stored!.rounds![0].timing!.endedAt).toBeLessThanOrEqual(stored!.rounds![1].timing!.startedAt);
      const call = stored?.toolCalls?.[0];
      expect(call?.startedAt).toBeDefined();
      expect(call!.startedAt!).toBeLessThan(call!.endedAt!);

      await service.send(id, 'and the smallest?');
      await vi.waitUntil(() => post.mock.calls.length === 3, { timeout: 3000, interval: 5 });
      const wire = JSON.stringify(post.mock.calls.map(entry => entry[1].messages));
      expect(wire).toContain('tool_use');
      expect(wire).not.toMatch(/startedAt|firstTokenAt|endedAt|"timing"|"detail"/);
    } finally {
      tick.mockRestore();
    }
  });
  describe('plan reminders', () => {
    const planCall = (id: string, ...statuses: string[]): Record<string, unknown> => ({
      id,
      name: 'todo_write',
      arguments: JSON.stringify({
        todos: statuses.map((status, index) => ({ content: `step ${index + 1}`, status })),
      }),
    });

    const wireOf = (request: number): string => JSON.stringify(post.mock.calls[request][1].messages);
    /** Only the running turn: earlier turns replay the nudges they were sent. */
    const turnWireOf = (request: number): string => {
      const messages: { role: string; content: unknown }[] = post.mock.calls[request][1].messages;
      const prompt = messages.findLastIndex(message => message.role === 'user' && typeof message.content === 'string');
      return JSON.stringify(messages.slice(prompt));
    };

    /** Three tool rounds that leave the plan alone - enough to earn a nudge if one is owed. */
    async function bareRounds(from: number): Promise<void> {
      for (const round of [from, from + 1, from + 2]) {
        await vi.waitUntil(() => streams.length === round + 1, { timeout: 3000, interval: 5 });
        streams[round].write(
          frame({ type: 'tool_use', tools: [{ id: `c${round}`, name: 'glob_files', arguments: '{"pattern":"*"}' }] })
        );
        streams[round].write(frame('[DONE]'));
      }
      // The third round's results go back as a fourth request, which is the one a nudge rides on.
      await vi.waitUntil(() => streams.length === from + 4, { timeout: 3000, interval: 5 });
    }

    /** Close a turn out, so nothing is still in flight when the next test reassigns the mocks. */
    async function endTurn(stream: number, dones: number): Promise<void> {
      streams[stream].write(frame({ type: 'content', text: 'Done.' }));
      streams[stream].write(frame('[DONE]'));
      await vi.waitUntil(() => events.filter(event => event.type === 'done').length === dones, {
        timeout: 3000,
        interval: 5,
      });
    }

    it('nudges a turn that has gone three rounds without touching an unfinished plan', async () => {
      const { id } = await service.createSession();
      await service.send(id, 'do the work');
      await firstRequest();

      streams[0].write(frame({ type: 'tool_use', tools: [planCall('p0', 'in_progress', 'pending')] }));
      streams[0].write(frame('[DONE]'));
      for (const round of [1, 2, 3]) {
        await vi.waitUntil(() => streams.length === round + 1, { timeout: 3000, interval: 5 });
        streams[round].write(
          frame({ type: 'tool_use', tools: [{ id: `c${round}`, name: 'glob_files', arguments: '{"pattern":"*"}' }] })
        );
        streams[round].write(frame('[DONE]'));
      }
      await vi.waitUntil(() => streams.length === 5, { timeout: 3000, interval: 5 });

      // Three bare rounds after the plan, and not one before: the count restarts at the write.
      expect(wireOf(2)).not.toContain('system-reminder');
      expect(wireOf(3)).not.toContain('system-reminder');
      expect(wireOf(4)).toContain('still has unfinished items');

      streams[4].write(frame({ type: 'content', text: 'Done.' }));
      streams[4].write(frame('[DONE]'));
      await waitFor(events, 'done');

      // The rebuilt history replays the nudge where it was sent, so a later turn's prefix is
      // byte-for-byte the one the last round cached; the stored results stay clean.
      await service.send(id, 'thanks');
      await vi.waitUntil(() => post.mock.calls.length === 6, { timeout: 3000, interval: 5 });
      const unmarked = ({ cache: _cache, ...rest }: { cache?: boolean }) => rest;
      const lastRound = post.mock.calls[4][1].messages;
      expect(post.mock.calls[5][1].messages.slice(0, lastRound.length).map(unmarked)).toEqual(lastRound.map(unmarked));
      const stored = (await service.getSession(id))?.messages[1];
      expect(JSON.stringify(stored?.toolCalls)).not.toContain('system-reminder');
    });

    it('stops nudging once the plan is two replies back and off the panel', async () => {
      const { id } = await service.createSession();
      await service.send(id, 'several things');
      await firstRequest();

      // All pending, so the turn ending on text earns no in-progress nudge of its own.
      streams[0].write(frame({ type: 'tool_use', tools: [planCall('p0', 'pending', 'pending')] }));
      streams[0].write(frame('[DONE]'));
      await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });
      streams[1].write(frame({ type: 'content', text: 'Plan written.' }));
      streams[1].write(frame('[DONE]'));
      await waitFor(events, 'done');

      // One reply back: the plan is still on the panel while this turn runs, so it still counts.
      await service.send(id, 'carry on');
      await bareRounds(2);
      expect(wireOf(5)).toContain('still has unfinished items');
      await endTurn(5, 2);

      // Two replies back: the panel has dropped it, and so has the nudge.
      await service.send(id, 'and again');
      await bareRounds(6);
      expect(turnWireOf(9)).not.toContain('system-reminder');
      await endTurn(9, 3);
    });

    it('carries an item left in progress into the next turn, but lets a pending plan be', async () => {
      const { id } = await service.createSession();
      await service.send(id, 'start it');
      await firstRequest();

      streams[0].write(frame({ type: 'tool_use', tools: [planCall('p0', 'completed', 'pending')] }));
      streams[0].write(frame('[DONE]'));
      await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });
      streams[1].write(frame({ type: 'content', text: 'Which one next?' }));
      streams[1].write(frame('[DONE]'));
      await waitFor(events, 'done');

      // Ending on a question with pending work left is ordinary, not a forgotten update.
      await service.send(id, 'the first');
      await vi.waitUntil(() => post.mock.calls.length === 3, { timeout: 3000, interval: 5 });
      expect(wireOf(2)).not.toContain('system-reminder');

      streams[2].write(frame({ type: 'tool_use', tools: [planCall('p1', 'completed', 'in_progress')] }));
      streams[2].write(frame('[DONE]'));
      await vi.waitUntil(() => streams.length === 4, { timeout: 3000, interval: 5 });
      streams[3].write(frame({ type: 'content', text: 'Typecheck and lint are green.' }));
      streams[3].write(frame('[DONE]'));
      await vi.waitUntil(() => events.filter(event => event.type === 'done').length === 2, {
        timeout: 3000,
        interval: 5,
      });

      await service.send(id, 'anything else?');
      await vi.waitUntil(() => post.mock.calls.length === 5, { timeout: 3000, interval: 5 });
      const sent = post.mock.calls[4][1].messages;
      expect(JSON.stringify(sent[sent.length - 1])).toContain('still in progress on the plan');
      expect((await service.getSession(id))?.messages.map(m => m.content).join()).not.toContain('system-reminder');
    });
  });
});
