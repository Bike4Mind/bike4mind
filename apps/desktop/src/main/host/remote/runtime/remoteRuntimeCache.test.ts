import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createRemoteRuntimeProvider,
  type RemoteRuntimeFetch,
  type RemoteRuntimeProgress,
  type RemoteRuntimeProviderDeps,
} from './remoteRuntimeCache';
import { officialRemoteRuntimeUrl, parseRemoteRuntimePins, REMOTE_RUNTIME_KEYS } from './remoteRuntimePins';

const VERSION = '24.1.2';
const ARCHIVE = Buffer.from('pretend this is a node archive '.repeat(8192));
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const LINUX_ARM = { os: 'Linux', arch: 'aarch64' };

const pinsFor = (bytes: Buffer) => {
  const pin = (key: (typeof REMOTE_RUNTIME_KEYS)[number]) => ({
    url: officialRemoteRuntimeUrl(VERSION, key),
    sha256: sha256(bytes),
  });
  return parseRemoteRuntimePins({
    version: VERSION,
    targets: { 'darwin-arm64': pin('darwin-arm64'), 'linux-x64': pin('linux-x64') },
    remoteOnlyTargets: { 'darwin-x64': pin('darwin-x64'), 'linux-arm64': pin('linux-arm64') },
  });
};
const ARCM_URL = officialRemoteRuntimeUrl(VERSION, 'linux-arm64');

/** A body that delivers `bytes` in chunks, then optionally never finishes. */
function bodyOf(
  bytes: Buffer,
  { chunk = 16 * 1024, hang = false }: { chunk?: number; hang?: boolean } = {}
): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset < bytes.length) {
        controller.enqueue(new Uint8Array(bytes.subarray(offset, offset + chunk)));
        offset += chunk;
        return undefined;
      }
      if (hang) return new Promise<void>(() => undefined);
      controller.close();
      return undefined;
    },
  });
}

const okResponse = (bytes: Buffer, options: { chunk?: number; hang?: boolean; length?: number | null } = {}) => {
  const length = options.length === undefined ? bytes.length : options.length;
  const headers: Record<string, string> = length === null ? {} : { 'content-length': String(length) };
  return new Response(bodyOf(bytes, options), { status: 200, headers });
};
const redirectTo = (location: string, status = 302) => new Response(null, { status, headers: { location } });

let cacheDir: string;
let calls: { url: string; signal: AbortSignal; redirect: string }[];
const warnings: string[] = [];

beforeEach(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'b4m-remote-runtime-'));
  calls = [];
  warnings.length = 0;
});
afterEach(async () => {
  await rm(cacheDir, { recursive: true, force: true });
});

function provider(
  respond: (url: string, signal: AbortSignal) => Promise<Response> | Response,
  overrides: Partial<RemoteRuntimeProviderDeps> = {}
) {
  const fetch: RemoteRuntimeFetch = async (url, init) => {
    calls.push({ url, signal: init.signal, redirect: init.redirect });
    return respond(url, init.signal);
  };
  return createRemoteRuntimeProvider({
    cacheDir,
    fetch,
    pins: pinsFor(ARCHIVE),
    warn: m => warnings.push(m),
    ...overrides,
  });
}
const serving = (bytes: Buffer = ARCHIVE) => provider(() => okResponse(bytes));
const cachedFiles = async () => (existsSync(join(cacheDir, VERSION)) ? readdir(join(cacheDir, VERSION)) : []);

