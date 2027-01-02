import axios, { AxiosError, AxiosHeaders, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TownLoad, TownManifestRead } from './TownBundleStore';
import {
  TOWN_PORTRAIT_MAX_BYTES,
  TOWN_PORTRAIT_RETRY_MS,
  TOWN_PORTRAIT_TIMEOUT_MS,
  TOWN_PORTRAITS_IN_FLIGHT,
  TOWN_PORTRAITS_KEPT,
  TOWN_PORTRAITS_QUEUED,
} from './TownPortraits';
import { TOWN_MAX_IN_FLIGHT, TOWN_MAX_QUEUED } from './TownRelay';
import { TOWN_BODY_LIMIT, TOWN_SCENE_BODY_LIMIT } from './townRoutes';
import { TownService } from './TownService';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };
const BUNDLE: Extract<TownManifestRead, { status: 'ok' }> = {
  status: 'ok',
  bundle: { id: 'v1', manifest: { contract: 1, version: 'v1', entry: 'index.html', files: [] }, files: new Map() },
};

function answer(config: InternalAxiosRequestConfig, status: number, data: unknown, headers = JSON_HEADERS) {
  const response = { config, status, statusText: '', headers: new AxiosHeaders(headers), data: JSON.stringify(data) };
  if (status < 300) return response;
  throw new AxiosError('refused by https://app.example.test', 'ERR', config, undefined, response);
}

let scope: string | null;
let published: TownManifestRead;
let adapter: ReturnType<typeof vi.fn<AxiosAdapter>>;
let probe: ReturnType<typeof vi.fn<AxiosAdapter>>;
const peek = vi.fn(async () => published);
const load = vi.fn(
  async (_serverUrl: string, _signal?: AbortSignal, _agreedId?: string): Promise<TownLoad> => published
);
const openExternal = vi.fn(async (_url: string) => undefined);
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const picture = (bytes: number[] = PNG) => new Response(new Uint8Array(bytes));
const fetchPicture = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

function service() {
  const client = axios.create({ baseURL: 'https://app.example.test', adapter: config => adapter(config) });
  const probeClient = axios.create({ adapter: config => probe(config) });
  return new TownService({
    scopeKey: () => scope,
    api: () =>
      scope
        ? {
            getAxiosInstance: () => client,
            get: async (url, config) => (await probeClient.get(url, config)).data,
          }
        : null,
    serverUrl: () => 'https://app.example.test',
    store: {
      peek,
      load,
      readFile: async () => ({ status: 'not_found' }),
    },
    openExternal,
    fetch: fetchPicture,
  });
}

beforeEach(() => {
  scope = 'server|a';
  published = BUNDLE;
  adapter = vi.fn<AxiosAdapter>(async config => answer(config, 200, { ok: 1 }));
  probe = vi.fn<AxiosAdapter>(async config => answer(config, 200, []));
  peek.mockClear();
  load.mockReset().mockImplementation(async () => published);
  openExternal.mockClear();
  fetchPicture.mockReset().mockImplementation(async () => picture());
});

async function prepare(town: TownService) {
  const result = await town.prepare();
  if (!result.ok) throw new Error(result.kind);
  return result.page;
}

describe('availability', () => {
  it('needs a session, the server route and a bundle, and is asked once per account', async () => {
    const town = service();
    expect(await Promise.all([town.availability(), town.availability()])).toEqual(['available', 'available']);
    expect(await town.availability()).toBe('available');
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe.mock.calls[0][0].url).toBe('/api/premium-tavern/quests');
    scope = 'server|b';
    town.scopeChanged();
    await town.availability();
    expect(probe).toHaveBeenCalledTimes(2);
    scope = null;
    town.scopeChanged();
    expect(await town.availability()).toBe('signed-out');
  });

  it('is off when the server refuses the route or publishes no bundle', async () => {
    probe.mockImplementation(async config => answer(config, 403, {}));
    expect(await service().availability()).toBe('unavailable');
    expect(peek).not.toHaveBeenCalled();
    probe.mockImplementation(async config => answer(config, 200, []));
    published = { status: 'absent' };
    expect(await service().availability()).toBe('unavailable');
  });

  it('still shows the place for a bundle this app is too old for, and says why on opening it', async () => {
    published = { status: 'needs-update' };
    const town = service();
    expect(await town.availability()).toBe('available');
    expect(await town.prepare()).toMatchObject({ ok: false, kind: 'needs-update' });
    expect(town.activePage()).toBeNull();
  });
});

