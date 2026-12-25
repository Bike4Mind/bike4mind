import { createHash } from 'node:crypto';
import { get } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlackConnectorState } from '@shared/connectors';
import { SLACK_ATTEMPT_LIFE_MS, SLACK_WAIT_MS, SlackConnectorService } from './SlackConnectorService';

const NOT_LINKED = { status: 'not_connected', workspaceName: null, toolCount: 0 };
const LINKED = {
  status: 'connected',
  workspaceName: 'Acme',
  workspaceDomain: 'acme',
  displayName: 'Alex Kim',
  connectedAt: '2026-12-22T10:00:00.000Z',
  toolCount: 2,
  tools: ['search_messages', 'read_thread'],
};
const refusal = (error: string) => Object.assign(new Error('refused code-1'), { response: { data: { error } } });

/** Stands in for the Bike4Mind server; a test changes what it answers. */
let server: {
  link: object | Error;
  start: object | Error;
  complete(): Promise<object>;
  disconnect(): Promise<object>;
};
let posts: { path: string; body: Record<string, string | number> }[];
let scope: string | null;
let states: SlackConnectorState[];
let service: SlackConnectorService;
const openExternal = vi.fn(async (_url: string) => undefined);
const warn = vi.fn();

const slackUrl = 'https://slack.com/oauth/v2/authorize?client_id=c&state=state-1';
const answer = async (value: object | Error) => {
  if (value instanceof Error) throw value;
  return value;
};
const api = {
  get: vi.fn(async () => answer(server.link)),
  post: vi.fn(async (path: string, body: Record<string, string | number>) => {
    posts.push({ path: path.split('/').pop()!, body });
    if (path.endsWith('/start')) return answer(server.start);
    if (path.endsWith('/complete')) return server.complete();
    return server.disconnect();
  }),
};
const sent = (path: string) => posts.filter(post => post.path === path);
const state = () => service.getState();
const port = () => sent('start').at(-1)!.body.port as number;

/** The browser following the server's redirect to this computer. */
const visit = (query: Record<string, string>, { path = '/slack/callback', host = '', on = port() } = {}) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    get(
      {
        host: '127.0.0.1',
        port: on,
        path: `${path}?${new URLSearchParams(query)}`,
        ...(host ? { headers: { host } } : {}),
        agent: false,
      },
      res => {
        let body = '';
        res.on('data', chunk => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode!, body }));
      }
    ).on('error', reject);
  });
const approve = () => visit({ code: 'code-1', state: 'state-1' });

/** Long enough for this computer's own sockets to do whatever they were going to. */
const settle = async () => {
  for (let turn = 0; turn < 50; turn += 1) await new Promise(resolve => setImmediate(resolve));
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.clearAllMocks();
  posts = [];
  states = [];
  scope = 'https://app.example.test|u1';
  server = {
    link: NOT_LINKED,
    start: { redirectUrl: slackUrl },
    complete: async () => {
      server.link = LINKED;
      return { linked: true };
    },
    disconnect: async () => {
      server.link = NOT_LINKED;
      return { disconnected: true };
    },
  };
  service = new SlackConnectorService({
    scopeKey: () => scope,
    api: () => (scope ? (api as never) : null),
    openExternal,
    onChanged: next => states.push(next),
    logger: { warn },
  });
  await service.refresh();
});
afterEach(() => {
  service.dispose();
  vi.useRealTimers();
});

describe('reading the status', () => {
  it('is checking until the server answers', async () => {
    const fresh = new SlackConnectorService({
      scopeKey: () => scope,
      api: () => api as never,
      openExternal,
      onChanged: () => undefined,
      logger: { warn },
    });
    expect(fresh.getState().status).toBe('checking');
    await fresh.refresh();
    expect(fresh.getState()).toMatchObject({ status: 'not-connected', error: null });
  });

  it.each([
    [{ ...LINKED, status: 'needs_reconnect' }, 'needs-reconnect'],
    [{ ...NOT_LINKED, status: 'workspace_not_installed' }, 'workspace-not-installed'],
    [{ ...NOT_LINKED, connectable: false }, 'not-set-up'],
    [LINKED, 'connected'],
  ])('maps %o', async (link, status) => {
    server.link = link;
    await service.refresh();
    expect(state().status).toBe(status);
  });

  it('keeps what it knows when a later read fails, and says so only when it knows nothing', async () => {
    server.link = LINKED;
    await service.refresh();
    server.link = new Error('offline');
    await service.refresh();
    expect(state()).toMatchObject({ status: 'connected', error: null });
    scope = 'https://app.example.test|u2';
    service.scopeChanged();
    await service.refresh();
    expect(state()).toMatchObject({ status: 'not-connected', error: 'check-failed' });
    server.link = NOT_LINKED;
    await service.refresh();
    expect(state()).toMatchObject({ status: 'not-connected', error: null });
  });
});

