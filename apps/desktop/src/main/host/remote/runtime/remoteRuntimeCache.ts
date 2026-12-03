import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  NODE_DISTRIBUTION_ORIGIN,
  remoteRuntimeKeyOf,
  remoteRuntimePins,
  resolveRemoteRuntimeTarget,
  type RemoteRuntimeKey,
  type RemoteRuntimePin,
  type RemoteRuntimePins,
} from './remoteRuntimePins';

/*
 * A verified local copy of the pinned Node.js archive for a remote machine.
 *
 *   const runtime = createRemoteRuntimeProvider({ cacheDir, fetch: (url, init) => net.fetch(url, init) });
 *   const result = await runtime.ensure({ os: 'Linux', arch: 'aarch64' }, { signal, onProgress });
 *
 * The result is a closed union: `ready` carries the archive's path, sha256, byte size and Node
 * version (the caller streams the file to the remote and checks the same sha256 there); every other
 * `kind` is a failure the caller can phrase for the user. Nothing here throws for an expected
 * failure.
 *
 * Guarantees:
 *  - A file reaches `<cacheDir>/<nodeVersion>/<archive>` only by atomic rename, after its SHA-256
 *    matches the pin. A hit re-hashes the cached file first; a corrupt one is deleted and fetched
 *    again once.
 *  - Downloads come from one origin (https://nodejs.org). A redirect anywhere else is refused.
 *  - A response larger than the byte cap, or silent for the stall timeout, stops the download.
 *  - Concurrent calls for one target share one download. Each caller can abort alone; the download
 *    stops when its last caller has gone.
 *  - Caching a version removes the cached archives of other versions.
 *
 * Pass `net.fetch` from Electron's main process as `fetch` so system proxy settings apply.
 */

export type RemoteRuntimeFetch = (url: string, init: { signal: AbortSignal; redirect: 'manual' }) => Promise<Response>;

export type RemoteRuntimeProgress = {
  receivedBytes: number;
  /** From Content-Length; null when the server did not say. */
  totalBytes: number | null;
};

export type RemoteRuntimeReady = {
  kind: 'ready';
  path: string;
  sha256: string;
  bytes: number;
  nodeVersion: string;
  source: 'cache' | 'download';
};

export type RemoteRuntimeFailure =
  | { kind: 'unsupportedTarget'; os: string; arch: string }
  | { kind: 'offline'; message: string }
  | { kind: 'httpStatus'; status: number; url: string }
  | { kind: 'redirectRefused'; location: string }
  | { kind: 'hashMismatch'; expected: string; actual: string }
  | { kind: 'tooLarge'; limitBytes: number }
  | { kind: 'io'; message: string }
  | { kind: 'aborted' };

export type RemoteRuntimeResult = RemoteRuntimeReady | RemoteRuntimeFailure;

export type RemoteRuntimeRequestOptions = {
  signal?: AbortSignal;
  onProgress?: (progress: RemoteRuntimeProgress) => void;
};

export type RemoteRuntimeProvider = {
  /** `os` and `arch` may be `uname` names (`Linux`, `aarch64`) or Node's (`linux`, `arm64`). */
  ensure(target: { os: string; arch: string }, options?: RemoteRuntimeRequestOptions): Promise<RemoteRuntimeResult>;
};

export type RemoteRuntimeProviderDeps = {
  /** Folder the archives are cached in; see defaultRemoteRuntimeCacheDir. */
  cacheDir: string;
  fetch: RemoteRuntimeFetch;
  pins?: RemoteRuntimePins;
  /** Only this origin may serve a download. Tests point it at a local server. */
  distributionOrigin?: string;
  maxArchiveBytes?: number;
  /** A transfer with no bytes for this long counts as offline. */
  stallTimeoutMs?: number;
  warn?: (message: string) => void;
};

/** The largest official archive is about 58 MB; this leaves room for growth and still stops a runaway body. */
export const MAX_ARCHIVE_BYTES = 150 * 1024 * 1024;
export const STALL_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const PROGRESS_STEP_BYTES = 64 * 1024;
const STALE_PARTIAL_AGE_MS = 60 * 60 * 1000;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const VERSION_DIRECTORY = /^[0-9]+\.[0-9]+\.[0-9]+$/;