it('rechecks a temporarily unreachable server and keeps its verified page once it opens', async () => {
  const town = service();
  probe.mockRejectedValueOnce(new AxiosError('Offline'));
  expect(await town.availability()).toBe('unreachable');
  const page = await prepare(town);
  probe.mockRejectedValue(new AxiosError('Offline again'));
  expect(await prepare(town)).toEqual(page);
  expect(probe).toHaveBeenCalledTimes(2);
});

describe('downloading the page', () => {
  const OFFER = { id: 'offered', server: 'app.example.test', bytes: 5 };
  const agreed = () => load.mock.calls.map(([, , agreedId]) => agreedId);

  it('passes on only the id it offered, once the user agrees to it', async () => {
    const town = service();
    load.mockResolvedValueOnce({ status: 'ask', offer: OFFER });
    expect(await town.prepare()).toEqual({ ok: false, kind: 'ask', offer: OFFER });
    expect(town.activePage()).toBeNull();
    expect(await town.download(OFFER.id)).toMatchObject({ ok: false, kind: 'failed' });
    load.mockResolvedValueOnce({ ...BUNDLE, bundle: { ...BUNDLE.bundle, id: OFFER.id } });
    expect(await town.download(OFFER.id)).toMatchObject({ ok: true });
    expect(agreed()).toEqual([undefined, OFFER.id, OFFER.id]);
  });

  it('treats a call with no offer, another id or a spent one as no agreement', async () => {
    const town = service();
    load.mockResolvedValue({ status: 'ask', offer: OFFER });
    expect(await town.download(OFFER.id)).toMatchObject({ ok: false, kind: 'ask' });
    for (const id of [undefined, null, true, '', 'other', { id: OFFER.id }, [OFFER.id]]) await town.download(id);
    load.mockResolvedValueOnce({ ...BUNDLE, bundle: { ...BUNDLE.bundle, id: OFFER.id } });
    await town.download(OFFER.id);
    await town.download(OFFER.id);
    expect(agreed()).toEqual([...Array(8).fill(undefined), OFFER.id, undefined]);
  });

  it('forgets the offer when the account changes', async () => {
    const town = service();
    load.mockResolvedValue({ status: 'ask', offer: OFFER });
    await town.prepare();
    scope = 'server|b';
    town.scopeChanged();
    await town.download(OFFER.id);
    expect(agreed()).toEqual([undefined, undefined]);
  });

  it('opens the page on disk beside the offer, and keeps it when the download fails', async () => {
    const town = service();
    load.mockResolvedValueOnce({ ...BUNDLE, update: OFFER });
    expect(await town.prepare()).toMatchObject({ ok: true, update: OFFER });
    const open = town.activePage();
    expect(await town.download(OFFER.id)).toMatchObject({ ok: false, kind: 'failed' });
    expect(town.activePage()).toBe(open);
    await town.download(OFFER.id);
    expect(agreed()).toEqual([undefined, OFFER.id, OFFER.id]);
  });
});

