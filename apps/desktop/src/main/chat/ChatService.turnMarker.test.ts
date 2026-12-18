import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { ChatStreamEvent } from '@shared/chat';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService } from './ChatService';
import { AttachmentStore } from './AttachmentStore';
import { MessageQueue } from './MessageQueue';
import { SessionStore } from './SessionStore';
import type { AccessStore } from './tools/AccessStore';
import { readTurnMarker } from './turnMarkers';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

function frame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

/**
 * The turn marker a local turn keeps on disk for the startup sweep (see turnMarkers): written
 * before the turn stores anything, moved on before a mid-turn message splits the reply, and
 * removed only once the final reply is stored.
 */
describe('ChatService turn markers', () => {
  let store: SessionStore;
  let service: ChatService;
  let events: ChatStreamEvent[];
  let streams: PassThrough[];
  let post: ReturnType<typeof vi.fn>;
  /** Every marker write and removal, and every message stored, in the order they happened. */
  let log: string[];

  const streamFor = (index: number) => {
    streams[index] ??= new PassThrough();
    return streams[index];
  };

  const waitForPost = (count: number) =>
    vi.waitUntil(() => post.mock.calls.length === count, { timeout: 2000, interval: 5 });

  const waitForDone = (count: number) =>
    vi.waitUntil(() => events.filter(event => event.type === 'done').length === count, {
      timeout: 2000,
      interval: 5,
    });

  const finishReply = (index: number, text = 'reply') => {
    streamFor(index).write(frame({ type: 'content', text, stopReason: 'end_turn' }));
    streamFor(index).write(frame('[DONE]'));
  };

  const starts = () => events.filter(event => event.type === 'start').map(event => event.messageId);

  beforeEach(async () => {
    store = new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-turn-marker-')), 'test-model');
    events = [];
    streams = [];
    log = [];
    const writeTurnMarker = store.writeTurnMarker.bind(store);
    vi.spyOn(store, 'writeTurnMarker').mockImplementation(async (id, text) => {
      await writeTurnMarker(id, text);
      log.push(`marker ${readTurnMarker(text)?.replyId}`);
    });
    const deleteTurnMarker = store.deleteTurnMarker.bind(store);
    vi.spyOn(store, 'deleteTurnMarker').mockImplementation(async id => {
      await deleteTurnMarker(id);
      log.push('marker removed');
    });
    const appendMessage = store.appendMessage.bind(store);
    vi.spyOn(store, 'appendMessage').mockImplementation(async (id, message) => {
      const stored = await appendMessage(id, message);
      log.push(`stored ${message.role === 'user' ? 'prompt' : message.id}`);
      return stored;
    });
    const boundPost = vi
      .fn()
      .mockImplementation(() => Promise.resolve({ data: streamFor(boundPost.mock.calls.length - 1), status: 200 }));
    const apiClient = {
      get: vi.fn().mockResolvedValue({ sseCompletionsUrl: '' }),
      getAxiosInstance: () => ({ post: boundPost }),
    } as unknown as AuthenticatedApiClient;
    service = new ChatService({
      store,
      attachments: new AttachmentStore(await mkdtemp(join(tmpdir(), 'b4m-turn-marker-attachments-')), {
        debug: vi.fn(),
        warn: vi.fn(),
      }),
      access: { list: async () => [] } as unknown as AccessStore,
      logger: { debug: vi.fn(), warn: vi.fn() },
      queue: new MessageQueue(() => undefined),
      getApiClient: () => apiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: event => events.push(event),
    });
    post = boundPost;
  });

  it('marks the turn before it stores anything, and clears the mark only once the reply is stored', async () => {
    const { id } = await service.createSession();
    await service.send(id, 'hello');
    await waitForPost(1);
    const [replyId] = starts();
    expect(log).toEqual(['stored prompt', `marker ${replyId}`]);

    finishReply(0);
    await waitForDone(1);
    await vi.waitUntil(() => log.includes('marker removed'), { timeout: 2000, interval: 5 });

    expect(log).toEqual(['stored prompt', `marker ${replyId}`, `stored ${replyId}`, 'marker removed']);
  });

  it('moves the mark to the new reply before a mid-turn message splits the turn', async () => {
    const { id } = await service.createSession();
    await service.send(id, 'build it');
    await waitForPost(1);
    expect(await service.send(id, 'what are you building?')).toMatchObject({ ok: true, queued: true });
    // An unknown tool settles at once with an error result: no approval, no folders needed.
    streamFor(0).write(frame({ type: 'tool_use', tools: [{ id: 'call_0', name: 'no_such_tool', arguments: '{}' }] }));
    streamFor(0).write(frame('[DONE]'));
    await waitForPost(2);
    finishReply(1, 'docker images');
    await waitForDone(2);
    await vi.waitUntil(() => log.includes('marker removed'), { timeout: 2000, interval: 5 });

    const [first, second] = starts();
    expect(log).toEqual([
      'stored prompt',
      `marker ${first}`,
      // Before the first half is stored: a stop after that leaves a mark naming a reply not yet there.
      `marker ${second}`,
      `stored ${first}`,
      'stored prompt',
      `stored ${second}`,
      'marker removed',
    ]);
  });
});
