import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { IPC_CHANNELS } from '@shared/ipc';
import { SessionStore } from '../chat/SessionStore';
import { sessionScopeKey, type SessionScope } from '../chat/sessionScope';
import { importScopeTag } from './ClaudeCodeSync';
import { ClaudeImportService } from './ClaudeImportService';
import type { LiveApi } from './webLiveConnect';
import { backoffDelay, type LiveSocket } from './WebLiveSocket';
import { webSessionId } from './WebSessionSync';

type Quest = {
  id: string;
  prompt: string;
  reply?: string;
  status?: string;
  images?: string[];
  promptMeta?: { functionCalls?: Array<Record<string, unknown>> };
};

const ACCOUNT: SessionScope = { environmentUrl: 'https://web.test', accountId: 'account-a' };
const SESSION_ID = webSessionId('nb1', importScopeTag(sessionScopeKey(ACCOUNT)));

class FakeSocket implements LiveSocket {
  readyState = 0;
  onopen: LiveSocket['onopen'] = null;
  onmessage: LiveSocket['onmessage'] = null;
  onclose: LiveSocket['onclose'] = null;
  onerror: LiveSocket['onerror'] = null;
  constructor(readonly url: string) {}
  send(): void {}
  close(): void {}
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  push(quest: Quest): void {
    this.onmessage?.({
      data: JSON.stringify({ action: 'streamed_chat_completion', quest: { ...quest, sessionId: 'nb1' } }),
    });
  }
}

/** One web notebook, `nb1`, whose quests the test edits as the web would. */
function fakeWeb(quests: Quest[]) {
  let updatedAt = '2026-01-01T00:00:00.000Z';
  const touch = () => {
    updatedAt = new Date(Date.parse(updatedAt) + 1000).toISOString();
  };
  let hold: Promise<void> | null = null;
  const holdNextChat = () => {
    let release = () => {};
    hold = new Promise<void>(resolve => {
      release = resolve;
    });
    return release;
  };
  const notebook = () => ({ id: 'nb1', name: 'Trip plan', lastUpdated: updatedAt });
  const get = vi.fn(async (url: string): Promise<unknown> => {
    const parsed = new URL(url, 'https://web.test');
    if (parsed.pathname === '/api/settings/serverConfig') return { websocketUrl: 'wss://live.test/ws' };
    if (parsed.pathname === '/api/v1/sessions') return { data: [notebook()], next_cursor: null };
    if (parsed.pathname === '/api/sessions/nb1') return notebook();
    if (parsed.pathname === '/api/sessions/nb1/chat') {
      const data = quests.map(quest => ({ type: 'message', timestamp: updatedAt, ...quest }));
      const gate = hold;
      hold = null;
      if (gate) await gate;
      return { data, hasMore: false };
    }
    throw new Error(`unexpected ${url}`);
  });
  const post = vi.fn(async (url: string): Promise<unknown> => {
    if (url === '/api/websocket/ticket') return { ticket: `t${post.mock.calls.length}` };
    throw new Error(`unexpected ${url}`);
  });
  return { quests, get, post, touch, holdNextChat, api: { get, post } as unknown as LiveApi };
}