describe('requests', () => {
  it('sends an allowed one and hands back status and JSON', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    const response = await town.request(viewId, {
      method: 'POST',
      path: '/api/premium-tavern/quests?x=%2F',
      body: { a: 1 },
    });
    expect(response).toEqual({ ok: true, status: 200, data: { ok: 1 } });
    const sent = adapter.mock.calls[0][0];
    expect(sent).toMatchObject({ method: 'post', url: '/api/premium-tavern/quests?x=%2F', maxRedirects: 0 });
    expect(sent.data).toBe('{"a":1}');
  });

  it('refuses everything else before it leaves main', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    expect((await town.request(viewId, { method: 'GET', path: '/api/users/me' })).status).toBe(403);
    expect((await town.request(viewId, { method: 'HEAD', path: '/api/agents' })).status).toBe(400);
    expect((await town.request(viewId, { method: 'GET', path: '/api/agents', headers: {} })).status).toBe(400);
    expect((await town.request(viewId, 'GET /api/agents')).status).toBe(400);
    scope = null;
    town.scopeChanged();
    expect((await town.request(viewId, { method: 'GET', path: '/api/agents' })).status).toBe(401);
    expect(adapter).not.toHaveBeenCalled();
  });

  it('caps the body by route, in bytes', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    // Quotes add two bytes; each of these characters is two.
    const body = (bytes: number) => '\u00e9'.repeat((bytes - 2) / 2);
    const send = async (path: string, bytes: number) =>
      (await town.request(viewId, { method: 'POST', path, body: body(bytes) })).status;
    expect(await send('/api/premium-tavern/quests', TOWN_BODY_LIMIT)).toBe(200);
    expect(await send('/api/premium-tavern/quests', TOWN_BODY_LIMIT + 2)).toBe(413);
    for (const route of ['mention', 'trigger-heartbeat']) {
      expect(await send(`/api/premium-tavern/${route}`, TOWN_SCENE_BODY_LIMIT)).toBe(200);
      expect(await send(`/api/premium-tavern/${route}`, TOWN_SCENE_BODY_LIMIT + 2)).toBe(413);
    }
  });

  it('lets no other setting past, by row or by field, on success or failure', async () => {
    const rows = [
      { settingName: 'EnableDungeonLifecycle', settingValue: true, updatedBy: 'private-person' },
      { settingName: 'EnableFmpFinancialData', settingValue: false },
      { settingName: 'EnableFmpFinancialData', settingValue: 'invalid' },
      { settingName: 'OtherKey', settingValue: 'private-value' },
    ];
    const town = service();
    const { viewId } = await prepare(town);
    const request = { method: 'GET', path: '/api/settings/fetch' };
    adapter.mockImplementation(async config => answer(config, 200, rows));
    expect(await town.request(viewId, request)).toEqual({
      ok: true,
      status: 200,
      data: [
        { settingName: 'EnableDungeonLifecycle', settingValue: true },
        { settingName: 'EnableFmpFinancialData', settingValue: false },
      ],
    });
    adapter.mockImplementation(async config => answer(config, 200, { rows }));
    expect(await town.request(viewId, request)).toEqual({ ok: true, status: 200, data: [] });
    adapter.mockImplementation(async config => answer(config, 500, { error: 'private-error', rows }));
    expect(JSON.stringify(await town.request(viewId, request))).not.toContain('private');
  });

  it('replaces email addresses in what people did, wherever they stand', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    adapter.mockImplementation(async config =>
      answer(config, 200, {
        commits: [{ message: 'Bump pkg@1.2.3\n\nCo-authored-by: Sam <sam@example.com>', at: 5, by: null }],
        byAuthor: { 'kim@mail.example.co': { login: 'kim' }, 'sam@example.com': { login: 'sam' } },
      })
    );
    const activity = await town.request(viewId, {
      method: 'GET',
      path: '/api/premium-pi/developer-activity?login=sam',
    });
    expect(activity.data).toEqual({
      commits: [{ message: 'Bump pkg@1.2.3\n\nCo-authored-by: Sam <[email]>', at: 5, by: null }],
      byAuthor: { '[email]': { login: 'kim' }, '[email] 2': { login: 'sam' } },
    });
    adapter.mockImplementation(async config => answer(config, 403, { error: 'Not for sam@example.com' }));
    expect(await town.request(viewId, { method: 'GET', path: '/api/premium-pi/team-activity' })).toEqual({
      ok: false,
      status: 403,
      error: 'The server answered 403.',
    });
  });

  it('passes a JSON refusal on, and says nothing of a transport error or a page', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    const request = { method: 'GET', path: '/api/agents' };
    adapter.mockImplementation(async config => answer(config, 402, { error: 'No credits', left: 0 }));
    expect(await town.request(viewId, request)).toEqual({
      ok: false,
      status: 402,
      error: 'No credits',
      data: { error: 'No credits', left: 0 },
    });
    adapter.mockRejectedValue(new AxiosError('connect ECONNREFUSED app.example.test'));
    expect(await town.request(viewId, request)).toEqual({
      ok: false,
      status: 0,
      error: 'The server could not be reached.',
    });
    adapter.mockImplementation(async config => answer(config, 200, 'page', { 'content-type': 'text/html' }));
    expect(await town.request(viewId, request)).toMatchObject({ ok: false, status: 502 });
  });

  it('runs twelve at a time, holds the rest in line and refuses past that', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    const release = Promise.withResolvers<void>();
    adapter.mockImplementation(async config => {
      await release.promise;
      return answer(config, 200, {});
    });
    const ask = () => town.request(viewId, { method: 'GET', path: '/api/agents' });
    const held = Array.from({ length: TOWN_MAX_IN_FLIGHT + TOWN_MAX_QUEUED }, ask);
    expect((await ask()).status).toBe(429);
    await vi.waitFor(() => expect(adapter).toHaveBeenCalledTimes(TOWN_MAX_IN_FLIGHT));
    release.resolve();
    expect((await Promise.all(held)).every(response => response.ok)).toBe(true);
  });
});