describe('downloading', () => {
  it('streams the archive into the cache and reports where it is, with its hash and size', async () => {
    const progress: RemoteRuntimeProgress[] = [];
    const result = await serving().ensure(LINUX_ARM, { onProgress: p => progress.push(p) });

    expect(result).toEqual({
      kind: 'ready',
      path: join(cacheDir, VERSION, `node-v${VERSION}-linux-arm64.tar.gz`),
      sha256: sha256(ARCHIVE),
      bytes: ARCHIVE.length,
      nodeVersion: VERSION,
      source: 'download',
    });
    if (result.kind !== 'ready') throw new Error('unreachable');
    expect(await readFile(result.path)).toEqual(ARCHIVE);
    expect(calls).toEqual([{ url: ARCM_URL, signal: expect.any(AbortSignal), redirect: 'manual' }]);
    expect(await cachedFiles()).toEqual([`node-v${VERSION}-linux-arm64.tar.gz`]);
    expect(progress.length).toBeGreaterThan(1);
    expect(progress.at(-1)).toEqual({ receivedBytes: ARCHIVE.length, totalBytes: ARCHIVE.length });
    expect(progress.map(p => p.receivedBytes)).toEqual([...progress.map(p => p.receivedBytes)].sort((a, b) => a - b));
  });

  it('accepts Node-style and uname-style names for the same target', async () => {
    const runtime = serving();
    const first = await runtime.ensure({ os: 'linux', arch: 'arm64' });
    const second = await runtime.ensure(LINUX_ARM);
    expect(first.kind).toBe('ready');
    expect(second).toMatchObject({ kind: 'ready', source: 'cache' });
    expect(calls).toHaveLength(1);
  });

  it('refuses a target outside the four remote builds without any network call', async () => {
    const result = await serving().ensure({ os: 'Linux', arch: 'riscv64' });
    expect(result).toEqual({ kind: 'unsupportedTarget', os: 'Linux', arch: 'riscv64' });
    expect(calls).toHaveLength(0);
  });
});

describe('the cache', () => {
  it('answers a hit from disk with no network call', async () => {
    await serving().ensure(LINUX_ARM);
    calls.length = 0;
    const offline = provider(() => {
      throw new TypeError('no network');
    });
    const result = await offline.ensure(LINUX_ARM);
    expect(result).toMatchObject({ kind: 'ready', source: 'cache', sha256: sha256(ARCHIVE), bytes: ARCHIVE.length });
    expect(calls).toHaveLength(0);
  });

  it('deletes a corrupted entry and fetches it again once', async () => {
    const ready = await serving().ensure(LINUX_ARM);
    if (ready.kind !== 'ready') throw new Error('unreachable');
    await writeFile(ready.path, 'tampered');
    calls.length = 0;

    const result = await serving().ensure(LINUX_ARM);
    expect(result).toMatchObject({ kind: 'ready', source: 'download' });
    expect(calls).toHaveLength(1);
    expect(await readFile(ready.path)).toEqual(ARCHIVE);
    expect(warnings.join('\n')).toMatch(/did not match its pinned SHA-256/);
  });

  it('keeps the cache of a newer version, which a newer app may still be using', async () => {
    const newer = join(cacheDir, '24.10.0');
    await mkdir(newer, { recursive: true });
    await serving().ensure(LINUX_ARM);
    expect(existsSync(newer)).toBe(true);
  });

  it('removes the cached archives of older versions once a newer one is cached', async () => {
    const old = join(cacheDir, '23.9.0');
    await mkdir(old, { recursive: true });
    await writeFile(join(old, 'node-v23.9.0-linux-arm64.tar.gz'), 'old');
    await mkdir(join(cacheDir, 'unrelated'), { recursive: true });

    await serving().ensure(LINUX_ARM);

    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(cacheDir, 'unrelated'))).toBe(true);
    expect(await cachedFiles()).toEqual([`node-v${VERSION}-linux-arm64.tar.gz`]);
  });

  it('also prunes on a cache hit, and sweeps partial files an earlier crash left', async () => {
    await serving().ensure(LINUX_ARM);
    const old = join(cacheDir, '23.9.0');
    await mkdir(old, { recursive: true });
    const stale = join(cacheDir, VERSION, '.crashed.partial');
    await writeFile(stale, 'x');
    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(stale, longAgo, longAgo);
    const fresh = join(cacheDir, VERSION, '.in-progress.partial');
    await writeFile(fresh, 'x');

    await serving().ensure(LINUX_ARM);

    expect(existsSync(old)).toBe(false);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('reports io when the cache folder cannot be created', async () => {
    const blocker = join(cacheDir, 'a-file');
    await writeFile(blocker, 'x');
    const result = await provider(() => okResponse(ARCHIVE), { cacheDir: blocker }).ensure(LINUX_ARM);
    expect(result.kind).toBe('io');
  });
});

