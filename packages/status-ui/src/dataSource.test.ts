import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createFetchDataSource,
  createStatusStore,
  FETCH_TIMEOUT_MS,
  POLL_MS,
  SUMMARY_FAILURE_LIMIT,
  sharedStatusStore,
  type StatusDataSource,
} from './dataSource';
import {
  NOW,
  external,
  fakeSource,
  incidentsIndex,
  summary,
  uptimeFile,
  okDays,
  breakglass,
} from './__fixtures__/data';

describe('createFetchDataSource', () => {
  const respond = (init: ResponseInit & { body?: string } = {}) =>
    vi.fn(async () => new Response(init.body ?? '{}', { status: init.status ?? 200, headers: init.headers }));

  it('requests no-cache and omits credentials', async () => {
    const fetchImpl = respond();
    await createFetchDataSource({ baseUrl: '/api/status', fetchImpl }).fetchFile('summary.json');
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/status/summary.json',
      expect.objectContaining({ cache: 'no-cache', credentials: 'omit' })
    );
  });

  it('reads server time from Date plus Age, and null from neither', async () => {
    const date = 'Mon, 23 Nov 2026 19:40:07 GMT';
    const both = await createFetchDataSource({
      baseUrl: '/d',
      fetchImpl: respond({ headers: { date, age: '10' } }),
    }).fetchFile('summary.json');
    expect(both?.serverNow).toBe(Date.parse(date) + 10_000);
    const dateOnly = await createFetchDataSource({
      baseUrl: '/d',
      fetchImpl: respond({ headers: { date } }),
    }).fetchFile('summary.json');
    expect(dateOnly?.serverNow).toBe(Date.parse(date));
    const neither = await createFetchDataSource({ baseUrl: '/d', fetchImpl: respond() }).fetchFile('summary.json');
    expect(neither?.serverNow).toBeNull();
  });

  it('returns null on a network failure', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    });
    expect(await createFetchDataSource({ baseUrl: '/d', fetchImpl }).fetchFile('summary.json')).toBeNull();
  });

  it('never requests break-glass or external where there is no status site', async () => {
    const fetchImpl = respond();
    const source = createFetchDataSource({ baseUrl: '/api/status', fetchImpl });
    expect(await source.fetchFile('breakglass.json')).toBeNull();
    expect(await source.fetchFile('external.json')).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    await createFetchDataSource({ baseUrl: '/d', hosted: true, fetchImpl }).fetchFile('breakglass.json');
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('only requests the known file names', async () => {
    const fetchImpl = respond();
    const source = createFetchDataSource({ baseUrl: '/api/status', fetchImpl });
    for (const path of [
      '../secret',
      'incidents/../../x.json',
      'incidents/short.json',
      'archive/20x6.json',
      'other.json',
      '',
    ]) {
      expect(await source.fetchFile(path)).toBeNull();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('maps per-incident and archive files to flat names when asked', () => {
    const flat = createFetchDataSource({ baseUrl: '/api/status', flatNames: true });
    expect(flat.fileUrl('incidents/k3v9q2m7xa.json')).toBe('/api/status/incident-k3v9q2m7xa.json');
    expect(flat.fileUrl('archive/2025.json')).toBe('/api/status/archive-2025.json');
    expect(flat.fileUrl('summary.json')).toBe('/api/status/summary.json');
    expect(createFetchDataSource({ baseUrl: '/data/v1' }).fileUrl('incidents/k3v9q2m7xa.json')).toBe(
      '/data/v1/incidents/k3v9q2m7xa.json'
    );
  });
});

describe('createStatusStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const calls = (fake: ReturnType<typeof fakeSource>, path: string) => fake.calls.filter(call => call === path).length;
  const good = () => ({
    'summary.json': summary(),
    'incidents.json': incidentsIndex(),
    'uptime.json': uptimeFile(okDays()),
  });

  it('loads every file once at start and uses the response clock', async () => {
    const fake = fakeSource(
      { ...good(), 'breakglass.json': breakglass(), 'external.json': external() },
      { hosted: true }
    );
    const store = createStatusStore(fake.source);
    store.start();
    await settle();
    const state = store.getState();
    expect(state.settled).toBe(true);
    expect([state.summary, state.incidentsIndex, state.uptime, state.breakglass, state.external].every(Boolean)).toBe(
      true
    );
    expect(store.serverNow()).toBe(NOW.getTime());
    store.stop();
  });

  it('polls summary every 30 s, external every 60 s and incidents and uptime every 5 min', async () => {
    const fake = fakeSource(
      { ...good(), 'breakglass.json': breakglass(), 'external.json': external() },
      { hosted: true }
    );
    const store = createStatusStore(fake.source);
    store.start();
    await settle();
    await settle(POLL_MS.incidents);
    expect(calls(fake, 'summary.json')).toBe(11);
    expect(calls(fake, 'breakglass.json')).toBe(11);
    expect(calls(fake, 'external.json')).toBe(6);
    expect(calls(fake, 'incidents.json')).toBe(2);
    expect(calls(fake, 'uptime.json')).toBe(2);
    store.stop();
  });

  it('skips break-glass and external where there is no status site', async () => {
    const fake = fakeSource(good());
    const store = createStatusStore(fake.source);
    store.start();
    await settle(POLL_MS.incidents);
    expect(fake.calls).not.toContain('breakglass.json');
    expect(fake.calls).not.toContain('external.json');
    store.stop();
  });

  it('pauses while the tab is hidden and refreshes on return', async () => {
    const fake = fakeSource(good());
    let visibility: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const store = createStatusStore(fake.source);
    store.start();
    await settle();
    const before = calls(fake, 'summary.json');
    visibility = 'hidden';
    await settle(120_000);
    expect(calls(fake, 'summary.json')).toBeLessThanOrEqual(before + 1);
    const hiddenCalls = calls(fake, 'summary.json');
    await settle(120_000);
    expect(calls(fake, 'summary.json')).toBe(hiddenCalls);
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(calls(fake, 'summary.json')).toBeGreaterThan(hiddenCalls);
    store.stop();
    vi.restoreAllMocks();
  });

  it('backs off after errors and recovers', async () => {
    const fake = fakeSource({ ...good(), 'summary.json': { status: 503 } });
    const store = createStatusStore(fake.source);
    store.start();
    await settle();
    expect(calls(fake, 'summary.json')).toBe(1);
    // Each failure doubles the wait: 60 s after the first, 120 s after the second.
    await settle(30_000);
    expect(calls(fake, 'summary.json')).toBe(1);
    await settle(30_000);
    expect(calls(fake, 'summary.json')).toBe(2);
    await settle(60_000);
    expect(calls(fake, 'summary.json')).toBe(2);
    await settle(60_000);
    expect(calls(fake, 'summary.json')).toBe(3);
    fake.set('summary.json', summary());
    await settle(240_000);
    expect(store.getState().summary).not.toBeNull();
    store.stop();
  });

  it('keeps the last good summary through short failures, then reports it unavailable', async () => {
    const fake = fakeSource(good());
    const store = createStatusStore(fake.source);
    store.start();
    await settle();
    expect(store.getState().summary).not.toBeNull();
    fake.set('summary.json', { status: 503 });
    await settle(POLL_MS.summary);
    expect(store.getState().summary).not.toBeNull();
    await settle(POLL_MS.summary * 2);
    await settle(POLL_MS.summary * 4);
    expect(SUMMARY_FAILURE_LIMIT).toBe(3);
    expect(store.getState().summary).toBeNull();
    store.stop();
  });

  it('treats a missing break-glass file as normal and keeps the last good copy through a bad one', async () => {
    const fake = fakeSource({ ...good(), 'external.json': external() }, { hosted: true });
    const store = createStatusStore(fake.source);
    store.start();
    await settle();
    expect(store.getState().breakglass).toBeNull();
    fake.set('breakglass.json', breakglass());
    await settle(POLL_MS.breakglass);
    expect(store.getState().breakglass).not.toBeNull();
    fake.set('breakglass.json', { status: 200, body: 'not json' });
    await settle(POLL_MS.breakglass * 2);
    expect(store.getState().breakglass).not.toBeNull();
    store.stop();
  });

  it('stops polling and ignores late responses after stop', async () => {
    const fake = fakeSource(good());
    const store = createStatusStore(fake.source);
    store.start();
    await settle();
    store.stop();
    const total = fake.calls.length;
    await settle(POLL_MS.incidents);
    expect(fake.calls.length).toBe(total);
  });
});

describe('restarting a store', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  /** A source whose answers are held until the test releases them. */
  function heldSource() {
    const pending: {
      path: string;
      resolve: (value: { status: number; body: string; serverNow: number } | null) => void;
    }[] = [];
    const source: StatusDataSource = {
      hosted: false,
      fileUrl: path => path,
      fetchFile: path => new Promise(resolve => void pending.push({ path, resolve })),
    };
    const answer = (path: string, value: unknown) => {
      for (const entry of pending.filter(item => item.path === path)) {
        entry.resolve({ status: 200, body: JSON.stringify(value), serverNow: NOW.getTime() });
      }
    };
    const count = (path: string) => pending.filter(item => item.path === path).length;
    return { source, answer, count, pending };
  }

  it('lets a load from an earlier run neither record a failure nor start a second loop', async () => {
    const held = heldSource();
    const store = createStatusStore(held.source);
    store.start();
    store.stop();
    store.start();
    // The first run's requests answer late, with data that does not parse.
    for (const entry of held.pending.slice(0, 3)) entry.resolve(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().settled).toBe(false);

    held.answer('summary.json', summary());
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().summary).not.toBeNull();

    const before = held.count('summary.json');
    await vi.advanceTimersByTimeAsync(POLL_MS.summary * 3);
    // One polling loop: one new request per interval, never two.
    expect(held.count('summary.json') - before).toBeLessThanOrEqual(1);
    store.stop();
  });

  it('keeps one loop per file after a stop and start with the first requests still in flight', async () => {
    const fake = fakeSource({
      'summary.json': summary(),
      'incidents.json': incidentsIndex(),
      'uptime.json': uptimeFile(okDays()),
    });
    const store = createStatusStore(fake.source);
    store.start();
    store.stop();
    store.start();
    await vi.advanceTimersByTimeAsync(POLL_MS.summary * 4 + 1);
    const summaries = fake.calls.filter(call => call === 'summary.json').length;
    // Two starts, then one request per 30 s interval for four intervals.
    expect(summaries).toBeLessThanOrEqual(2 + 4);
    store.stop();
  });
});