describe('an account change', () => {
  it('returns nothing for a request or a queued one that started before it', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    const release = Promise.withResolvers<void>();
    // Answers whatever the signal says, as a response already on its way would.
    adapter.mockImplementation(async config => {
      await release.promise;
      return answer(config, 200, { owner: 'account-a' });
    });
    const before = Array.from({ length: TOWN_MAX_IN_FLIGHT + 1 }, () =>
      town.request(viewId, { method: 'GET', path: '/api/agents' })
    );
    await vi.waitFor(() => expect(adapter).toHaveBeenCalledTimes(TOWN_MAX_IN_FLIGHT));
    scope = 'server|b';
    expect(town.scopeChanged()).toBe(true);
    release.resolve();
    for (const response of await Promise.all(before)) {
      expect(response).toMatchObject({ ok: false, status: 401 });
      expect(response.data).toBeUndefined();
    }
    expect(adapter).toHaveBeenCalledTimes(TOWN_MAX_IN_FLIGHT);
    const next = await prepare(town);
    expect((await town.request(next.viewId, { method: 'GET', path: '/api/agents' })).ok).toBe(true);
  });

  it('holds even when the same account signs back in while the server answers', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    const release = Promise.withResolvers<void>();
    adapter.mockImplementation(async config => {
      await release.promise;
      return answer(config, 200, {});
    });
    const before = town.request(viewId, { method: 'GET', path: '/api/agents' });
    await vi.waitFor(() => expect(adapter).toHaveBeenCalled());
    for (const next of [null, 'server|a']) {
      scope = next;
      town.scopeChanged();
    }
    release.resolve();
    expect((await before).ok).toBe(false);
  });

  it('opens separate storage origins and binds each page to its sign-in', async () => {
    const town = service();
    const original = await prepare(town);
    scope = 'server|b';
    expect(town.scopeChanged()).toBe(true);
    expect(town.activePage()).toBeNull();
    const other = await prepare(town);
    expect(other.origin).not.toBe(original.origin);
    expect(town.isCurrentView(original.viewId)).toBe(false);

    scope = 'server|a';
    town.scopeChanged();
    const again = await prepare(town);
    expect(again.origin).toBe(original.origin);
    expect(again.viewId).not.toBe(original.viewId);
    expect(again.origin).toBe((await prepare(service())).origin);
  });

  it('cancels the probe and releases the prepared page when Desktop quits', async () => {
    const town = service();
    await prepare(town);
    town.dispose();
    expect(town.activePage()).toBeNull();
    expect(await town.availability()).toBe('signed-out');

    const opening = service();
    const pending = Promise.withResolvers<void>();
    probe.mockImplementation(async config => {
      await pending.promise;
      return answer(config, 200, []);
    });
    const before = opening.prepare();
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    opening.dispose();
    pending.resolve();
    expect(await before).toMatchObject({ ok: false, kind: 'signed-out' });
    expect(probe.mock.calls.at(-1)?.[0].signal?.aborted).toBe(true);
  });
});