describe('verification', () => {
  it('never populates the cache with bytes that do not match the pin', async () => {
    const wrong = Buffer.from(ARCHIVE);
    wrong[100] ^= 0xff;
    const result = await serving(wrong).ensure(LINUX_ARM);
    expect(result).toEqual({ kind: 'hashMismatch', expected: sha256(ARCHIVE), actual: sha256(wrong) });
    expect(await cachedFiles()).toEqual([]);
  });

  it('stops a response bigger than the cap, declared or not, and leaves no file', async () => {
    const small = { maxArchiveBytes: ARCHIVE.length - 1 };
    const byHeader = await provider(() => okResponse(ARCHIVE), small).ensure(LINUX_ARM);
    expect(byHeader).toEqual({ kind: 'tooLarge', limitBytes: ARCHIVE.length - 1 });

    const byStream = await provider(() => okResponse(ARCHIVE, { length: null }), small).ensure(LINUX_ARM);
    expect(byStream).toEqual({ kind: 'tooLarge', limitBytes: ARCHIVE.length - 1 });
    expect(await cachedFiles()).toEqual([]);
  });
});

/** A response whose body records whether it was cancelled. */
function trackedResponse(options: { length?: number } = {}) {
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(ARCHIVE.subarray(0, 1024)));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  const length = options.length ?? ARCHIVE.length;
  return { state, response: new Response(body, { status: 200, headers: { 'content-length': String(length) } }) };
}

describe('releasing the connection', () => {
  it('cancels the body of a response rejected for its declared size', async () => {
    const { state, response } = trackedResponse({ length: 1000 });
    const result = await provider(() => response, { maxArchiveBytes: 100 }).ensure(LINUX_ARM);
    expect(result).toEqual({ kind: 'tooLarge', limitBytes: 100 });
    expect(state.cancelled).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('cancels the body when the partial file cannot be created', async () => {
    const versionFolder = join(cacheDir, VERSION);
    await mkdir(versionFolder, { recursive: true });
    await chmod(versionFolder, 0o500);
    try {
      const { state, response } = trackedResponse();
      const result = await provider(() => response).ensure(LINUX_ARM);
      expect(result.kind).toBe('io');
      expect(state.cancelled).toBe(true);
    } finally {
      await chmod(versionFolder, 0o700);
    }
  });
});

describe('limits on the transfer', () => {
  it('rejects a declared size over the cap before writing any file', async () => {
    const result = await provider(() => okResponse(Buffer.alloc(10), { length: 1000, hang: true }), {
      maxArchiveBytes: 100,
    }).ensure(LINUX_ARM);
    expect(result).toEqual({ kind: 'tooLarge', limitBytes: 100 });
    expect(await cachedFiles()).toEqual([]);
  });

  it('counts a stall from the last byte, so a slow but steady download completes', async () => {
    const pieces = Math.ceil(ARCHIVE.length / 20_000);
    let sent = 0;
    const steady = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise(resolve => setTimeout(resolve, 20));
        if (sent >= pieces) return controller.close();
        controller.enqueue(new Uint8Array(ARCHIVE.subarray(sent * 20_000, (sent + 1) * 20_000)));
        sent += 1;
        return undefined;
      },
    });
    const result = await provider(() => new Response(steady, { status: 200 }), { stallTimeoutMs: 120 }).ensure(
      LINUX_ARM
    );
    expect(result).toMatchObject({ kind: 'ready' });
  });

  it('does not decode-check a Content-Length when the body was content-encoded', async () => {
    const result = await provider(
      () =>
        new Response(bodyOf(ARCHIVE), { status: 200, headers: { 'content-length': '5', 'content-encoding': 'gzip' } })
    ).ensure(LINUX_ARM);
    expect(result).toMatchObject({ kind: 'ready' });
  });
});