describe('sharedStatusStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it('returns the same store for the same source', () => {
    const fake = fakeSource({});
    expect(sharedStatusStore(fake.source).store).toBe(sharedStatusStore(fake.source).store);
  });

  it('keeps the loaded summary and one polling loop when one holder leaves and another arrives', async () => {
    const fake = fakeSource({
      'summary.json': summary(),
      'incidents.json': incidentsIndex(),
      'uptime.json': uptimeFile(okDays()),
    });
    const first = sharedStatusStore(fake.source);
    const releaseFirst = first.retain();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.store.getState().summary).not.toBeNull();

    releaseFirst();
    const second = sharedStatusStore(fake.source);
    const releaseSecond = second.retain();
    expect(second.store.getState().summary).not.toBeNull();
    expect(second.store.getState().settled).toBe(true);

    const before = fake.calls.filter(call => call === 'summary.json').length;
    await vi.advanceTimersByTimeAsync(POLL_MS.summary * 3 + 1);
    const polled = fake.calls.filter(call => call === 'summary.json').length - before;
    // The restart fetches once, then one request per interval.
    expect(polled).toBeLessThanOrEqual(1 + 3);
    releaseSecond();
  });

  it('stops polling when the last holder releases, and ignores a second release', async () => {
    const fake = fakeSource({ 'summary.json': summary() });
    const a = sharedStatusStore(fake.source);
    const releaseA = a.retain();
    const releaseB = a.retain();
    await vi.advanceTimersByTimeAsync(0);
    releaseA();
    releaseA();
    const during = fake.calls.length;
    await vi.advanceTimersByTimeAsync(POLL_MS.summary + 1);
    expect(fake.calls.length).toBeGreaterThan(during);
    releaseB();
    const after = fake.calls.length;
    await vi.advanceTimersByTimeAsync(POLL_MS.incidents * 2);
    expect(fake.calls.length).toBe(after);
  });
});

