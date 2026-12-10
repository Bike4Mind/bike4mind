import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { ChatStreamEvent } from '@shared/chat';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService } from './ChatService';
import { TRANSCRIPT_CHARS } from './compaction';
import { MessageQueue } from './MessageQueue';
import type { ModelCatalog } from './ModelCatalog';
import { SessionStore } from './SessionStore';
import type { AccessStore } from './tools/AccessStore';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

/**
 * What `/clear` and `/compact` do to a conversation, end to end through the service.
 *
 * The round trip is stubbed at the axios instance, the same way the pruning tests stub it: these
 * assertions are about which messages reach the wire and what survives a failure, and a real
 * completion would answer neither question.
 */

function frame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

interface WireMessage {
  role: string;
  content: string | unknown[];
}

describe('ChatService context boundaries', () => {
  let service: ChatService;
  let events: ChatStreamEvent[];
  let streams: PassThrough[];
  let sent: string[];
  let store: SessionStore;
  let failNextRequest: boolean;
  let modelWindow: number;

  beforeEach(async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-boundary-')));
    store = new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-boundary-sessions-')), 'test-model');
    // Bound per test: a previous service replying late must not push into this test's events.
    const emitted: ChatStreamEvent[] = [];
    events = emitted;
    const opened: PassThrough[] = [];
    streams = opened;
    sent = [];
    failNextRequest = false;
    modelWindow = 1_050_000;
    const catalog = () => [{ id: 'test-model', name: 'Test model', contextWindow: modelWindow }];

    const post = vi.fn().mockImplementation((_url: string, body: { messages: unknown[] }) => {
      if (failNextRequest) {
        failNextRequest = false;
        return Promise.reject(new Error('the network went away'));
      }
      sent.push(JSON.stringify(body.messages));
      const stream = new PassThrough();
      opened.push(stream);
      return Promise.resolve({ data: stream, status: 200 });
    });

    service = new ChatService({
      store,
      access: { list: async () => [root] } as unknown as AccessStore,
      logger: { debug: vi.fn(), warn: vi.fn() },
      getApiClient: () =>
        ({
          get: vi.fn().mockResolvedValue({}),
          getAxiosInstance: () => ({ post }),
        }) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: event => emitted.push(event),
      queue: new MessageQueue(() => undefined),
      models: {
        cached: () => catalog(),
        list: async () => ({ models: catalog() }),
      } as unknown as ModelCatalog,
    });
  });

  /** Answer the request at `index` with one text event, then end the stream. */
  async function answer(index: number, text: string): Promise<void> {
    await vi.waitUntil(() => streams.length === index + 1, { timeout: 3000, interval: 5 });
    streams[index].write(frame({ type: 'content', text }));
    streams[index].write(frame('[DONE]'));
  }

  async function settled(count: number): Promise<void> {
    await vi.waitUntil(() => events.filter(event => event.type === 'done').length === count, {
      timeout: 3000,
      interval: 5,
    });
  }

  function wire(index: number): WireMessage[] {
    return JSON.parse(sent[index]) as WireMessage[];
  }

  /** Answer with a reply whose request the server measured at `inputTokens` of context. */
  async function answerMeasured(index: number, text: string, inputTokens: number): Promise<void> {
    await vi.waitUntil(() => streams.length === index + 1, { timeout: 3000, interval: 5 });
    const usage = { inputTokens: 2000, cacheReadInputTokens: inputTokens - 2000 };
    streams[index].write(frame({ type: 'content', text, usage }));
    streams[index].write(frame('[DONE]'));
  }

  /**
   * A new conversation, named so its first prompt sends no title request: with a model catalog
   * in place one would go out, and take the stream each test expects its next turn on.
   */
  async function created(): Promise<string> {
    const { id } = await service.createSession();
    await service.renameSession(id, 'Widgets');
    return id;
  }

  /** A conversation with one finished exchange in it. */
  async function started(): Promise<string> {
    const id = await created();
    await service.send(id, 'tell me about widgets');
    await answer(0, 'Widgets are small.');
    await settled(1);
    return id;
  }

  it('stops sending what came before a clear, and keeps sending what comes after', async () => {
    const id = await started();
    expect(await service.clearContext(id)).toMatchObject({ ok: true });

    await service.send(id, 'and now something else');
    await answer(1, 'Of course.');
    await settled(2);

    const text = JSON.stringify(wire(1));
    expect(text).not.toContain('widgets');
    expect(text).not.toContain('Widgets are small.');
    expect(text).toContain('and now something else');
  });

  it('keeps the conversation itself: its project, branch, and approval mode', async () => {
    const id = await started();
    await store.setProject(id, {
      directory: '/tmp/project',
      name: 'project',
      branch: 'feat/x',
      workspace: false,
      workingDirectory: '/tmp/project',
      contextDirectories: [],
    });
    await store.setApprovalMode(id, 'auto');

    const before = await store.get(id);
    const result = await service.clearContext(id);
    expect(result.ok).toBe(true);
    const after = await store.get(id);

    expect(after?.id).toBe(before?.id);
    expect(after?.project).toEqual(before?.project);
    expect(after?.approvalMode).toBe('auto');
  });

  it('deletes nothing - the cleared messages are still in the session file', async () => {
    const id = await started();
    const before = await store.get(id);
    await service.clearContext(id);
    const after = await store.get(id);

    expect(after?.messages.slice(0, before?.messages.length)).toEqual(before?.messages);
    expect(after?.messages.at(-1)?.boundary).toEqual({ kind: 'clear' });
  });

  it('refuses a clear that would separate nothing', async () => {
    const id = await started();
    await service.clearContext(id);
    expect(await service.clearContext(id)).toEqual({ ok: false, error: expect.stringContaining('nothing') });
  });

  it('carries a compaction summary across the boundary and sends it as the lead message', async () => {
    const id = await started();

    const compacting = service.compactContext(id, 'focus on the widget work');
    await answer(1, 'The user asked about widgets. Nothing is open.');
    expect(await compacting).toMatchObject({ ok: true });

    // The focus rode along with the transcript, on the summary request.
    expect(wire(1).at(-1)?.content).toContain('focus on the widget work');

    await service.send(id, 'carry on');
    await answer(2, 'Right.');
    await settled(2);

    const next = wire(2);
    expect(JSON.stringify(next)).not.toContain('Widgets are small.');
    const summary = next.find(message => String(message.content).includes('The user asked about widgets'));
    expect(summary).toBeDefined();
    // Framed, so the model reads it as its own record rather than as the user typing notes.
    expect(String(summary?.content)).toContain('compacted');
  });

  it('refuses to compact while a turn is streaming, and changes nothing', async () => {
    const id = await started();
    void service.send(id, 'a long one');
    await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });

    const before = await store.get(id);
    const result = await service.compactContext(id, '');
    expect(result).toEqual({ ok: false, error: expect.stringContaining('still replying') });
    expect((await store.get(id))?.messages).toEqual(before?.messages);

    await answer(1, 'Done.');
    await settled(2);
  });

  /**
   * The one outcome this feature must never have. A boundary applied around a summary that never
   * arrived drops the history and puts nothing in its place, and nothing in the app or in the
   * file on disk can get it back.
   */
  it('leaves the message list byte-identical when the summary fails', async () => {
    const id = await started();
    const before = JSON.stringify((await store.get(id))?.messages);

    failNextRequest = true;
    const result = await service.compactContext(id, '');
    expect(result.ok).toBe(false);
    expect(JSON.stringify((await store.get(id))?.messages)).toBe(before);
  });

  it('leaves the message list byte-identical when the summary comes back empty', async () => {
    const id = await started();
    const before = JSON.stringify((await store.get(id))?.messages);

    const compacting = service.compactContext(id, '');
    await answer(1, '   ');
    expect(await compacting).toEqual({ ok: false, error: expect.stringContaining('empty') });
    expect(JSON.stringify((await store.get(id))?.messages)).toBe(before);
  });

  /**
   * What a long session needs to survive a compaction word for word: the user's standing
   * instructions, and the turns in hand when it happened.
   */
  describe('what a compaction carries verbatim', () => {
    async function threeExchanges(): Promise<string> {
      const id = await created();
      await service.send(id, 'RULE: address every finding, blockers included, without asking');
      await answer(0, 'Understood, all findings.');
      await settled(1);
      await service.send(id, 'now look at the second file');
      await answer(1, 'SECOND REPLY');
      await settled(2);
      await service.send(id, 'and the third');
      await answer(2, 'THIRD REPLY');
      await settled(3);
      return id;
    }

    it('summarises only what came before the latest turns, and sends those turns as they were', async () => {
      const id = await threeExchanges();

      const compacting = service.compactContext(id, '');
      await answer(3, 'HANDOFF: the first exchange.');
      expect(await compacting).toMatchObject({ ok: true });

      const request = JSON.stringify(wire(3));
      expect(request).toContain('RULE: address every finding');
      expect(request).not.toContain('SECOND REPLY');
      expect(request).toContain('kept verbatim after your note');

      await service.send(id, 'carry on');
      await answer(4, 'Right.');
      await settled(4);

      const next = wire(4).map(message => JSON.stringify(message.content));
      const summary = next.findIndex(text => text.includes('HANDOFF'));
      expect(summary).toBeGreaterThanOrEqual(0);
      expect(next[summary]).toContain('RULE: address every finding');
      expect(next[summary]).toContain('Instructions here still');
      expect(next.findIndex(text => text.includes('now look at the second file'))).toBeGreaterThan(summary);
      expect(next.findIndex(text => text.includes('THIRD REPLY'))).toBeGreaterThan(summary);
      expect(next.some(text => text.includes('Understood, all findings.'))).toBe(false);
    });

    it('carries the user words forward through a second compaction', async () => {
      const id = await threeExchanges();
      const first = service.compactContext(id, '');
      await answer(3, 'HANDOFF ONE');
      expect(await first).toMatchObject({ ok: true });

      await service.send(id, 'fourth');
      await answer(4, 'FOURTH REPLY');
      await settled(4);
      const second = service.compactContext(id, '');
      await answer(5, 'HANDOFF TWO');
      expect(await second).toMatchObject({ ok: true });

      const marker = (await store.get(id))?.messages.at(-1);
      expect(marker?.content).toBe('HANDOFF TWO');
      expect(marker?.boundary?.userMessages?.[0]).toBe(
        'RULE: address every finding, blockers included, without asking'
      );
      expect(marker?.boundary?.userMessages).toContain('now look at the second file');
    });
  });

  it('keeps a summary cut off at its ceiling, marked as cut off', async () => {
    const id = await started();

    const compacting = service.compactContext(id, '');
    await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });
    streams[1].write(frame({ type: 'content', text: 'The user asked about wid', stopReason: 'max_tokens' }));
    streams[1].write(frame('[DONE]'));
    expect(await compacting).toMatchObject({ ok: true });

    const marker = (await store.get(id))?.messages.at(-1);
    expect(marker?.boundary).toEqual({ kind: 'compact', userMessages: ['tell me about widgets'] });
    expect(marker?.content).toMatch(/^The user asked about wid\n\n\[This handoff note was cut off/);
  });

  it('gives a hosted summary the transcript budget its window allows, past the 120k fallback', async () => {
    const id = await created();
    for (let turn = 0; turn < 25; turn++) {
      await service.send(id, `prompt ${turn} ${'x'.repeat(3000)}`);
      await answer(turn, `reply ${turn} ${'y'.repeat(3000)}`);
      await settled(turn + 1);
    }

    const compacting = service.compactContext(id, '');
    await answer(25, 'The user sent many long prompts.');
    expect(await compacting).toMatchObject({ ok: true });

    const transcript = String(wire(25).at(-1)?.content);
    expect(transcript.length).toBeGreaterThan(TRANSCRIPT_CHARS);
    expect(transcript).not.toContain('omitted for length');
  });

  it('retries a hosted summary refused for length with the budget that always fits', async () => {
    const id = await created();
    for (let turn = 0; turn < 25; turn++) {
      await service.send(id, `prompt ${turn} ${'x'.repeat(3000)}`);
      await answer(turn, `reply ${turn} ${'y'.repeat(3000)}`);
      await settled(turn + 1);
    }

    const compacting = service.compactContext(id, '');
    await vi.waitUntil(() => streams.length === 26, { timeout: 3000, interval: 5 });
    streams[25].destroy(new Error('prompt is too long: 213000 tokens > 200000 maximum'));
    await answer(26, 'The user sent many long prompts.');
    expect(await compacting).toMatchObject({ ok: true });

    expect(String(wire(25).at(-1)?.content).length).toBeGreaterThan(TRANSCRIPT_CHARS);
    const retried = String(wire(26).at(-1)?.content);
    expect(retried).toContain('omitted for length');
    expect(retried.length).toBeLessThan(TRANSCRIPT_CHARS + 1_000);
  });

  describe('automatic compaction', () => {
    /** One exchange whose last request measured `measured` tokens of context. */
    async function grown(measured: number): Promise<string> {
      const id = await created();
      await service.send(id, 'tell me about widgets');
      await answerMeasured(0, 'Widgets are small.', measured);
      await settled(1);
      return id;
    }

    function progress(): ChatStreamEvent[] {
      return events.filter(event => event.type === 'auto-compact');
    }

    it('compacts before the next message once the context passes the capped limit, then sends it', async () => {
      const id = await grown(370_000);

      const sending = service.send(id, 'carry on');
      await answer(1, 'The user asked about widgets. Next: carry on.');
      expect(await sending).toMatchObject({ ok: true });
      await answer(2, 'Carrying on.');
      await settled(2);

      // Request 1 was the summary and request 2 the turn: the summary leads, framed as the
      // record of the work, and the old exchange is gone from the wire.
      const next = wire(2);
      expect(JSON.stringify(next)).not.toContain('Widgets are small.');
      const summary = next.find(message => String(message.content).includes('Next: carry on'));
      expect(String(summary?.content)).toContain('compacted');
      expect(JSON.stringify(next.at(-1))).toContain('carry on');

      const messages = (await store.get(id))?.messages ?? [];
      const boundary = messages.findIndex(message => message.boundary);
      expect(messages[boundary]?.boundary).toMatchObject({ kind: 'compact', automatic: true });
      expect(messages[boundary + 1]).toMatchObject({ role: 'user', content: 'carry on' });

      expect(progress()).toEqual([
        { type: 'auto-compact', sessionId: id, seq: expect.any(Number), running: true },
        { type: 'auto-compact', sessionId: id, seq: expect.any(Number), running: false },
      ]);
    });

    it('does not compact again on the turn after, when the context is back under the limit', async () => {
      const id = await grown(370_000);
      void service.send(id, 'carry on');
      await answer(1, 'Summary.');
      await answerMeasured(2, 'Carrying on.', 12_000);
      await settled(2);

      await service.send(id, 'and the next step');
      await answer(3, 'Done.');
      await settled(3);

      // Turn, summary, turn, turn - no second summary.
      expect(sent).toHaveLength(4);
      expect(progress()).toHaveLength(2);
      expect((await store.get(id))?.messages.filter(message => message.boundary)).toHaveLength(1);
    });

    it('measures against the model window when that is smaller than the cap', async () => {
      modelWindow = 200_000;
      const id = await grown(185_000);

      void service.send(id, 'carry on');
      await answer(1, 'Summary.');
      await answer(2, 'Carrying on.');
      await settled(2);

      expect((await store.get(id))?.messages.some(message => message.boundary?.automatic)).toBe(true);
    });

    it('leaves the same context alone under a window the cap applies to', async () => {
      const id = await grown(185_000);

      await service.send(id, 'carry on');
      await answer(1, 'Carrying on.');
      await settled(2);

      expect(sent).toHaveLength(2);
      expect(progress()).toHaveLength(0);
    });

    it('still sends the message when the summary fails, and says it did not compact', async () => {
      const id = await grown(370_000);

      failNextRequest = true;
      expect(await service.send(id, 'carry on')).toMatchObject({ ok: true });
      await answer(1, 'Carrying on.');
      await settled(2);

      const messages = (await store.get(id))?.messages ?? [];
      expect(messages.some(message => message.boundary)).toBe(false);
      expect(messages.at(-2)).toMatchObject({ role: 'user', content: 'carry on' });
      expect(JSON.stringify(wire(1))).toContain('Widgets are small.');
      expect(progress().at(-1)).toMatchObject({
        running: false,
        error: expect.stringContaining('the network went away'),
      });
    });

    it('queues a message sent during the compaction behind the turn it is compacting for', async () => {
      const id = await grown(370_000);

      const first = service.send(id, 'carry on');
      await vi.waitUntil(() => streams.length === 2, { timeout: 3000, interval: 5 });
      expect(await service.send(id, 'and also this')).toMatchObject({ ok: true, queued: true });

      await answer(1, 'Summary.');
      await first;
      await answer(2, 'Carrying on.');
      await settled(2);
      await answer(3, 'And that.');
      await settled(3);

      const typed = ((await store.get(id))?.messages ?? []).filter(
        message => message.role === 'user' && !message.system
      );
      expect(typed.map(message => message.content)).toEqual(['tell me about widgets', 'carry on', 'and also this']);
    });
  });
});