describe('where it downloads from', () => {
  it.each([
    ['another host', 'https://mirror.example.com/node.tar.gz'],
    ['plain http on the official host', 'http://nodejs.org/dist/node.tar.gz'],
    ['another port on the official host', 'https://nodejs.org:8443/dist/node.tar.gz'],
  ])('refuses a redirect to %s', async (_name, location) => {
    const result = await provider(() => redirectTo(location)).ensure(LINUX_ARM);
    expect(result).toEqual({ kind: 'redirectRefused', location });
    expect(calls).toHaveLength(1);
    expect(await cachedFiles()).toEqual([]);
  });

  it('follows a redirect that stays on the official origin, including a relative one', async () => {
    const result = await provider(url =>
      url === ARCM_URL ? redirectTo('/dist/latest/node.tar.gz') : okResponse(ARCHIVE)
    ).ensure(LINUX_ARM);
    expect(result.kind).toBe('ready');
    expect(calls.map(call => call.url)).toEqual([ARCM_URL, 'https://nodejs.org/dist/latest/node.tar.gz']);
  });

  it('refuses a redirect to an unparseable location', async () => {
    const result = await provider(() => redirectTo('https://')).ensure(LINUX_ARM);
    expect(result).toEqual({ kind: 'redirectRefused', location: 'https://' });
  });

  it('gives up on a redirect loop', async () => {
    const result = await provider(url => redirectTo(url)).ensure(LINUX_ARM);
    expect(result).toMatchObject({ kind: 'httpStatus' });
  });

  it('reports the HTTP status of a failed response', async () => {
    const result = await provider(() => new Response('gone', { status: 404 })).ensure(LINUX_ARM);
    expect(result).toEqual({ kind: 'httpStatus', status: 404, url: ARCM_URL });
  });

  it('reports a failed connection as offline', async () => {
    const result = await provider(() => {
      throw new TypeError('fetch failed');
    }).ensure(LINUX_ARM);
    expect(result).toEqual({ kind: 'offline', message: 'fetch failed' });
  });

  it('reports a body that ends before its Content-Length as offline', async () => {
    const result = await provider(() => okResponse(ARCHIVE.subarray(0, 1000), { length: ARCHIVE.length })).ensure(
      LINUX_ARM
    );
    expect(result).toMatchObject({ kind: 'offline', message: expect.stringMatching(/closed before/) });
    expect(await cachedFiles()).toEqual([]);
  });

  it('reports a transfer that goes silent as offline', async () => {
    const result = await provider(() => okResponse(ARCHIVE, { hang: true, length: null }), {
      stallTimeoutMs: 40,
    }).ensure(LINUX_ARM);
    expect(result).toEqual({ kind: 'offline', message: 'the download stalled' });
    await vi.waitFor(async () => expect(await cachedFiles()).toEqual([]));
  });
});