describe('portraits', () => {
  it('asks the avatar host for a login, with no credentials and no redirect, and keeps the answer', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    expect(await town.portrait(viewId, 'Sam-Example')).toBe(
      `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`
    );
    expect(await town.portrait(viewId, 'sam-example')).toMatch(/^data:image\/png/);
    expect(fetchPicture).toHaveBeenCalledTimes(1);
    const [url, init] = fetchPicture.mock.calls[0];
    expect(url).toBe('https://avatars.githubusercontent.com/sam-example?size=96');
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' });
    expect(init.headers).toBeUndefined();
    expect(adapter).not.toHaveBeenCalled();
  });

  it('takes nothing but a login', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    for (const login of [
      '',
      '../u/1',
      'u/1',
      'sam?x=1',
      'sam#x',
      'sam@example.com',
      '.sam',
      'https://example.com/a.png',
      '//example.com',
      'sam\n',
      'sam[bot]',
      'a'.repeat(40),
      { login: 'sam' },
      undefined,
    ]) {
      expect(await town.portrait(viewId, login), String(login)).toBeNull();
    }
    expect(fetchPicture).not.toHaveBeenCalled();
  });

  it('goes by the bytes for the type, and passes on no other kind of file', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    const ascii = (text: string) => [...Buffer.from(text, 'latin1')];
    const files: [string, number[], string | null][] = [
      ['jpeg', [0xff, 0xd8, 0xff, 0xe0], 'data:image/jpeg;'],
      ['webp', ascii('RIFF0000WEBP'), 'data:image/webp;'],
      ['gif', ascii('GIF89a'), null],
      ['svg', ascii('<svg xmlns="http://www.w3.org/2000/svg"/>'), null],
      ['page', ascii('<!doctype html>'), null],
      ['empty', [], null],
    ];
    for (const [login, bytes, start] of files) {
      fetchPicture.mockImplementation(
        async () => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/png' } })
      );
      const answered = await town.portrait(viewId, login);
      if (start) expect(answered?.startsWith(start), login).toBe(true);
      else expect(answered, login).toBeNull();
    }
  });

  it('takes a picture up to the cap and not a byte more', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    const sized = (bytes: number) => [...PNG, ...Array<number>(bytes - PNG.length).fill(0)];
    fetchPicture.mockImplementation(async () => picture(sized(TOWN_PORTRAIT_MAX_BYTES)));
    expect(await town.portrait(viewId, 'fits')).not.toBeNull();
    fetchPicture.mockImplementation(async () => picture(sized(TOWN_PORTRAIT_MAX_BYTES + 1)));
    expect(await town.portrait(viewId, 'over')).toBeNull();
  });

  it('remembers an account with no picture, and asks again a while after a failure', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    const now = vi.spyOn(Date, 'now');
    const asked = async (login: string, reply: () => Promise<Response>) => {
      const counts: number[] = [];
      fetchPicture.mockReset().mockImplementation(reply);
      for (const at of [0, 0, TOWN_PORTRAIT_RETRY_MS - 1, TOWN_PORTRAIT_RETRY_MS]) {
        now.mockReturnValue(at);
        expect(await town.portrait(viewId, login)).toBeNull();
        counts.push(fetchPicture.mock.calls.length);
      }
      return counts;
    };
    try {
      expect(await asked('gone', async () => new Response('', { status: 404 }))).toEqual([1, 1, 1, 1]);
      expect(await asked('busy', async () => new Response('', { status: 503 }))).toEqual([1, 1, 1, 2]);
      expect(await asked('offline', async () => Promise.reject(new TypeError('failed')))).toEqual([1, 1, 1, 2]);
    } finally {
      now.mockRestore();
    }
  });

  it('forgets the one used longest ago past the limit', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    for (let index = 0; index < TOWN_PORTRAITS_KEPT; index += 1) await town.portrait(viewId, `p${index}`);
    await town.portrait(viewId, 'p0');
    await town.portrait(viewId, 'extra');
    fetchPicture.mockClear();
    await town.portrait(viewId, 'p0');
    expect(fetchPicture).not.toHaveBeenCalled();
    await town.portrait(viewId, 'p1');
    expect(fetchPicture).toHaveBeenCalledTimes(1);
  });

  it('runs a few at a time and asks once for the same login', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    const release = Promise.withResolvers<void>();
    fetchPicture.mockImplementation(async () => {
      await release.promise;
      return picture();
    });
    const all = ['a', 'a', 'b', 'c', 'd', 'e', 'f'].map(login => town.portrait(viewId, login));
    await vi.waitFor(() => expect(fetchPicture).toHaveBeenCalledTimes(TOWN_PORTRAITS_IN_FLIGHT));
    release.resolve();
    expect((await Promise.all(all)).every(Boolean)).toBe(true);
    expect(fetchPicture).toHaveBeenCalledTimes(6);
  });

  /** Settles only when the request is given up on. */
  const stalled = (_url: string, { signal }: RequestInit) =>
    new Promise<Response>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));

  it('gives up on a stalled host after a while, and at once when the account changes', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    fetchPicture.mockImplementation(stalled);
    const late = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(late.signal);
    const logins = ['a', 'b', 'c', 'd'];
    const waiting = logins.map(login => town.portrait(viewId, login));
    await vi.waitFor(() => expect(fetchPicture).toHaveBeenCalledTimes(TOWN_PORTRAITS_IN_FLIGHT));
    expect(timeout).toHaveBeenCalledWith(TOWN_PORTRAIT_TIMEOUT_MS);
    late.abort();
    expect(await Promise.all(waiting)).toEqual([null, null, null, null]);
    timeout.mockRestore();

    const before = ['e', 'f', 'g', 'h'].map(login => town.portrait(viewId, login));
    await vi.waitFor(() => expect(fetchPicture).toHaveBeenCalledTimes(2 * TOWN_PORTRAITS_IN_FLIGHT));
    scope = 'server|b';
    town.scopeChanged();
    expect(await Promise.all(before)).toEqual([null, null, null, null]);
    fetchPicture.mockImplementation(async () => picture());
    const next = await prepare(town);
    expect(await town.portrait(next.viewId, 'e')).not.toBeNull();
  });

  it('starts afresh for the next account, whatever the last one still has under way', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    const answers = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
    for (const { promise } of answers) fetchPicture.mockImplementationOnce(() => promise);
    const before = town.portrait(viewId, 'a');
    await vi.waitFor(() => expect(fetchPicture).toHaveBeenCalledTimes(1));
    scope = 'server|b';
    town.scopeChanged();
    const next = await prepare(town);
    const after = town.portrait(next.viewId, 'a');
    await vi.waitFor(() => expect(fetchPicture).toHaveBeenCalledTimes(2));
    answers[0].resolve(picture());
    expect(await before).toBeNull();
    const again = town.portrait(next.viewId, 'a');
    answers[1].resolve(picture());
    expect(await after).not.toBeNull();
    expect(await again).not.toBeNull();
    expect(fetchPicture).toHaveBeenCalledTimes(2);
  });

  it('turns away what a full line cannot hold', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    const release = Promise.withResolvers<void>();
    fetchPicture.mockImplementation(async () => {
      await release.promise;
      return picture();
    });
    const held = TOWN_PORTRAITS_IN_FLIGHT + TOWN_PORTRAITS_QUEUED;
    const all = Array.from({ length: held }, (_, index) => town.portrait(viewId, `p${index}`));
    expect(await town.portrait(viewId, 'extra')).toBeNull();
    release.resolve();
    expect((await Promise.all(all)).every(Boolean)).toBe(true);
    expect(fetchPicture).toHaveBeenCalledTimes(held);
  });

  it('gives nothing when signed out, or to one asked for before the account changed', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    await town.portrait(viewId, 'kept');
    const release = Promise.withResolvers<void>();
    // Answers whatever the signal says, as a response already on its way would.
    fetchPicture.mockImplementation(async () => {
      await release.promise;
      return picture();
    });
    const before = ['a', 'b', 'c', 'd', 'e'].map(login => town.portrait(viewId, login));
    await vi.waitFor(() => expect(fetchPicture).toHaveBeenCalledTimes(1 + TOWN_PORTRAITS_IN_FLIGHT));
    scope = null;
    town.scopeChanged();
    expect(await town.portrait(viewId, 'kept')).toBeNull();
    scope = 'server|b';
    town.scopeChanged();
    release.resolve();
    expect(await Promise.all(before)).toEqual([null, null, null, null, null]);
    expect(fetchPicture).toHaveBeenCalledTimes(1 + TOWN_PORTRAITS_IN_FLIGHT);
    fetchPicture.mockClear();
    const next = await prepare(town);
    expect(await town.portrait(viewId, 'kept')).toBeNull();
    expect(fetchPicture).not.toHaveBeenCalled();
    expect(await town.portrait(next.viewId, 'kept')).not.toBeNull();
    expect(await town.portrait(next.viewId, 'a')).not.toBeNull();
    expect(fetchPicture).toHaveBeenCalledTimes(2);
  });
});

describe('openExternal', () => {
  it('opens https and nothing else', async () => {
    const town = service();
    const { viewId } = await prepare(town);
    for (const url of ['http://example.com', 'file:///etc/hosts', 'javascript:alert(1)', 'mailto:a@b.co', 'x', 4]) {
      await town.openExternal(viewId, url);
    }
    expect(openExternal).not.toHaveBeenCalled();
    await town.openExternal(viewId, 'https://example.com/a');
    expect(openExternal).toHaveBeenCalledWith('https://example.com/a');
  });
});