/** A failure raised inside a download, turned back into a result at the public boundary. */
class RuntimeFailure extends Error {
  constructor(readonly failure: RemoteRuntimeFailure) {
    super(failure.kind);
    this.name = 'RuntimeFailure';
  }
}

type Download = {
  controller: AbortController;
  listeners: Set<(progress: RemoteRuntimeProgress) => void>;
  lastProgress: RemoteRuntimeProgress | null;
  waiters: number;
  settled: boolean;
  result: Promise<RemoteRuntimeResult>;
};

/** Compares x.y.z strings numerically: negative when `a` is older than `b`. */
function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

const TRANSIENT_RENAME_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_ATTEMPTS = 4;

/** Renames, retrying briefly: on Windows a virus scanner can hold a freshly written file for a moment. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
      if (attempt >= RENAME_ATTEMPTS || !TRANSIENT_RENAME_CODES.has(code)) throw error;
      await new Promise(resolveWait => setTimeout(resolveWait, 50 * attempt));
    }
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

export function createRemoteRuntimeProvider(deps: RemoteRuntimeProviderDeps): RemoteRuntimeProvider {
  const pins = deps.pins ?? remoteRuntimePins;
  const origin = deps.distributionOrigin ?? NODE_DISTRIBUTION_ORIGIN;
  const maxBytes = deps.maxArchiveBytes ?? MAX_ARCHIVE_BYTES;
  const stallTimeoutMs = deps.stallTimeoutMs ?? STALL_TIMEOUT_MS;
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const downloads = new Map<RemoteRuntimeKey, Download>();

  const versionDir = (pin: RemoteRuntimePin) => join(deps.cacheDir, pin.nodeVersion);

  /** Hashes `path`, or returns null when it does not exist. */
  async function hashFile(path: string, signal: AbortSignal): Promise<{ sha256: string; bytes: number } | null> {
    const hash = createHash('sha256');
    let bytes = 0;
    try {
      for await (const chunk of createReadStream(path, { signal })) {
        const buffer = chunk as Buffer;
        hash.update(buffer);
        bytes += buffer.length;
      }
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
    return { sha256: hash.digest('hex'), bytes };
  }

  /** Follows redirects by hand so each hop can be held to the distribution origin. */
  async function fetchFromOrigin(startUrl: string, signal: AbortSignal): Promise<Response> {
    let url = startUrl;
    let lastStatus = 0;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (new URL(url).origin !== origin) throw new RuntimeFailure({ kind: 'redirectRefused', location: url });
      const response = await fetchOrFail(url, signal);
      if (!REDIRECT_STATUSES.has(response.status)) {
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new RuntimeFailure({ kind: 'httpStatus', status: response.status, url });
        }
        return response;
      }
      await response.body?.cancel().catch(() => undefined);
      lastStatus = response.status;
      const location = response.headers.get('location');
      if (location === null) throw new RuntimeFailure({ kind: 'httpStatus', status: response.status, url });
      try {
        url = new URL(location, url).toString();
      } catch {
        throw new RuntimeFailure({ kind: 'redirectRefused', location });
      }
    }
    throw new RuntimeFailure({ kind: 'httpStatus', status: lastStatus, url });
  }

  async function fetchOrFail(url: string, signal: AbortSignal): Promise<Response> {
    try {
      const response = await deps.fetch(url, { signal, redirect: 'manual' });
      if (signal.aborted) {
        // A fetch that ignored the abort: release its connection instead of leaking the body.
        await response.body?.cancel().catch(() => undefined);
        throw new Error('aborted');
      }
      return response;
    } catch (error) {
      // An abort surfaces as a fetch error; leave it raw so the caller can tell it from a network fault.
      if (signal.aborted) throw error;
      throw new RuntimeFailure({ kind: 'offline', message: messageOf(error) });
    }
  }

  async function download(
    pin: RemoteRuntimePin,
    finalPath: string,
    outerSignal: AbortSignal,
    emit: (progress: RemoteRuntimeProgress) => void
  ): Promise<RemoteRuntimeReady> {
    const transfer = new AbortController();
    const abortTransfer = () => transfer.abort();
    outerSignal.addEventListener('abort', abortTransfer, { once: true });
    let stalled = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const armStallTimer = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        transfer.abort();
      }, stallTimeoutMs);
    };
    const aborted = new Promise<never>((_, reject) => {
      transfer.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    aborted.catch(() => undefined);
    const partialPath = join(versionDir(pin), `.${pin.archiveName}.${randomUUID()}.partial`);

    /** Races a network step against the abort, so a body that ignores the signal still stops. */
    const network = async <T>(step: Promise<T>): Promise<T> => {
      try {
        return await Promise.race([step, aborted]);
      } catch (error) {
        if (transfer.signal.aborted) {
          if (stalled) throw new RuntimeFailure({ kind: 'offline', message: 'the download stalled' });
          throw new RuntimeFailure({ kind: 'aborted' });
        }
        if (error instanceof RuntimeFailure) throw error;
        throw new RuntimeFailure({ kind: 'offline', message: messageOf(error) });
      }
    };

    let response: Response | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let completed = false;
    try {
      armStallTimer();
      response = await network(fetchFromOrigin(pin.url, transfer.signal));
      // Content-Length counts encoded bytes; only trust it as the body size when nothing decoded it.
      const encoding = response.headers.get('content-encoding');
      const declared = Number(response.headers.get('content-length'));
      const decoded = encoding !== null && encoding !== 'identity';
      const totalBytes = !decoded && Number.isFinite(declared) && declared > 0 ? declared : null;
      if (totalBytes !== null && totalBytes > maxBytes)
        throw new RuntimeFailure({ kind: 'tooLarge', limitBytes: maxBytes });
      if (response.body === null) throw new RuntimeFailure({ kind: 'offline', message: 'the response had no body' });

      reader = response.body.getReader();
      const hash = createHash('sha256');
      const file = await open(partialPath, 'wx', 0o600);
      let receivedBytes = 0;
      let reportedBytes = 0;
      try {
        for (;;) {
          const { done, value } = await network(reader.read());
          if (done) break;
          armStallTimer();
          receivedBytes += value.byteLength;
          if (receivedBytes > maxBytes) throw new RuntimeFailure({ kind: 'tooLarge', limitBytes: maxBytes });
          hash.update(value);
          await file.write(value);
          if (receivedBytes - reportedBytes >= PROGRESS_STEP_BYTES) {
            reportedBytes = receivedBytes;
            emit({ receivedBytes, totalBytes });
          }
        }
        if (totalBytes !== null && receivedBytes !== totalBytes) {
          throw new RuntimeFailure({ kind: 'offline', message: 'the connection closed before the download finished' });
        }
        await file.sync();
      } finally {
        await file.close();
      }

      const actual = hash.digest('hex');
      if (actual !== pin.sha256) throw new RuntimeFailure({ kind: 'hashMismatch', expected: pin.sha256, actual });
      emit({ receivedBytes, totalBytes: receivedBytes });
      await renameWithRetry(partialPath, finalPath);
      completed = true;
      return {
        kind: 'ready',
        path: finalPath,
        sha256: pin.sha256,
        bytes: receivedBytes,
        nodeVersion: pin.nodeVersion,
        source: 'download',
      };
    } finally {
      clearTimeout(stallTimer);
      outerSignal.removeEventListener('abort', abortTransfer);
      // Whatever ended the download early (size cap, a file that cannot be opened, a failed
      // check), release the connection now instead of holding it until garbage collection.
      if (!completed) {
        transfer.abort();
        await (reader ?? response?.body)?.cancel().catch(() => undefined);
      }
      await rm(partialPath, { force: true }).catch(error =>
        warn(`Could not remove ${partialPath}: ${messageOf(error)}`)
      );
    }
  }

  /** Removes older versions' archives (a newer one belongs to a newer app still sharing this folder), and partial files an earlier crash left behind. Best effort. */
  async function prune(pin: RemoteRuntimePin): Promise<void> {
    try {
      for (const entry of await readdir(deps.cacheDir, { withFileTypes: true })) {
        if (
          entry.isDirectory() &&
          VERSION_DIRECTORY.test(entry.name) &&
          compareVersions(entry.name, pin.nodeVersion) < 0
        ) {
          await rm(join(deps.cacheDir, entry.name), { recursive: true, force: true });
        }
      }
      const current = versionDir(pin);
      for (const name of await readdir(current)) {
        if (!name.startsWith('.') || !name.endsWith('.partial')) continue;
        try {
          const age = Date.now() - (await stat(join(current, name))).mtimeMs;
          if (age > STALE_PARTIAL_AGE_MS) await rm(join(current, name), { force: true });
        } catch (error) {
          // Another download finished and renamed it between the listing and now.
          if (!isMissingFile(error)) throw error;
        }
      }
    } catch (error) {
      warn(`Could not clean the remote runtime cache: ${messageOf(error)}`);
    }
  }

  async function resolve(pin: RemoteRuntimePin, signal: AbortSignal, emit: (p: RemoteRuntimeProgress) => void) {
    await mkdir(versionDir(pin), { recursive: true });
    const finalPath = join(versionDir(pin), pin.archiveName);
    const cached = await hashFile(finalPath, signal);
    if (cached !== null && cached.sha256 === pin.sha256) {
      await prune(pin);
      return {
        kind: 'ready',
        path: finalPath,
        sha256: cached.sha256,
        bytes: cached.bytes,
        nodeVersion: pin.nodeVersion,
        source: 'cache',
      } as const;
    }
    if (cached !== null) {
      warn(`The cached ${pin.archiveName} did not match its pinned SHA-256; downloading it again.`);
      await rm(finalPath, { force: true });
    }
    const ready = await download(pin, finalPath, signal, emit);
    await prune(pin);
    return ready;
  }

  async function run(
    pin: RemoteRuntimePin,
    signal: AbortSignal,
    emit: (p: RemoteRuntimeProgress) => void
  ): Promise<RemoteRuntimeResult> {
    try {
      return await resolve(pin, signal, emit);
    } catch (error) {
      if (error instanceof RuntimeFailure) return error.failure;
      if (signal.aborted) return { kind: 'aborted' };
      return { kind: 'io', message: messageOf(error) };
    }
  }

  /** Calls a caller's progress callback so that a throwing one cannot break the download or another caller. */
  function notify(listener: (progress: RemoteRuntimeProgress) => void, progress: RemoteRuntimeProgress): void {
    try {
      listener(progress);
    } catch (error) {
      warn(`A remote runtime progress listener threw: ${messageOf(error)}`);
    }
  }

  function startDownload(pin: RemoteRuntimePin): Download {
    const controller = new AbortController();
    const entry: Download = {
      controller,
      listeners: new Set(),
      lastProgress: null,
      waiters: 0,
      settled: false,
      result: Promise.resolve({ kind: 'aborted' }),
    };
    const emit = (progress: RemoteRuntimeProgress) => {
      entry.lastProgress = progress;
      for (const listener of entry.listeners) notify(listener, progress);
    };
    entry.result = run(pin, controller.signal, emit).finally(() => {
      entry.settled = true;
      if (downloads.get(pin.key) === entry) downloads.delete(pin.key);
    });
    downloads.set(pin.key, entry);
    return entry;
  }

  return {
    async ensure(target, options = {}) {
      const resolved = resolveRemoteRuntimeTarget(target.os, target.arch);
      if (resolved === null) return { kind: 'unsupportedTarget', os: target.os, arch: target.arch };
      const { signal, onProgress } = options;
      if (signal?.aborted) return { kind: 'aborted' };

      const pin = pins.byKey[remoteRuntimeKeyOf(resolved)];
      const entry = downloads.get(pin.key) ?? startDownload(pin);
      entry.waiters += 1;
      // Wrapped so two callers passing the same function each get their own registration.
      const listener = onProgress ? (progress: RemoteRuntimeProgress) => onProgress(progress) : undefined;
      if (listener) {
        entry.listeners.add(listener);
        if (entry.lastProgress) notify(listener, entry.lastProgress);
      }

      let onAbort: (() => void) | undefined;
      const callerAborted = new Promise<RemoteRuntimeResult>(resolveAborted => {
        onAbort = () => resolveAborted({ kind: 'aborted' });
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      try {
        return await Promise.race([entry.result, callerAborted]);
      } finally {
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        if (listener) entry.listeners.delete(listener);
        entry.waiters -= 1;
        if (entry.waiters === 0 && !entry.settled) {
          // Every caller aborted: stop the download, and let the next caller start a fresh one
          // rather than join a run that is being cancelled.
          if (downloads.get(pin.key) === entry) downloads.delete(pin.key);
          entry.controller.abort();
        }
      }
    },
  };
}