describe('concurrent callers', () => {
  it('share one download and each hears its progress', async () => {
    const runtime = serving();
    const seen: number[][] = [[], []];
    const [a, b] = await Promise.all([
      runtime.ensure(LINUX_ARM, { onProgress: p => seen[0]?.push(p.receivedBytes) }),
      runtime.ensure(LINUX_ARM, { onProgress: p => seen[1]?.push(p.receivedBytes) }),
    ]);
    expect(a).toEqual(b);
    expect(a.kind).toBe('ready');
    expect(calls).toHaveLength(1);
    expect(seen[0]?.at(-1)).toBe(ARCHIVE.length);
    expect(seen[1]?.at(-1)).toBe(ARCHIVE.length);
  });

  it('give a late joiner the progress so far, and treat one shared callback as two callers', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const runtime = provider(async () => {
      await gate;
      return okResponse(ARCHIVE);
    });
    const shared: number[] = [];
    const record = (p: RemoteRuntimeProgress) => shared.push(p.receivedBytes);
    const first = runtime.ensure(LINUX_ARM, { onProgress: record });
    const second = runtime.ensure(LINUX_ARM, { onProgress: record });
    release();
    await Promise.all([first, second]);
    expect(shared.filter(bytes => bytes === ARCHIVE.length)).toHaveLength(2);
  });

  it('survives a late joiner whose callback throws, and still cancels when everyone leaves', async () => {
    let hang = true;
    const runtime = provider(() => okResponse(ARCHIVE, { hang, length: null }));
    const first = new AbortController();
    const seen: number[] = [];
    const pending = runtime.ensure(LINUX_ARM, { signal: first.signal, onProgress: p => seen.push(p.receivedBytes) });
    // Wait until progress has flowed, so the late joiner has something replayed to it.
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));

    const second = new AbortController();
    const joiner = runtime.ensure(LINUX_ARM, {
      signal: second.signal,
      onProgress: () => {
        throw new Error('late bug');
      },
    });
    first.abort();
    second.abort();
    expect(await pending).toEqual({ kind: 'aborted' });
    expect(await joiner).toEqual({ kind: 'aborted' });
    expect(calls[0]?.signal.aborted).toBe(true);

    hang = false;
    expect(await runtime.ensure(LINUX_ARM)).toMatchObject({ kind: 'ready' });
  });

  it('survives a progress callback that throws', async () => {
    const result = await serving().ensure(LINUX_ARM, {
      onProgress: () => {
        throw new Error('listener bug');
      },
    });
    expect(result.kind).toBe('ready');
    expect(warnings.join('\n')).toMatch(/listener bug/);
  });

  it('download different targets independently', async () => {
    const runtime = serving();
    const [arm, intel] = await Promise.all([
      runtime.ensure(LINUX_ARM),
      runtime.ensure({ os: 'Darwin', arch: 'x86_64' }),
    ]);
    expect(arm.kind).toBe('ready');
    expect(intel.kind).toBe('ready');
    expect(calls.map(call => call.url).sort()).toEqual(
      [ARCM_URL, officialRemoteRuntimeUrl(VERSION, 'darwin-x64')].sort()
    );
  });
});

describe('aborting', () => {
  const hanging = () => provider(() => okResponse(ARCHIVE, { hang: true, length: null }));
  const started = async () => vi.waitFor(() => expect(calls).toHaveLength(1));

  it('stops the download and leaves no partial file', async () => {
    const controller = new AbortController();
    const pending = hanging().ensure(LINUX_ARM, { signal: controller.signal });
    await started();
    await vi.waitFor(async () => expect((await cachedFiles()).length).toBe(1));

    controller.abort();

    expect(await pending).toEqual({ kind: 'aborted' });
    expect(calls[0]?.signal.aborted).toBe(true);
    await vi.waitFor(async () => expect(await cachedFiles()).toEqual([]));
  });

  it('returns aborted at once for a signal that is already aborted', async () => {
    const result = await serving().ensure(LINUX_ARM, { signal: AbortSignal.abort() });
    expect(result).toEqual({ kind: 'aborted' });
    expect(calls).toHaveLength(0);
  });

  it('lets the others finish when one of several callers aborts', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const runtime = provider(async () => {
      await gate;
      return okResponse(ARCHIVE);
    });
    const quitter = new AbortController();
    const quitting = runtime.ensure(LINUX_ARM, { signal: quitter.signal });
    const staying = runtime.ensure(LINUX_ARM);
    await started();

    quitter.abort();
    expect(await quitting).toEqual({ kind: 'aborted' });
    release();

    expect(await staying).toMatchObject({ kind: 'ready' });
    expect(calls).toHaveLength(1);
  });

  it('starts a fresh download for a caller who arrives after everyone aborted', async () => {
    const first = new AbortController();
    let hang = true;
    const runtime = provider(() => okResponse(ARCHIVE, { hang, length: null }));
    const pending = runtime.ensure(LINUX_ARM, { signal: first.signal });
    await started();
    first.abort();
    expect(await pending).toEqual({ kind: 'aborted' });

    hang = false;
    const result = await runtime.ensure(LINUX_ARM);
    expect(result).toMatchObject({ kind: 'ready', source: 'download' });
    expect(calls).toHaveLength(2);
  });
});
