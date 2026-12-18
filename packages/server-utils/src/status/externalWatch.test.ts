import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mergeStatusSources, PublicExternalSchema } from '@bike4mind/common/status';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createS3ExternalStore,
  EXTERNAL_KEY,
  externalWatchTarget,
  runExternalWatch,
  type ExternalWatchStore,
} from './externalWatch';
import { readExternalReachability } from './probes/externalInput';

let server: Server;
let base: string;
const replies: number[] = [];
const paths: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    paths.push(req.url ?? '');
    const status = replies.shift() ?? 200;
    if (status === 0) return; // hang until the client gives up
    res.writeHead(status, status >= 300 && status < 400 ? { Location: '/elsewhere' } : {}).end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

function memoryStore(initial: string | null = null): ExternalWatchStore & { body: string | null; writes: number } {
  const store = {
    body: initial,
    writes: 0,
    read: async () => store.body,
    write: async (body: string) => {
      store.body = body;
      store.writes += 1;
    },
  };
  return store;
}

const T0 = new Date('2026-03-01T12:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

async function check(store: ExternalWatchStore, statuses: number[], now: Date) {
  replies.splice(0, replies.length, ...statuses);
  return runExternalWatch({ appUrl: `${base}/`, store, now: () => now, timeoutMs: 200, retryDelayMs: 0 });
}

describe('runExternalWatch', () => {
  it('GETs the public health route and writes up on a 2xx', async () => {
    paths.length = 0;
    const store = memoryStore();
    const file = await check(store, [200], T0);
    expect(paths).toEqual(['/api/health']);
    expect(file).toEqual({
      schemaVersion: 1,
      seq: 1,
      state: 'up',
      since: T0.toISOString(),
      checkedAt: T0.toISOString(),
    });
    expect(JSON.parse(store.body!)).toEqual(file);
  });

  it('retries once, so one failed attempt followed by a 2xx is up', async () => {
    paths.length = 0;
    const file = await check(memoryStore(), [503, 200], T0);
    expect(paths).toHaveLength(2);
    expect(file.state).toBe('up');
  });

  it.each([
    ['a 503 twice', [503, 503]],
    ['a hang past the timeout twice', [0, 0]],
  ])('writes down on %s', async (_name, statuses) => {
    const file = await check(memoryStore(), statuses, T0);
    expect(file.state).toBe('down');
  });

  it('does not follow a redirect, so a 3xx reads as down even when its target answers 2xx', async () => {
    paths.length = 0;
    const file = await check(memoryStore(), [302, 302, 200, 200], T0);
    expect(paths).toEqual(['/api/health', '/api/health']);
    expect(file.state).toBe('down');
  });

  it('writes down when the host does not answer at all', async () => {
    const store = memoryStore();
    const file = await runExternalWatch({
      appUrl: 'http://127.0.0.1:1',
      store,
      now: () => T0,
      timeoutMs: 200,
      retryDelayMs: 0,
    });
    expect(file.state).toBe('down');
    expect(store.writes).toBe(1);
  });

  it('increments seq every run, keeps since while the state holds and resets it on a flip', async () => {
    const store = memoryStore();
    await check(store, [200], at(0));
    const same = await check(store, [200], at(1));
    expect(same).toMatchObject({ seq: 2, state: 'up', since: at(0).toISOString(), checkedAt: at(1).toISOString() });
    const flipped = await check(store, [503, 503], at(2));
    expect(flipped).toMatchObject({ seq: 3, state: 'down', since: at(2).toISOString() });
    const back = await check(store, [200], at(3));
    expect(back).toMatchObject({ seq: 4, state: 'up', since: at(3).toISOString() });
  });

  it.each([
    ['unparseable', 'not json'],
    ['a negative seq', JSON.stringify({ seq: -1, state: 'up', since: T0.toISOString() })],
    ['a bad since', JSON.stringify({ seq: 9, state: 'up', since: 'never' })],
  ])('starts over at seq 1 when the previous file is %s', async (_name, previous) => {
    const file = await check(memoryStore(previous), [200], at(5));
    expect(file).toMatchObject({ seq: 1, since: at(5).toISOString() });
  });

  it('stays monotonic past a previous seq far ahead', async () => {
    const previous = JSON.stringify({ seq: 10_000, state: 'up', since: T0.toISOString() });
    expect((await check(memoryStore(previous), [200], at(1))).seq).toBe(10_001);
  });

  it('throws when the write fails, so the run lands in the DLQ', async () => {
    const store = { read: async () => null, write: async () => Promise.reject(new Error('put refused')) };
    await expect(check(store, [200], T0)).rejects.toThrow('put refused');
  });

  it('refuses a relative APP_URL', () => {
    expect(() => externalWatchTarget('app.example.com')).toThrow();
  });

  it('writes a file both readers accept', async () => {
    const store = memoryStore();
    await check(store, [200], T0);
    const written = PublicExternalSchema.parse(JSON.parse(store.body!));
    const now = at(1).getTime();
    expect(readExternalReachability(written, now)).toBe('up');
    expect(mergeStatusSources(null, null, written, now).external).toEqual({
      state: 'up',
      checkedAt: T0.toISOString(),
      since: T0.toISOString(),
    });
  });
});

describe('createS3ExternalStore', () => {
  it('reads and writes only the external key, with a short public cache', async () => {
    const sent: { constructor: { name: string }; input: Record<string, unknown> }[] = [];
    const client = {
      send: async (command: unknown) => {
        sent.push(command as (typeof sent)[number]);
        if (sent.length === 1) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
        return {};
      },
    };
    const store = createS3ExternalStore({ bucket: 'status-bucket', region: 'us-west-2' }, client);
    expect(await store.read()).toBeNull();
    await store.write('{}');
    expect(sent.map(c => c.input.Key)).toEqual([EXTERNAL_KEY, EXTERNAL_KEY]);
    expect(EXTERNAL_KEY).toBe('data/v1/external.json');
    expect(sent[1].input).toMatchObject({ CacheControl: 'public, max-age=15', ContentType: 'application/json' });
  });

  it.each(['SlowDown', 'AccessDenied'])('rethrows %s rather than reading it as no previous file', async name => {
    const client = { send: async () => Promise.reject(Object.assign(new Error(name), { name })) };
    await expect(createS3ExternalStore({ bucket: 'b', region: 'r' }, client).read()).rejects.toThrow(name);
  });

  const deniedGet = (list: () => Promise<unknown>) => {
    const sent: { input: Record<string, unknown> }[] = [];
    const client = {
      send: async (command: unknown) => {
        sent.push(command as (typeof sent)[number]);
        if (sent.length === 1) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
        return list();
      },
    };
    return { sent, store: createS3ExternalStore({ bucket: 'b', region: 'r' }, client) };
  };

  it('reads a 403 as no previous file when listing its one prefix finds no key', async () => {
    const { sent, store } = deniedGet(async () => ({ KeyCount: 0 }));
    expect(await store.read()).toBeNull();
    expect(sent[1].input).toMatchObject({ Bucket: 'b', Prefix: 'data/v1/external.json', MaxKeys: 1 });
  });

  it('rethrows a 403 when the key exists or the listing is refused', async () => {
    await expect(deniedGet(async () => ({ KeyCount: 1 })).store.read()).rejects.toThrow('denied');
    await expect(
      deniedGet(async () => Promise.reject(Object.assign(new Error('list'), { name: 'AccessDenied' }))).store.read()
    ).rejects.toThrow('denied');
  });

  it('reads AccessDenied as no file for an unlisted reader such as the tick', async () => {
    const client = { send: async () => Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDenied' })) };
    expect(await createS3ExternalStore({ bucket: 'b', region: 'r', unlisted: true }, client).read()).toBeNull();
  });
});
