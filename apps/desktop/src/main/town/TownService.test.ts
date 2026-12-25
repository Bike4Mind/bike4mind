import axios, { AxiosError, AxiosHeaders, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TownManifestRead } from './TownBundleStore';
import { TOWN_PORTRAIT_MAX_BYTES, TOWN_PORTRAITS_IN_FLIGHT, TOWN_PORTRAITS_KEPT } from './TownPortraits';
import { TOWN_MAX_IN_FLIGHT, TOWN_MAX_QUEUED } from './TownRelay';
import { TOWN_BODY_LIMIT, TOWN_SCENE_BODY_LIMIT } from './townRoutes';
import { TownService } from './TownService';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };
const BUNDLE: TownManifestRead = {
  status: 'ok',
  bundle: { manifest: { contract: 1, version: 'v1', entry: 'index.html', files: [] }, files: new Map() },
};

function answer(config: InternalAxiosRequestConfig, status: number, data: unknown, headers = JSON_HEADERS) {
  const response = { config, status, statusText: '', headers: new AxiosHeaders(headers), data: JSON.stringify(data) };
  if (status < 300) return response;
  throw new AxiosError('refused by https://app.example.test', 'ERR', config, undefined, response);
}

let scope: string | null;
let published: TownManifestRead;
let adapter: ReturnType<typeof vi.fn<AxiosAdapter>>;
let storedFor: string | null;
const storageOwner = {
  is: async (key: string) => storedFor === key,
  set: async (key: string) => void (storedFor = key),
};
const openExternal = vi.fn();
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const picture = (bytes: number[] = PNG) => new Response(new Uint8Array(bytes));
const fetchPicture = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

function service() {
  const client = axios.create({ baseURL: 'https://app.example.test', adapter: config => adapter(config) });
  return new TownService({
    scopeKey: () => scope,
    api: () =>
      scope
        ? {
            getAxiosInstance: () => client,
            get: async (url, config) => (await client.get(url, config)).data,
          }
        : null,
    serverUrl: () => 'https://app.example.test',
    store: {
      peek: async () => published,
      load: async () => published,
      readFile: async () => ({ status: 'not_found' }),
    },
    storageOwner,
    openExternal,
    fetch: fetchPicture,
  });
}

beforeEach(() => {
  scope = 'server|a';
  published = BUNDLE;
  adapter = vi.fn<AxiosAdapter>(async config => answer(config, 200, { ok: 1 }));
  storedFor = null;
  openExternal.mockClear();
  fetchPicture.mockReset().mockImplementation(async () => picture());
});

describe('availability', () => {
  it('needs a session, the server route and a bundle, and is asked once per account', async () => {
    const town = service();
    expect(await town.availability()).toBe('available');
    expect(await town.availability()).toBe('available');
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(adapter.mock.calls[0][0].url).toBe('/api/premium-tavern/quests');
    scope = 'server|b';
    town.scopeChanged();
    await town.availability();
    expect(adapter).toHaveBeenCalledTimes(2);
    scope = null;
    town.scopeChanged();
    expect(await town.availability()).toBe('signed-out');
  });

  it('is off when the server refuses the route or publishes no bundle', async () => {
    adapter.mockImplementation(async config => answer(config, 403, {}));
    expect(await service().availability()).toBe('unavailable');
    adapter.mockImplementation(async config => answer(config, 200, []));
    published = { status: 'absent' };
    expect(await service().availability()).toBe('unavailable');
  });

  it('still shows the place for a bundle this app is too old for, and says why on opening it', async () => {
    published = { status: 'needs-update' };
    const town = service();
    expect(await town.availability()).toBe('available');
    expect(await town.prepare()).toMatchObject({ ok: false, kind: 'needs-update' });
    expect(town.activeBundle()).toBeNull();
  });
});

