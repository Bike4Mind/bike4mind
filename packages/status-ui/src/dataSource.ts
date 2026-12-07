import {
  parseSourceFile,
  type PublicBreakglass,
  type PublicExternal,
  type PublicIncidentsIndex,
  type PublicSummary,
  type PublicUptime,
} from '@bike4mind/common/status';

export interface FileResponse {
  status: number;
  body: string;
  /** Response Date plus Age, or null when the response carried neither. */
  serverNow: number | null;
}

export interface StatusDataSource {
  /** False where no status site exists: break-glass and external files are never requested. */
  hosted: boolean;
  /** `path` is the logical file name, for example `summary.json`, `incidents/<id>.json` or `ecosystem/index.json`. */
  fetchFile(path: string, signal?: AbortSignal): Promise<FileResponse | null>;
  fileUrl(path: string): string;
}

const LOGICAL_PATH =
  /^(?:(?:summary|status|incidents|uptime|breakglass|external)\.json|feed\.(?:atom|rss)|incidents\/[a-z0-9]{10}\.json|archive\/\d{4}\.json|ecosystem\/index\.json|ecosystem\/products\/[a-z][a-z0-9-]{2,40}\.json)$/;

export interface FetchDataSourceOptions {
  /** Where the files live, for example `/api/status`. No trailing slash. */
  baseUrl: string;
  hosted?: boolean;
  /** Serve per-incident and archive files as `incident-<id>.json` and `archive-<year>.json`. */
  flatNames?: boolean;
  fetchImpl?: typeof fetch;
}

function serverNowFrom(headers: Headers): number | null {
  const date = headers.get('date');
  const dateMs = date ? Date.parse(date) : Number.NaN;
  if (!Number.isFinite(dateMs)) return null;
  const age = Number(headers.get('age') ?? 0);
  return dateMs + (Number.isFinite(age) && age > 0 ? age * 1000 : 0);
}

export const FETCH_TIMEOUT_MS = 10_000;

export function createFetchDataSource(options: FetchDataSourceOptions): StatusDataSource {
  const { baseUrl, hosted = false, flatNames = false } = options;
  const urlFor = (path: string) =>
    `${baseUrl}/${flatNames ? path.replace(/^incidents\//, 'incident-').replace(/^archive\//, 'archive-') : path}`;
  return {
    hosted,
    fileUrl: urlFor,
    async fetchFile(path, signal) {
      if (!LOGICAL_PATH.test(path)) return null;
      if (!hosted && (path === 'breakglass.json' || path === 'external.json')) return null;
      // A controller of our own, so the timeout and the caller's signal both abort without AbortSignal.any.
      const controller = new AbortController();
      const abort = () => controller.abort();
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, FETCH_TIMEOUT_MS);
      try {
        const response = await (options.fetchImpl ?? fetch)(urlFor(path), {
          cache: 'no-cache',
          credentials: 'omit',
          signal: controller.signal,
        });
        return { status: response.status, body: await response.text(), serverNow: serverNowFrom(response.headers) };
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
    },
  };
}

export const POLL_MS = {
  summary: 30_000,
  breakglass: 30_000,
  external: 60_000,
  incidents: 300_000,
  uptime: 300_000,
} as const;

const MAX_BACKOFF_STEPS = 3;
// Failed summary polls before the page stops showing the last good one and says it is unavailable.
export const SUMMARY_FAILURE_LIMIT = 3;

type PolledFile = keyof typeof POLL_MS;

export interface StatusStoreState {
  /** True once the first summary request has finished, whatever its outcome. */
  settled: boolean;
  summary: PublicSummary | null;
  incidentsIndex: PublicIncidentsIndex | null;
  uptime: PublicUptime | null;
  breakglass: PublicBreakglass | null;
  external: PublicExternal | null;
  /** Server time minus the client clock, from the summary response's Date and Age headers. */
  clockOffsetMs: number;
}

export interface StatusStore {
  getState(): StatusStoreState;
  subscribe(listener: () => void): () => void;
  start(): void;
  stop(): void;
  serverNow(): number;
}

const FILE_PATH: Record<PolledFile, string> = {
  summary: 'summary.json',
  breakglass: 'breakglass.json',
  external: 'external.json',
  incidents: 'incidents.json',
  uptime: 'uptime.json',
};

const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

