import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AxiosError, type AxiosAdapter, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { api } from '@client/app/contexts/apiClient';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { listenForSiblingRefresh, refreshSession, resetRefreshCoordinator } from './refreshCoordinator';

const ok = (config: InternalAxiosRequestConfig, data: unknown): AxiosResponse =>
  ({ data, status: 200, statusText: 'OK', headers: {}, config }) as AxiosResponse;

const make401 = (config: InternalAxiosRequestConfig): AxiosError =>
  new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, {}, {
    status: 401,
    statusText: 'Unauthorized',
    data: {},
    headers: {},
    config,
  } as AxiosResponse);

/** An unsigned JWT carrying a `sid` claim. Adoption binds to that claim, so the coordinator's
 *  fixtures have to be token-shaped rather than opaque strings. */
const token = (sid: string, label: string) =>
  `${btoa(JSON.stringify({ alg: 'none' }))}.${btoa(JSON.stringify({ sid, label }))}.sig`;

const SID = 'session-1';

/** Minimal Web Locks stand-in: jsdom ships none, and the queueing behaviour is the whole point. */
const installLockManager = () => {
  const queues = new Map<string, Promise<unknown>>();
  const request = vi.fn(async (name: string, callback: () => Promise<unknown>) => {
    const prior = queues.get(name) ?? Promise.resolve();
    const run = prior.then(callback, callback);
    // Keep the chain alive even when a holder rejects, mirroring a real lock release.
    queues.set(
      name,
      run.then(
        () => undefined,
        () => undefined
      )
    );
    return run;
  });
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  return request;
};