describe('requests', () => {
  it('sends an allowed one and hands back status and JSON', async () => {
    const response = await service().request({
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
    expect((await town.request({ method: 'GET', path: '/api/users/me' })).status).toBe(403);
    expect((await town.request({ method: 'HEAD', path: '/api/agents' })).status).toBe(400);
    expect((await town.request({ method: 'GET', path: '/api/agents', headers: {} })).status).toBe(400);
    expect((await town.request('GET /api/agents')).status).toBe(400);
    scope = null;
    expect((await town.request({ method: 'GET', path: '/api/agents' })).status).toBe(401);
    expect(adapter).not.toHaveBeenCalled();
  });

  it('caps the body by route, in bytes', async () => {
    const town = service();
    // Quotes add two bytes; each of these characters is two.
    const body = (bytes: number) => '\u00e9'.repeat((bytes - 2) / 2);
    const send = async (path: string, bytes: number) =>
      (await town.request({ method: 'POST', path, body: body(bytes) })).status;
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
      { settingName: 'OtherKey', settingValue: 'private-value' },
    ];
    const town = service();
    const request = { method: 'GET', path: '/api/settings/fetch' };
    adapter.mockImplementation(async config => answer(config, 200, rows));
    expect(await town.request(request)).toEqual({
      ok: true,
      status: 200,
      data: [{ settingName: 'EnableDungeonLifecycle', settingValue: true }],
    });
    adapter.mockImplementation(async config => answer(config, 200, { rows }));
    expect(await town.request(request)).toEqual({ ok: true, status: 200, data: [] });
    adapter.mockImplementation(async config => answer(config, 500, { error: 'private-error', rows }));
    expect(JSON.stringify(await town.request(request))).not.toContain('private');
  });

  it('replaces email addresses in what people did, wherever they stand', async () => {
    const town = service();
    adapter.mockImplementation(async config =>
      answer(config, 200, {
        commits: [{ message: 'Bump pkg@1.2.3\n\nCo-authored-by: Sam <sam@example.com>', at: 5, by: null }],
        byAuthor: { 'kim@mail.example.co': { login: 'kim' } },
      })
    );
    const activity = await town.request({ method: 'GET', path: '/api/premium-pi/developer-activity?login=sam' });
    expect(activity.data).toEqual({
      commits: [{ message: 'Bump pkg@1.2.3\n\nCo-authored-by: Sam <[email]>', at: 5, by: null }],
      byAuthor: { '[email]': { login: 'kim' } },
    });
    adapter.mockImplementation(async config => answer(config, 403, { error: 'Not for sam@example.com' }));
    expect(await town.request({ method: 'GET', path: '/api/premium-pi/team-activity' })).toEqual({
      ok: false,
      status: 403,
      error: 'The server answered 403.',
    });
  });

  it('passes a JSON refusal on, and says nothing of a transport error or a page', async () => {
    const town = service();
    const request = { method: 'GET', path: '/api/agents' };
    adapter.mockImplementation(async config => answer(config, 402, { error: 'No credits', left: 0 }));
    expect(await town.request(request)).toEqual({
      ok: false,
      status: 402,
      error: 'No credits',
      data: { error: 'No credits', left: 0 },
    });
    adapter.mockRejectedValue(new AxiosError('connect ECONNREFUSED app.example.test'));
    expect(await town.request(request)).toEqual({ ok: false, status: 0, error: 'The server could not be reached.' });
    adapter.mockImplementation(async config => answer(config, 200, 'page', { 'content-type': 'text/html' }));
    expect(await town.request(request)).toMatchObject({ ok: false, status: 502 });
  });

  it('runs twelve at a time, holds the rest in line and refuses past that', async () => {
    const town = service();
    const release = Promise.withResolvers<void>();
    adapter.mockImplementation(async config => {
      await release.promise;
      return answer(config, 200, {});
    });
    const ask = () => town.request({ method: 'GET', path: '/api/agents' });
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
    const release = Promise.withResolvers<void>();
    // Answers whatever the signal says, as a response already on its way would.
    adapter.mockImplementation(async config => {
      await release.promise;
      return answer(config, 200, { owner: 'account-a' });
    });
    const before = Array.from({ length: TOWN_MAX_IN_FLIGHT + 1 }, () =>
      town.request({ method: 'GET', path: '/api/agents' })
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
    expect((await town.request({ method: 'GET', path: '/api/agents' })).ok).toBe(true);
  });

  it('holds even when the same account signs back in while the server answers', async () => {
    const town = service();
    const release = Promise.withResolvers<void>();
    adapter.mockImplementation(async config => {
      await release.promise;
      return answer(config, 200, {});
    });
    const before = town.request({ method: 'GET', path: '/api/agents' });
    await vi.waitFor(() => expect(adapter).toHaveBeenCalled());
    for (const next of [null, 'server|a']) {
      scope = next;
      town.scopeChanged();
    }
    release.resolve();
    expect((await before).ok).toBe(false);
  });

  it("stops serving the page, and has another account's storage emptied before its own page loads", async () => {
    const town = service();
    expect(await town.prepare()).toEqual({ ok: true });
    await town.storageReset()!();
    expect(town.storageReset()).toBeNull();
    scope = 'server|b';
    town.scopeChanged();
    expect(town.activeBundle()).toBeNull();
    await town.prepare();
    expect(town.storageReset()).not.toBeNull();
    expect(storedFor).toBe('server|a');
    await town.storageReset()!();
    expect(storedFor).toBe('server|b');
  });

  it('keeps the storage for the account it belongs to, over a sign-out and a restart', async () => {
    storedFor = 'server|a';
    const same = service();
    await same.prepare();
    expect(same.storageReset()).toBeNull();
    scope = 'server|b';
    const restarted = service();
    await restarted.prepare();
    expect(restarted.storageReset()).not.toBeNull();
  });
});

describe('portraits', () => {
  it('asks the avatar host for a login, with no credentials and no redirect, and keeps the answer', async () => {
    const town = service();
    expect(await town.portrait('Sam-Example')).toBe(`data:image/png;base64,${Buffer.from(PNG).toString('base64')}`);
    expect(await town.portrait('sam-example')).toMatch(/^data:image\/png/);
    expect(fetchPicture).toHaveBeenCalledTimes(1);
    const [url, init] = fetchPicture.mock.calls[0];
    expect(url).toBe('https://avatars.githubusercontent.com/sam-example?size=96');
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' });
    expect(init.headers).toBeUndefined();
    expect(adapter).not.toHaveBeenCalled();
  });

  it('takes nothing but a login', async () => {
    const town = service();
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
      expect(await town.portrait(login), String(login)).toBeNull();
    }
    expect(fetchPicture).not.toHaveBeenCalled();
  });

  it('goes by the bytes for the type, and passes on no other kind of file', async () => {
    const town = service();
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
      const answered = await town.portrait(login);
      if (start) expect(answered?.startsWith(start), login).toBe(true);
      else expect(answered, login).toBeNull();
    }
  });

  it('takes a picture up to the cap and not a byte more', async () => {
    const town = service();
    const sized = (bytes: number) => [...PNG, ...Array<number>(bytes - PNG.length).fill(0)];
    fetchPicture.mockImplementation(async () => picture(sized(TOWN_PORTRAIT_MAX_BYTES)));
    expect(await town.portrait('fits')).not.toBeNull();
    fetchPicture.mockImplementation(async () => picture(sized(TOWN_PORTRAIT_MAX_BYTES + 1)));
    expect(await town.portrait('over')).toBeNull();
  });

  it('remembers an account with no picture, and asks again after a failure', async () => {
    const town = service();
    const asked = async (login: string, reply: () => Promise<Response>) => {
      fetchPicture.mockReset().mockImplementation(reply);
      expect(await town.portrait(login)).toBeNull();
      expect(await town.portrait(login)).toBeNull();
      return fetchPicture.mock.calls.length;
    };
    expect(await asked('gone', async () => new Response('', { status: 404 }))).toBe(1);
    expect(await asked('busy', async () => new Response('', { status: 503 }))).toBe(2);
    expect(await asked('offline', async () => Promise.reject(new TypeError('failed')))).toBe(2);
  });

  it('forgets the one used longest ago past the limit', async () => {
    const town = service();
    for (let index = 0; index < TOWN_PORTRAITS_KEPT; index += 1) await town.portrait(`p${index}`);
    await town.portrait('p0');
    await town.portrait('extra');
    fetchPicture.mockClear();
    await town.portrait('p0');
    expect(fetchPicture).not.toHaveBeenCalled();
    await town.portrait('p1');
    expect(fetchPicture).toHaveBeenCalledTimes(1);
  });

  it('runs a few at a time and asks once for the same login', async () => {
    const town = service();
    const release = Promise.withResolvers<void>();
    fetchPicture.mockImplementation(async () => {
      await release.promise;
      return picture();
    });
    const all = ['a', 'a', 'b', 'c', 'd', 'e', 'f'].map(login => town.portrait(login));
    await vi.waitFor(() => expect(fetchPicture).toHaveBeenCalledTimes(TOWN_PORTRAITS_IN_FLIGHT));
    release.resolve();
    expect((await Promise.all(all)).every(Boolean)).toBe(true);
    expect(fetchPicture).toHaveBeenCalledTimes(6);
  });

  it('gives nothing when signed out, or to one asked for before the account changed', async () => {
    const town = service();
    await town.portrait('kept');
    const release = Promise.withResolvers<void>();
    // Answers whatever the signal says, as a response already on its way would.
    fetchPicture.mockImplementation(async () => {
      await release.promise;
      return picture();
    });
    const before = ['a', 'b', 'c', 'd', 'e'].map(login => town.portrait(login));
    await vi.waitFor(() => expect(fetchPicture).toHaveBeenCalledTimes(1 + TOWN_PORTRAITS_IN_FLIGHT));
    scope = null;
    town.scopeChanged();
    expect(await town.portrait('kept')).toBeNull();
    scope = 'server|b';
    town.scopeChanged();
    release.resolve();
    expect(await Promise.all(before)).toEqual([null, null, null, null, null]);
    expect(fetchPicture).toHaveBeenCalledTimes(1 + TOWN_PORTRAITS_IN_FLIGHT);
    fetchPicture.mockClear();
    expect(await town.portrait('kept')).not.toBeNull();
    expect(await town.portrait('a')).not.toBeNull();
    expect(fetchPicture).toHaveBeenCalledTimes(2);
  });
});

describe('openExternal', () => {
  it('opens https and nothing else', () => {
    const town = service();
    for (const url of ['http://example.com', 'file:///etc/hosts', 'javascript:alert(1)', 'mailto:a@b.co', 'x', 4]) {
      town.openExternal(url);
    }
    expect(openExternal).not.toHaveBeenCalled();
    town.openExternal('https://example.com/a');
    expect(openExternal).toHaveBeenCalledWith('https://example.com/a');
  });
});