/** Polls each file on its own interval, pauses while the tab is hidden and backs off on errors. */
export function createStatusStore(source: StatusDataSource): StatusStore {
  let state: StatusStoreState = {
    settled: false,
    summary: null,
    incidentsIndex: null,
    uptime: null,
    breakglass: null,
    external: null,
    clockOffsetMs: 0,
  };
  const listeners = new Set<() => void>();
  const timers = new Map<PolledFile, ReturnType<typeof setTimeout>>();
  const failures = new Map<PolledFile, number>();
  const waiting = new Set<PolledFile>();
  let running = false;
  // Bumped by every start and stop, so a load that began in an earlier run cannot touch state or reschedule.
  let generation = 0;
  let controller: AbortController | null = null;

  const files = (Object.keys(POLL_MS) as PolledFile[]).filter(
    file => source.hosted || (file !== 'breakglass' && file !== 'external')
  );

  const set = (patch: Partial<StatusStoreState>) => {
    state = { ...state, ...patch };
    listeners.forEach(listener => listener());
  };

  const fail = (file: PolledFile) => {
    const count = (failures.get(file) ?? 0) + 1;
    failures.set(file, count);
    if (file === 'summary') {
      set({ settled: true, ...(count >= SUMMARY_FAILURE_LIMIT ? { summary: null } : {}) });
    }
  };

  async function load(file: PolledFile, run: number): Promise<void> {
    const response = await source.fetchFile(FILE_PATH[file], controller?.signal);
    if (run !== generation) return;
    switch (file) {
      case 'summary': {
        const parsed = parseSourceFile('summary', response);
        if (!parsed.ok) return fail(file);
        failures.set(file, 0);
        set({
          settled: true,
          summary: parsed.data,
          ...(response?.serverNow != null ? { clockOffsetMs: response.serverNow - Date.now() } : {}),
        });
        return;
      }
      case 'incidents': {
        const parsed = parseSourceFile('incidents', response);
        if (!parsed.ok) return fail(file);
        failures.set(file, 0);
        return set({ incidentsIndex: parsed.data });
      }
      case 'uptime': {
        const parsed = parseSourceFile('uptime', response);
        if (!parsed.ok) return fail(file);
        failures.set(file, 0);
        return set({ uptime: parsed.data });
      }
      case 'breakglass': {
        const parsed = parseSourceFile('breakglass', response);
        // A missing file is the normal case: nothing has been written.
        if (!parsed.ok) return response?.status === 404 ? set({ breakglass: null }) : fail(file);
        failures.set(file, 0);
        return set({ breakglass: parsed.data });
      }
      case 'external': {
        const parsed = parseSourceFile('external', response);
        if (!parsed.ok) return response?.status === 404 ? set({ external: null }) : fail(file);
        failures.set(file, 0);
        return set({ external: parsed.data });
      }
    }
  }

  function schedule(file: PolledFile, run: number) {
    const steps = Math.min(failures.get(file) ?? 0, MAX_BACKOFF_STEPS);
    timers.set(
      file,
      setTimeout(() => void poll(file, run), POLL_MS[file] * 2 ** steps)
    );
  }

  async function poll(file: PolledFile, run: number) {
    if (run !== generation) return;
    if (isHidden()) {
      waiting.add(file);
      return;
    }
    await load(file, run);
    if (run === generation) schedule(file, run);
  }

  const onVisible = () => {
    if (!running || isHidden()) return;
    for (const file of [...waiting]) {
      waiting.delete(file);
      void poll(file, generation);
    }
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    serverNow: () => Date.now() + state.clockOffsetMs,
    start() {
      if (running) return;
      running = true;
      generation += 1;
      controller = new AbortController();
      document.addEventListener('visibilitychange', onVisible);
      for (const file of files) void poll(file, generation);
    },
    stop() {
      running = false;
      generation += 1;
      controller?.abort();
      controller = null;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      waiting.clear();
      document.removeEventListener('visibilitychange', onVisible);
    },
  };
}

const shared = new WeakMap<StatusDataSource, { store: StatusStore; refs: number }>();

/**
 * One store per data source, kept for the life of the page so navigating between status routes keeps the
 * loaded data. It polls only while something holds it: `retain` starts it and the returned release stops
 * it when the last holder lets go.
 */
export function sharedStatusStore(source: StatusDataSource): { store: StatusStore; retain(): () => void } {
  let entry = shared.get(source);
  if (!entry) {
    entry = { store: createStatusStore(source), refs: 0 };
    shared.set(source, entry);
  }
  const held = entry;
  return {
    store: held.store,
    retain() {
      held.refs += 1;
      if (held.refs === 1) held.store.start();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        held.refs -= 1;
        if (held.refs === 0) held.store.stop();
      };
    },
  };
}
