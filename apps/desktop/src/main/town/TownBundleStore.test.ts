import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TOWN_MAX_FILES,
  TOWN_MAX_TOTAL_BYTES,
  TownBundleStore,
  townDevDirectory,
  townManifestSchema,
} from './TownBundleStore';

const SERVER = 'https://app.example.test';
const BASE = `${SERVER}/assets/tavern/desktop/`;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const entryOf = (path: string, text: string) => ({ path, size: Buffer.byteLength(text), sha256: sha256(text) });

function bundle(version: string, files: Record<string, string>, extra: Record<string, unknown> = {}) {
  const listed = Object.entries(files).map(([path, text]) => entryOf(path, text));
  return {
    'manifest.json': JSON.stringify({ contract: 1, version, entry: 'index.html', files: listed, ...extra }),
    ...files,
  };
}

let root: string;
/** What the fake server holds, by path below BASE; null takes it offline. */
let served: Record<string, string> | null;
const fetchFile = vi.fn(async (url: string, _init: RequestInit): Promise<Response> => {
  if (!served) throw new TypeError('offline');
  const body = url.startsWith(BASE) ? served[decodeURIComponent(url.slice(BASE.length))] : undefined;
  return body === undefined ? new Response('no', { status: 404 }) : new Response(body);
});
const store = () => new TownBundleStore(join(root, 'town'), fetchFile);

async function read(from: TownBundleStore, path: string): Promise<string> {
  const load = await from.load(SERVER);
  if (load.status !== 'ok') return load.status;
  const file = await from.readFile(SERVER, load.bundle, path);
  return file.status === 'ok' ? new TextDecoder().decode(file.bytes) : file.status;
}