describe('refreshCoordinator', () => {
  let realAdapter: AxiosAdapter | undefined;

  beforeEach(() => {
    resetRefreshCoordinator();
    useAccessToken.setState({
      accessToken: token(SID, 'stale'),
      expired: false,
      mfaPending: false,
      hasSession: true,
    });
    realAdapter = api.defaults.adapter as AxiosAdapter | undefined;
  });

  afterEach(() => {
    api.defaults.adapter = realAdapter;
    Reflect.deleteProperty(navigator, 'locks');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('collapses a burst of concurrent callers into a single exchange', async () => {
    let calls = 0;
    api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
      calls += 1;
      return ok(config, { accessToken: token(SID, 'fresh') });
    }) as AxiosAdapter;

    const results = await Promise.all([refreshSession(), refreshSession(), refreshSession()]);

    expect(calls).toBe(1);
    expect(results.every(r => r.accessToken === token(SID, 'fresh'))).toBe(true);
    expect(useAccessToken.getState().accessToken).toBe(token(SID, 'fresh'));
  });

  /**
   * Two tabs, not two calls: each tab has its own in-tab guard, so resetting between the two
   * `refreshSession()` calls is what makes them independent flights. Both are started before
   * either resolves, so both capture the same stale baseline - the real shape of N tabs waking on
   * a shared exp claim.
   */
  const twoTabs = async () => {
    const first = refreshSession();
    resetRefreshCoordinator();
    const second = refreshSession();
    return { first: await first, second: await second };
  };

  it('serializes through the cross-tab lock so two tabs never exchange at once', async () => {
    const request = installLockManager();
    let inFlight = 0;
    let overlapped = false;
    api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
      inFlight += 1;
      if (inFlight > 1) overlapped = true;
      await Promise.resolve();
      inFlight -= 1;
      return ok(config, { accessToken: token(SID, 'fresh') });
    }) as AxiosAdapter;

    await twoTabs();

    expect(overlapped).toBe(false);
    expect(request).toHaveBeenCalledWith('b4m.auth.refresh', expect.any(Function));
  });

  it('adopts the token that landed while it waited for the lock instead of exchanging again', async () => {
    installLockManager();
    let calls = 0;
    api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
      calls += 1;
      return ok(config, { accessToken: token(SID, `fresh-${calls}`) });
    }) as AxiosAdapter;

    const { second } = await twoTabs();

    // The queued tab found the token already replaced and took it, rather than spending a second
    // rotation of the one shared cookie.
    expect(calls).toBe(1);
    expect(second.accessToken).toBe(token(SID, 'fresh-1'));
  });

  it('rejects with the axios error so callers can tell a rejected credential from an outage', async () => {
    api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
      throw make401(config);
    }) as AxiosAdapter;

    await expect(refreshSession()).rejects.toMatchObject({ response: { status: 401 } });
    // A failed exchange must not leave the guard latched, or every later refresh returns the
    // same rejection forever.
    api.defaults.adapter = (async (config: InternalAxiosRequestConfig) =>
      ok(config, { accessToken: token(SID, 'fresh') })) as AxiosAdapter;
    await expect(refreshSession()).resolves.toMatchObject({ accessToken: token(SID, 'fresh') });
  });

  describe('rate-limited refresh endpoint', () => {
    const make429 = (config: InternalAxiosRequestConfig, retryAfterSeconds?: number): AxiosError =>
      new AxiosError('Too Many Requests', 'ERR_BAD_REQUEST', config, {}, {
        status: 429,
        statusText: 'Too Many Requests',
        data: {},
        headers: retryAfterSeconds === undefined ? {} : { 'retry-after': String(retryAfterSeconds) },
        config,
      } as AxiosResponse);

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('waits out a 429 inside the one flight, so every waiting caller gets the token', async () => {
      let calls = 0;
      api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
        calls += 1;
        if (calls === 1) throw make429(config, 1);
        return ok(config, { accessToken: token(SID, 'fresh') });
      }) as AxiosAdapter;

      const first = refreshSession();
      const second = refreshSession();
      await vi.advanceTimersByTimeAsync(0);
      const late = refreshSession();
      await vi.advanceTimersByTimeAsync(5_000);

      const results = await Promise.all([first, second, late]);
      expect(calls).toBe(2);
      expect(results.every(r => r.accessToken === token(SID, 'fresh'))).toBe(true);
    });

    it('does not start a fresh exchange for a caller arriving right after a rate-limited flight gave up', async () => {
      let calls = 0;
      api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
        calls += 1;
        throw make429(config, 2);
      }) as AxiosAdapter;

      const failed = refreshSession().catch(error => error);
      await vi.runAllTimersAsync();
      await expect(failed).resolves.toMatchObject({ response: { status: 429 } });
      const callsAfterFlight = calls;

      const stragglers = [refreshSession(), refreshSession(), refreshSession()].map(p => p.catch(error => error));
      await vi.advanceTimersByTimeAsync(0);

      await expect(Promise.all(stragglers)).resolves.toEqual(
        expect.arrayContaining([expect.objectContaining({ response: expect.objectContaining({ status: 429 }) })])
      );
      expect(calls).toBe(callsAfterFlight);
    });

    it('lets a caller exchange again once the cooldown has lapsed', async () => {
      let calls = 0;
      let limited = true;
      api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
        calls += 1;
        if (limited) throw make429(config, 2);
        return ok(config, { accessToken: token(SID, 'fresh') });
      }) as AxiosAdapter;

      const failed = refreshSession().catch(error => error);
      await vi.runAllTimersAsync();
      await failed;
      const callsAfterFlight = calls;

      limited = false;
      await vi.advanceTimersByTimeAsync(2_000);

      await expect(refreshSession()).resolves.toMatchObject({ accessToken: token(SID, 'fresh') });
      expect(calls).toBe(callsAfterFlight + 1);
    });

    it('caps an oversized Retry-After so queued callers are not parked behind it', async () => {
      let calls = 0;
      api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
        calls += 1;
        if (calls === 1) throw make429(config, 3_600);
        return ok(config, { accessToken: token(SID, 'fresh') });
      }) as AxiosAdapter;

      const pending = refreshSession();
      await vi.advanceTimersByTimeAsync(5_000);

      await expect(pending).resolves.toMatchObject({ accessToken: token(SID, 'fresh') });
      expect(calls).toBe(2);
    });
  });

  describe('sibling-tab adoption', () => {
    it('restores the parked admin when the server reports impersonation expiry', async () => {
      const replace = vi.fn();
      const originalLocation = window.location;
      Object.defineProperty(window, 'location', { configurable: true, value: { ...originalLocation, replace } });
      const restore = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ accessToken: token('admin', 'restored'), impersonating: false }),
      });
      vi.stubGlobal('fetch', restore);
      api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
        const error = make401(config);
        error.response!.data = { code: 'impersonation_return_required' };
        throw error;
      }) as AxiosAdapter;
      try {
        await expect(refreshSession()).resolves.toMatchObject({ impersonating: false });
        expect(restore).toHaveBeenCalledWith(
          '/api/auth/returnToAdmin',
          expect.objectContaining({ method: 'POST', credentials: 'same-origin' })
        );
        expect(replace).toHaveBeenCalledWith('/new');
        expect(useAccessToken.getState().impersonating).toBe(false);
      } finally {
        Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
      }
    });

    it('preserves the original auth error when admin recovery is unavailable', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
      api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
        const error = make401(config);
        error.response!.data = { code: 'impersonation_return_required' };
        throw error;
      }) as AxiosAdapter;
      await expect(refreshSession()).rejects.toMatchObject({
        response: { status: 401, data: { code: 'impersonation_return_required' } },
      });
    });

    const openChannels: BroadcastChannel[] = [];

    afterEach(() => {
      openChannels.forEach(c => c.close());
      openChannels.length = 0;
    });

    /**
     * Post as another tab would, and return only once the coordinator has actually seen it.
     *
     * A fixed `setTimeout(0)` is not a delivery barrier. BroadcastChannel dispatch is a queued
     * task, so on a loaded runner the coordinator's listener can run after that tick and the
     * assertion then reads pre-delivery state - which is how this raced in CI. The probe channel
     * is opened after the coordinator's (`listenForSiblingRefresh` runs first in every test
     * here), and a post is delivered to channels in creation order, so the probe receiving the
     * message proves the coordinator's listener has already run.
     *
     * That barrier matters just as much to the two "ignores ..." cases below: they assert the
     * token is UNCHANGED, so without proof of delivery they would also pass when the message
     * never arrived at all, and would stop pinning the guard they exist for.
     */
    const broadcastFromSibling = async (payload: unknown) => {
      const sibling = new BroadcastChannel('b4m.auth');
      const probe = new BroadcastChannel('b4m.auth');
      openChannels.push(sibling, probe);
      const delivered = new Promise<void>(resolve =>
        probe.addEventListener('message', () => resolve(), { once: true })
      );
      sibling.postMessage(payload);
      await delivered;
    };

    const fromSibling = token(SID, 'from-sibling');

    it("takes a sibling's freshly minted token without a round trip of its own", async () => {
      const stop = listenForSiblingRefresh();
      api.defaults.adapter = (() => {
        throw new Error('must not exchange - the token was handed to us');
      }) as unknown as AxiosAdapter;

      await broadcastFromSibling({ type: 'refreshed', sid: SID, accessToken: fromSibling, impersonating: false });

      expect(useAccessToken.getState().accessToken).toBe(fromSibling);
      stop();
    });

    it.each([
      ['mid-MFA', { mfaPending: true, expired: false }],
      ['already torn down', { mfaPending: false, expired: true }],
    ])('ignores a broadcast while %s, so a shed session is never resurrected', async (_label, state) => {
      const stop = listenForSiblingRefresh();
      // Deliberately keeps a real held token for the SAME session. With accessToken: null the sid
      // check short-circuits first and this case passes even with the mfaPending/expired guard
      // deleted - so the property it exists to pin would not actually be pinned.
      const held = token(SID, 'held');
      useAccessToken.setState({ accessToken: held, ...state });

      await broadcastFromSibling({ type: 'refreshed', sid: SID, accessToken: fromSibling, impersonating: false });

      expect(useAccessToken.getState().accessToken).toBe(held);
      stop();
    });

    it('ignores a broadcast naming a DIFFERENT session', async () => {
      // A BroadcastChannel is same-origin but not same-author, so anything on the page can post to
      // it. Binding adoption to the sid this tab already holds stops that being a cheap way to swap
      // a tab onto an attacker-chosen session.
      const stop = listenForSiblingRefresh();
      const held = useAccessToken.getState().accessToken;

      await broadcastFromSibling({
        type: 'refreshed',
        sid: 'someone-elses-session',
        accessToken: token('someone-elses-session', 'evil'),
        impersonating: false,
      });

      expect(useAccessToken.getState().accessToken).toBe(held);
      stop();
    });
  });

  it('migrates a pre-cookie session by sending its localStorage token once', async () => {
    localStorage.setItem(
      'access-token-storage',
      JSON.stringify({ state: { refreshToken: 'legacy-token' }, version: 0 })
    );
    // The store lifts the legacy token out during rehydration (migrate), so re-import state.
    useAccessToken.persist.rehydrate();

    const bodies: unknown[] = [];
    api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
      bodies.push(JSON.parse(String(config.data ?? '{}')));
      return ok(config, { accessToken: token(SID, 'fresh') });
    }) as AxiosAdapter;

    await refreshSession();
    resetRefreshCoordinator();
    useAccessToken.setState({ accessToken: 'stale-again' }); // force a real second exchange
    await refreshSession();

    expect(bodies[0]).toMatchObject({ token: 'legacy-token', cookie: true });
    // Single-use: a second exchange must not replay a token the first one already migrated.
    expect(bodies[1]).toEqual({});
    localStorage.clear();
  });
});