describe('connecting', () => {
  it('waits at once, opens Slack, and is connected as soon as the browser comes back', async () => {
    const connecting = service.connect();
    expect(state().status).toBe('waiting');
    await connecting;
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(slackUrl);
    const page = await approve();
    expect(page).toMatchObject({ status: 200, body: expect.stringContaining('Slack is connected') });
    expect(page.body).not.toContain('code-1');
    expect(state()).toEqual({
      status: 'connected',
      error: null,
      workspaceName: 'Acme',
      workspaceDomain: 'acme',
      displayName: 'Alex Kim',
      connectedAt: '2026-12-22T10:00:00.000Z',
      tools: ['search_messages', 'read_thread'],
    });
  });

  it('proves to the server that this app began it, and shows the challenge only', async () => {
    await service.connect();
    const { codeChallenge } = sent('start')[0].body;
    await approve();
    const { code, state: returned, codeVerifier } = sent('complete')[0].body;
    expect([code, returned]).toEqual(['code-1', 'state-1']);
    expect(createHash('sha256').update(String(codeVerifier)).digest('base64url')).toBe(codeChallenge);
    expect(JSON.stringify(sent('start'))).not.toContain(String(codeVerifier));
    expect(JSON.stringify(states)).not.toMatch(/code-1|state-1|slack\.com\/oauth/);
  });

  it.each([
    ['another state', { code: 'evil', state: 'state-2' }, {}],
    ['no state', { code: 'evil' }, {}],
    ['another path', { code: 'evil', state: 'state-1' }, { path: '/' }],
    ['another host name', { code: 'evil', state: 'state-1' }, { host: 'rebound.example.test' }],
  ])('ignores a request with %s and goes on waiting', async (_what, query, to) => {
    await service.connect();
    expect((await visit(query as Record<string, string>, to)).status).toBe(404);
    expect(sent('complete')).toEqual([]);
    expect(state().status).toBe('waiting');
    await approve();
    expect(state().status).toBe('connected');
  });

  it('uses the code once, however often the page loads', async () => {
    await service.connect();
    const { complete } = server;
    let finish!: () => void;
    server.complete = () => new Promise(resolve => (finish = () => resolve(complete())));
    const loading = Promise.all([approve(), approve()]);
    await settle();
    finish();
    const pages = await loading;
    expect(pages.map(page => page.status)).toEqual([200, 200]);
    expect(sent('complete')).toHaveLength(1);
  });

  it.each([
    'https://slack.com.example.test/oauth?state=s',
    'http://slack.com/oauth?state=s',
    'https://user@slack.com/oauth?state=s',
    'file:///etc/passwd?state=s',
    'https://slack.com/oauth',
  ])('does not open %s', async redirectUrl => {
    server.start = { redirectUrl };
    await service.connect();
    expect(openExternal).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ status: 'not-connected', error: 'failed' });
  });

  it('opens the same page again without starting over', async () => {
    await service.connect();
    await service.connect();
    await service.reopen();
    expect(sent('start')).toHaveLength(1);
    expect(openExternal.mock.calls).toEqual([[slackUrl], [slackUrl]]);
  });

  it('goes back after Cancel, and a page still open can no longer connect', async () => {
    await service.connect();
    service.cancel();
    expect(state()).toMatchObject({ status: 'not-connected', error: null });
    expect((await approve()).body).toContain('no longer waiting');
    expect(sent('complete')).toEqual([]);
    expect(state().status).toBe('not-connected');
  });

  it('does not open the browser for a connect cancelled while the server was answering', async () => {
    let finish!: (value: object) => void;
    api.post.mockImplementationOnce(() => new Promise(resolve => (finish = resolve)));
    const connecting = service.connect();
    await vi.waitFor(() => expect(api.post).toHaveBeenCalled());
    service.cancel();
    finish({ redirectUrl: slackUrl });
    await connecting;
    expect(openExternal).not.toHaveBeenCalled();
    expect(state().status).toBe('not-connected');
  });

  it('gives up after two minutes, and still takes a late answer', async () => {
    await service.connect();
    await vi.advanceTimersByTimeAsync(SLACK_WAIT_MS - 1);
    expect(state().status).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(state()).toMatchObject({ status: 'not-connected', error: 'timed-out' });
    await approve();
    expect(state()).toMatchObject({ status: 'connected', error: null });
  });

  it('stops listening once the page can no longer be used', async () => {
    await service.connect();
    await vi.advanceTimersByTimeAsync(SLACK_ATTEMPT_LIFE_MS);
    await expect(approve()).rejects.toThrow();
  });

  it('says when the user cancelled in Slack, and clears that on the next Connect', async () => {
    await service.connect();
    expect((await visit({ error: 'access_denied', state: 'state-1' })).body).toContain('You cancelled in Slack');
    expect(state()).toMatchObject({ status: 'not-connected', error: 'cancelled' });
    await service.connect();
    expect(state()).toMatchObject({ status: 'waiting', error: null });
  });

  it.each([
    ['already_linked', 'not-connected', 'already-linked'],
    ['workspace_not_connected', 'workspace-not-installed', 'workspace-not-installed'],
    ['invalid_state', 'not-connected', 'failed'],
  ])('shows why the server refused: %s', async (code, status, error) => {
    server.complete = async () => Promise.reject(refusal(code));
    await service.connect();
    expect((await approve()).body).toContain('Slack was not connected');
    expect(state()).toMatchObject({ status, error });
  });

  it('is not set up when the server has no Slack app to start with', async () => {
    server.start = refusal('no_oauth_configured');
    await service.connect();
    expect(state().status).toBe('not-set-up');
  });

  it('logs no code, state or address when something fails', async () => {
    server.complete = async () => Promise.reject(refusal('server_error'));
    await service.connect();
    await approve();
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/code-1|state-1|slack\.com/);
  });

  it('is connected when the link was made but the answer to it was lost', async () => {
    server.complete = async () => {
      server.link = LINKED;
      throw new Error('socket hang up');
    };
    await service.connect();
    await approve();
    await service.refresh();
    expect(state()).toMatchObject({ status: 'connected', error: null });
  });

  it('is connected when Slack was linked on the web meanwhile', async () => {
    await service.connect();
    server.link = LINKED;
    await service.refresh();
    expect(state().status).toBe('connected');
  });
});