async function blobs(): Promise<string[]> {
  const [origin] = await readdir(join(root, 'town'));
  return (await readdir(join(root, 'town', origin, 'blobs'))).map(name => join(root, 'town', origin, 'blobs', name));
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'town-store-'));
  served = bundle('v1', { 'index.html': 'one', 'assets/a b.js': 'js' });
  fetchFile.mockClear();
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe('a published bundle', () => {
  it('is downloaded, verified and then served from disk', async () => {
    const first = store();
    expect(await read(first, 'index.html')).toBe('one');
    expect(await read(first, 'assets/a b.js')).toBe('js');
    fetchFile.mockClear();
    expect(await read(store(), 'index.html')).toBe('one');
    expect(fetchFile.mock.calls.map(([url]) => url)).toEqual([`${BASE}manifest.json`]);
  });

  it('is asked for without credentials and never through a redirect', async () => {
    await store().load(SERVER);
    expect(fetchFile).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetchFile.mock.calls) {
      expect(new URL(url).origin).toBe(SERVER);
      expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' });
    }
  });

  it('needs https', async () => {
    expect((await store().load('http://app.example.test')).status).toBe('absent');
    expect((await store().peek('http://app.example.test')).status).toBe('absent');
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it.each([
    ['other bytes of the same size', 'two'],
    ['more bytes than it lists', 'one and more'],
    ['fewer bytes than it lists', 'on'],
  ])('is refused when a file has %s', async (_name, body) => {
    served!['index.html'] = body;
    expect((await store().load(SERVER)).status).toBe('unreachable');
  });

  it('only reads the manifest to say whether it is there', async () => {
    expect((await store().peek(SERVER)).status).toBe('ok');
    expect(fetchFile).toHaveBeenCalledTimes(1);
    served = {};
    expect((await store().peek(SERVER)).status).toBe('absent');
    served = { 'manifest.json': '<!doctype html>' };
    expect((await store().peek(SERVER)).status).toBe('absent');
  });

  it('says it needs an update for another contract, whatever else changed in it', async () => {
    served = { 'manifest.json': JSON.stringify({ contract: 2, bundles: [] }) };
    expect((await store().load(SERVER)).status).toBe('needs-update');
    expect((await store().peek(SERVER)).status).toBe('needs-update');
  });
});

describe('the last good bundle', () => {
  it('stays when offline, when an update fails part way and when the contract moves on', async () => {
    await store().load(SERVER);
    served = null;
    expect(await read(store(), 'index.html')).toBe('one');
    expect((await store().peek(SERVER)).status).toBe('ok');
    served = bundle('v2', { 'index.html': 'new', 'assets/b.js': 'b' });
    delete served['assets/b.js'];
    expect(await read(store(), 'index.html')).toBe('one');
    served = { 'manifest.json': JSON.stringify({ contract: 2 }) };
    expect(await read(store(), 'index.html')).toBe('one');
  });

  it('gives way to a complete update, which downloads only what changed', async () => {
    await store().load(SERVER);
    fetchFile.mockClear();
    served = bundle('v2', { 'index.html': 'new', 'assets/a b.js': 'js' });
    expect(await read(store(), 'index.html')).toBe('new');
    expect(fetchFile.mock.calls.map(([url]) => url)).toEqual([`${BASE}manifest.json`, `${BASE}index.html`]);
    // The replaced version's files go one update later.
    expect(await blobs()).toHaveLength(3);
    served = bundle('v3', { 'index.html': 'newer' });
    await store().load(SERVER);
    expect((await blobs()).some(path => path.endsWith(sha256('one')))).toBe(false);
  });

  it('is kept per server', async () => {
    await store().load(SERVER);
    served = null;
    expect((await store().load('https://other.example.test')).status).toBe('unreachable');
  });

  it('never serves a file changed on disk, and fetches it again', async () => {
    const current = store();
    const load = await current.load(SERVER);
    if (load.status !== 'ok') throw new Error(load.status);
    await writeFile(
      (await blobs()).find(path => path.endsWith(sha256('one')))!,
      'bad'
    );
    expect(await current.readFile(SERVER, load.bundle, 'index.html')).toEqual({ status: 'corrupt' });
    expect(await read(current, 'index.html')).toBe('one');
  });

  it('repairs changed cached bytes while preparing the page', async () => {
    const from = store();
    await from.load(SERVER);
    const blob = (await blobs()).find(path => path.endsWith(sha256('one')))!;
    await writeFile(blob, 'bad');
    expect(await read(from, 'index.html')).toBe('one');
    expect(await readFile(blob, 'utf8')).toBe('one');
  });

  it('does not count a changed file as an offline bundle', async () => {
    const from = store();
    await from.load(SERVER);
    const blob = (await blobs()).find(path => path.endsWith(sha256('one')))!;
    await writeFile(blob, 'bad');
    served = null;
    expect(await from.load(SERVER)).toEqual({ status: 'unreachable' });
  });

  it('cancels the old origin load before the next sign-in starts', async () => {
    const from = store();
    const session = new AbortController();
    fetchFile.mockImplementationOnce(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
    );
    const before = from.load(SERVER, session.signal);
    session.abort();
    expect(await before).toEqual({ status: 'unreachable' });
    expect(await from.load(SERVER, new AbortController().signal)).toMatchObject({ status: 'ok' });
  });

  it('serves nothing the manifest does not list', async () => {
    expect(await read(store(), 'manifest.json')).toBe('not_found');
    expect(await read(store(), '../current.json')).toBe('not_found');
  });
});

describe('townManifestSchema', () => {
  const file = entryOf('index.html', 'x');
  const parse = (files: object[], entry = 'index.html') =>
    townManifestSchema.safeParse({ contract: 1, version: 'v', entry, files }).success;

  it('refuses unsafe, repeated and missing paths', () => {
    expect(parse([file])).toBe(true);
    for (const path of ['../x', '/x', 'a//b', 'a\\b', './x', 'a/../b', 'a%2fb', '']) {
      expect(parse([file, { ...file, path }]), path).toBe(false);
    }
    expect(parse([file, file])).toBe(false);
    expect(parse([file], 'other.html')).toBe(false);
    expect(parse([entryOf('page.js', 'x')], 'page.js')).toBe(false);
    expect(parse([{ ...file, sha256: 'nope' }])).toBe(false);
  });

  it('caps the number of files and their total size', () => {
    const many = Array.from({ length: TOWN_MAX_FILES }, (_, index) => ({ ...file, path: `f${index}` }));
    expect(parse([file, ...many.slice(1)])).toBe(true);
    expect(parse([file, ...many])).toBe(false);
    expect(parse([file, { ...file, path: 'big', size: TOWN_MAX_TOTAL_BYTES }])).toBe(false);
  });
});

describe('a development folder', () => {
  it('is served instead of the server, verified, and never written to', async () => {
    const directory = join(root, 'dev');
    await mkdir(directory);
    for (const [name, text] of Object.entries(bundle('dev', { 'index.html': 'dev' })))
      await writeFile(join(directory, name), text);
    const dev = new TownBundleStore(join(root, 'town'), fetchFile, directory);
    expect(await read(dev, 'index.html')).toBe('dev');
    await writeFile(join(directory, 'index.html'), 'DEV');
    expect(await read(dev, 'index.html')).toBe('corrupt');
    expect(await readFile(join(directory, 'index.html'), 'utf8')).toBe('DEV');
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it('can be the fixture page this folder keeps for driving the place by hand', async () => {
    const fixture = new TownBundleStore(root, fetchFile, join(__dirname, '__fixtures__/bundle'));
    for (const path of ['index.html', 'page.js', 'style.css']) {
      expect(await read(fixture, path), path).not.toMatch(/^(corrupt|not_found|unreachable|absent)$/);
    }
  });

  it('is ignored by a packaged app and must be absolute', () => {
    const env = { B4M_DESKTOP_TOWN_BUNDLE: '/abs/dir' };
    expect(townDevDirectory(false, env)).toBe('/abs/dir');
    expect(townDevDirectory(true, env)).toBeNull();
    expect(townDevDirectory(false, { B4M_DESKTOP_TOWN_BUNDLE: 'rel/dir' })).toBeNull();
    expect(townDevDirectory(false, {})).toBeNull();
  });
});