describe('fetch timeout', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const hangingFetch = () =>
    vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    ) as unknown as typeof fetch;

  it('gives up on a request after 10 seconds and answers null', async () => {
    const source = createFetchDataSource({ baseUrl: '/d', fetchImpl: hangingFetch() });
    const result = source.fetchFile('summary.json');
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS - 1);
    let settled = false;
    void result.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBeNull();
  });

  it('still follows the caller signal', async () => {
    const source = createFetchDataSource({ baseUrl: '/d', fetchImpl: hangingFetch() });
    const controller = new AbortController();
    const result = source.fetchFile('summary.json', controller.signal);
    controller.abort();
    expect(await result).toBeNull();
  });

  it('counts a timed out summary request as a failed poll and keeps polling', async () => {
    vi.setSystemTime(NOW);
    const fetchImpl = hangingFetch();
    const store = createStatusStore(createFetchDataSource({ baseUrl: '/d', fetchImpl }));
    store.start();
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS);
    expect(store.getState().settled).toBe(true);
    expect(store.getState().summary).toBeNull();
    const first = vi.mocked(fetchImpl).mock.calls.length;
    await vi.advanceTimersByTimeAsync(POLL_MS.summary * 2 + FETCH_TIMEOUT_MS);
    expect(vi.mocked(fetchImpl).mock.calls.length).toBeGreaterThan(first);
    store.stop();
  });
});