describe('reconnecting', () => {
  beforeEach(async () => {
    server.link = LINKED;
    await service.refresh();
  });

  it('waits for the new answer although the old link still reads as connected', async () => {
    await service.connect();
    await service.refresh();
    expect(state().status).toBe('waiting');
    server.complete = async () => {
      server.link = { ...LINKED, workspaceName: 'Birch' };
      return { linked: true };
    };
    await approve();
    expect(state()).toMatchObject({ status: 'connected', workspaceName: 'Birch' });
  });

  it('stays connected after a cancel', async () => {
    await service.connect();
    await visit({ error: 'access_denied', state: 'state-1' });
    expect(state()).toMatchObject({ status: 'connected', error: 'cancelled' });
  });
});

describe('disconnecting', () => {
  beforeEach(async () => {
    server.link = LINKED;
    await service.refresh();
  });

  it('shows it at once and confirms once the server did it', async () => {
    const gone = service.disconnect();
    expect(state()).toMatchObject({ status: 'not-connected', workspaceName: null, tools: [] });
    expect(await gone).toBe(true);
    expect(state().status).toBe('not-connected');
  });

  it('puts the link back when Slack could not be told', async () => {
    server.disconnect = async () => Promise.reject(refusal('slack_unavailable'));
    expect(await service.disconnect()).toBe(false);
    expect(state()).toMatchObject({ status: 'connected', error: 'disconnect-failed', workspaceName: 'Acme' });
  });

  it('is not undone by a status read that began before it', async () => {
    let answerOld!: (link: object) => void;
    api.get.mockImplementationOnce(() => new Promise(resolve => (answerOld = resolve)));
    const reading = service.refresh();
    await service.disconnect();
    await settle();
    answerOld(LINKED);
    await reading;
    expect(state().status).toBe('not-connected');
  });

  it('is finished before a connect that follows it begins', async () => {
    let finish!: () => void;
    server.disconnect = () =>
      new Promise(resolve => {
        finish = () => {
          server.link = NOT_LINKED;
          resolve({});
        };
      });
    const gone = service.disconnect();
    const connecting = service.connect();
    await settle();
    expect(sent('start')).toEqual([]);
    finish();
    await gone;
    await connecting;
    await approve();
    expect(posts.map(post => post.path)).toEqual(['disconnect', 'start', 'complete']);
    expect(state().status).toBe('connected');
  });
});

describe('another account', () => {
  it('drops the connect in progress, and its page can no longer finish', async () => {
    await service.connect();
    scope = 'https://app.example.test|u2';
    service.scopeChanged();
    expect(state()).toMatchObject({ status: 'checking', workspaceName: null });
    expect((await approve()).body).toContain('no longer waiting');
    expect(sent('complete')).toEqual([]);
    await service.refresh();
    expect(state().status).toBe('not-connected');
  });

  it('is not shown a link completed for the one before', async () => {
    let finish!: (value: object) => void;
    server.complete = () => new Promise(resolve => (finish = resolve));
    await service.connect();
    const page = approve();
    await vi.waitFor(() => expect(sent('complete')).toHaveLength(1));
    scope = null;
    service.scopeChanged();
    server.link = LINKED;
    finish({ linked: true });
    expect((await page).body).toContain('no longer waiting');
    expect(state()).toMatchObject({ status: 'signed-out', workspaceName: null });
  });

  it('does nothing while signed out', async () => {
    scope = null;
    service.scopeChanged();
    await service.connect();
    await service.refresh();
    expect(await service.disconnect()).toBe(false);
    expect(posts).toEqual([]);
    expect(state().status).toBe('signed-out');
  });
});