describe('ClaudeImportService live updates', () => {
  const services: ClaudeImportService[] = [];
  afterEach(() => {
    for (const service of services.splice(0)) service.dispose();
  });

  async function setup(web: ReturnType<typeof fakeWeb>, replying: Set<string> = new Set()) {
    const root = await mkdtemp(join(tmpdir(), 'web-live-'));
    const store = new SessionStore(join(root, 'sessions'), 'default-model', undefined, () => ACCOUNT);
    const sockets: FakeSocket[] = [];
    const send = vi.fn();
    const service = new ClaudeImportService({
      home: join(root, 'home'),
      userData: join(root, 'userData'),
      store,
      scopeKey: () => sessionScopeKey(ACCOUNT),
      pickModel: async () => 'picked-model',
      listSessions: () => store.list(),
      deleteImported: (id, scopeKey) => store.deleteImported(id, scopeKey),
      pickPath: async () => null,
      send,
      logger: { warn: () => {} },
      webApi: () => web.api,
      isReplying: sessionId => replying.has(sessionId),
      live: {
        api: () => web.api,
        createSocket: url => {
          const socket = new FakeSocket(url);
          sockets.push(socket);
          return socket;
        },
        authExpiresAt: async () => null,
      },
    });
    services.push(service);
    await service.setWebSettings({ enabled: true });
    await service.syncWeb();
    return { store, service, sockets, send };
  }

  const contents = async (store: SessionStore) =>
    (await store.get(SESSION_ID))?.messages.map(message => `${message.id.split('-').at(-1)}:${message.content}`);

  it('follows a turn sent from the web into the open chat, with no duplicate messages', async () => {
    const web = fakeWeb([{ id: 'q1', prompt: 'Where to?', reply: 'Lisbon', status: 'done' }]);
    const { store, service, sockets, send } = await setup(web);

    await service.watchWebChat(SESSION_ID);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    expect(sockets[0].url).toBe('wss://live.test/ws?ticket=t1');
    sockets[0].open();

    // The web sends a turn: the first frame brings its prompt in, the next ones the reply so far.
    web.quests.push({ id: 'q2', prompt: 'And food?', status: 'running' });
    web.touch();
    sockets[0].push({ id: 'q2', prompt: 'And food?', status: 'running' });
    await vi.waitFor(async () => expect(await contents(store)).toEqual(['p:Where to?', 'r:Lisbon', 'p:And food?']));
    expect((await store.get(SESSION_ID))?.importOrigin?.runningSince).toBeDefined();

    sockets[0].push({ id: 'q2', prompt: 'And food?', status: 'running', reply: 'Pastel' });
    await vi.waitFor(async () =>
      expect(await contents(store)).toEqual(['p:Where to?', 'r:Lisbon', 'p:And food?', 'r:Pastel'])
    );
    // The window is told just after the reply is saved, so seeing the saved reply is not enough.
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(IPC_CHANNELS.claudeImportedSessionUpdated, SESSION_ID));

    Object.assign(web.quests[1], { reply: 'Pastel de nata', status: 'done' });
    web.touch();
    sockets[0].push({ id: 'q2', prompt: 'And food?', status: 'done', reply: 'Pastel de nata' });
    await vi.waitFor(async () =>
      expect(await contents(store)).toEqual(['p:Where to?', 'r:Lisbon', 'p:And food?', 'r:Pastel de nata'])
    );
    await vi.waitFor(async () => expect((await store.get(SESSION_ID))?.importOrigin?.runningSince).toBeUndefined());
  });

  /** Opens nb1 with a turn `q2` running on the web, whose frames the test then pushes. */
  async function openRunningTurn() {
    const web = fakeWeb([{ id: 'q1', prompt: 'Where to?', reply: 'Lisbon', status: 'done' }]);
    const { store, service, sockets } = await setup(web);
    await service.watchWebChat(SESSION_ID);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0].open();
    const turn: Quest = { id: 'q2', prompt: 'Draw it', status: 'running' };
    web.quests.push(turn);
    web.touch();
    const push = (parts: Partial<Quest>) => sockets[0].push({ ...turn, status: 'running', ...parts });
    push({});
    const reply = async () => (await store.get(SESSION_ID))?.messages.find(message => message.id.endsWith('q2-r'));
    const settle = async (parts: Partial<Quest>) => {
      Object.assign(turn, parts, { status: 'done' });
      web.touch();
      sockets[0].push(turn);
      await vi.waitFor(async () => expect((await store.get(SESSION_ID))?.importOrigin?.runningSince).toBeUndefined());
      return (await reply())!;
    };
    await vi.waitFor(async () => expect(await contents(store)).toContain('p:Draw it'));
    return { push, reply, settle };
  }

  const FUNCTION_CALLS = [{ name: 'image_generation', parameters: { prompt: 'a tram' }, returnValue: 'done' }];

  it('shows generated media and artifacts while a reply streams, the same as once it settles', async () => {
    const { push, reply, settle } = await openRunningTurn();
    // The server lists generated images, audio and spreadsheets alike under `images`.
    const parts = {
      images: ['tram.png', 'bell.mp3', 'fares.xlsx'],
      reply: 'Here is <artifact identifier="map" type="text/html" title="Map"><p>map</p></artifact>',
    };
    push(parts);
    await vi.waitFor(async () => expect((await reply())?.content).toBe('Here is'));
    const live = (await reply())!;
    expect(live.web?.media?.map(entry => entry.kind)).toEqual(['image', 'audio', 'file']);
    expect(live.artifacts).toHaveLength(1);

    // Today's streaming frames leave the tool steps out, so their rows join when the turn settles.
    expect(live.toolCalls).toBeUndefined();
    const settled = await settle({ ...parts, promptMeta: { functionCalls: FUNCTION_CALLS } });
    expect(settled.toolCalls?.map(call => call.name)).toEqual(['image_generation']);
    expect(settled.web).toEqual(live.web);
    expect(settled.artifacts).toEqual(live.artifacts);
    expect(settled.content).toBe(live.content);
  });

  it('shows tool rows live when a frame carries its tool steps, the same as once it settles', async () => {
    const { push, reply, settle } = await openRunningTurn();
    const parts = { reply: 'Here is', promptMeta: { functionCalls: FUNCTION_CALLS } };
    push(parts);
    await vi.waitFor(async () => expect((await reply())?.toolCalls).toHaveLength(1));
    const live = (await reply())!;
    const settled = await settle(parts);
    expect(settled.toolCalls).toEqual(live.toolCalls);
    expect(settled.rounds).toEqual(live.rounds);
  });

  it('catches up once when the socket reopens', async () => {
    const web = fakeWeb([{ id: 'q1', prompt: 'Where to?', reply: 'Lisbon', status: 'done' }]);
    const { store, service, sockets } = await setup(web);
    await service.watchWebChat(SESSION_ID);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0].open();
    await vi.waitFor(() => expect(web.get).toHaveBeenCalledWith('/api/sessions/nb1'));

    // Sent while the socket was down: no frame will ever announce it.
    web.quests.push({ id: 'q2', prompt: 'Missed?', reply: 'Caught up', status: 'done' });
    web.touch();
    const reads = web.get.mock.calls.filter(([url]) => url === '/api/sessions/nb1').length;
    // Only the retry timer is faked, so the reconnect skips its real backoff.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    sockets[0].onclose?.({});
    await vi.advanceTimersByTimeAsync(backoffDelay(1, () => 1));
    vi.useRealTimers();
    await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 3000 });
    sockets[1].open();
    await vi.waitFor(async () =>
      expect(await contents(store)).toEqual(['p:Where to?', 'r:Lisbon', 'p:Missed?', 'r:Caught up'])
    );
    expect(web.get.mock.calls.filter(([url]) => url === '/api/sessions/nb1')).toHaveLength(reads + 1);
  });

  it('does not open a socket for a chat that is not a synced web chat', async () => {
    const web = fakeWeb([{ id: 'q1', prompt: 'Where to?', reply: 'Lisbon', status: 'done' }]);
    const { service, sockets } = await setup(web);
    await service.watchWebChat('some-local-chat');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(sockets).toHaveLength(0);
    expect(web.post).not.toHaveBeenCalled();
  });

  it('leaves a chat alone while Desktop runs a turn in it, and reads it after', async () => {
    const replying = new Set<string>();
    const web = fakeWeb([{ id: 'q1', prompt: 'Where to?', reply: 'Lisbon', status: 'done' }]);
    const { store, service } = await setup(web, replying);

    replying.add(SESSION_ID);
    web.quests.push({ id: 'q2', prompt: 'And food?', reply: 'Half a rep', status: 'running' });
    web.touch();
    await service.syncWeb();
    expect(await contents(store)).toEqual(['p:Where to?', 'r:Lisbon']);

    replying.delete(SESSION_ID);
    await service.syncWeb();
    expect(await contents(store)).toEqual(['p:Where to?', 'r:Lisbon', 'p:And food?', 'r:Half a rep']);
  });

  it('applies a sync import and a live refresh of one notebook in order, so a stale read never lands last', async () => {
    // Await the live refreshes themselves, not a fixed delay: the catch-up refresh that opening the
    // socket starts must be over before the frame below, or WebLiveUpdates folds the frame into it.
    const refreshes = vi.spyOn(
      ClaudeImportService.prototype as unknown as {
        refreshWebNotebook: (notebookId: string, sessionId: string) => Promise<void>;
      },
      'refreshWebNotebook'
    );
    onTestFinished(() => refreshes.mockRestore());
    const refreshesSettled = () => Promise.allSettled(refreshes.mock.results.map(result => result.value));
    const web = fakeWeb([{ id: 'q1', prompt: 'Where to?', reply: 'Lisbon', status: 'done' }]);
    const { store, service, sockets } = await setup(web);
    await service.watchWebChat(SESSION_ID);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0].open();
    await vi.waitFor(() => expect(refreshes).toHaveBeenCalledTimes(1));
    await refreshesSettled();

    web.quests.push({ id: 'q2', prompt: 'And food?', reply: 'old', status: 'done' });
    web.touch();
    const chatReads = () => web.get.mock.calls.filter(([url]) => String(url).includes('/chat')).length;
    const chatReadsBefore = chatReads();
    const release = web.holdNextChat();
    const sync = service.syncWeb();
    await vi.waitFor(() => expect(chatReads()).toBeGreaterThan(chatReadsBefore));

    Object.assign(web.quests[1], { reply: 'new' });
    web.touch();
    const notebookReads = () =>
      web.get.mock.calls.filter(([url]) => /\/api\/sessions\/nb1(\?|$)/.test(String(url))).length;
    const before = notebookReads();
    sockets[0].push({ id: 'q2', prompt: 'And food?', status: 'running' });
    await vi.waitFor(() => expect(notebookReads()).toBeGreaterThan(before));
    await new Promise(resolve => setTimeout(resolve, 100));
    release();
    await sync;
    await refreshesSettled();
    expect(refreshes).toHaveBeenCalledTimes(2);

    expect(await contents(store)).toEqual(['p:Where to?', 'r:Lisbon', 'p:And food?', 'r:new']);
  });
});
