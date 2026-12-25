import axios, { AxiosError, AxiosHeaders, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TownManifestRead } from './TownBundleStore';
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
let probe: ReturnType<typeof vi.fn<AxiosAdapter>>;
const peek = vi.fn(async () => published);
const openExternal = vi.fn(async (_url: string) => undefined);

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
      load: async () => published,
      readFile: async () => ({ status: 'not_found' }),
    },
    openExternal,
  });
}

beforeEach(() => {
  scope = 'server|a';
  published = BUNDLE;
  adapter = vi.fn<AxiosAdapter>(async config => answer(config, 200, { ok: 1 }));
  probe = vi.fn<AxiosAdapter>(async config => answer(config, 200, []));
  peek.mockClear();
  openExternal.mockClear();
});

async function prepare(town: TownService) {
  const result = await town.prepare();
  if (!result.ok) throw new Error(result.error);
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
