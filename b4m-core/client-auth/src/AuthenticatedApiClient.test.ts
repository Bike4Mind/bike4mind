import {
  AxiosError,
  CanceledError,
  type AxiosAdapter,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import {
  AuthenticatedApiClient,
  SessionRevokedError,
  type AuthenticatedApiClientOptions,
} from './AuthenticatedApiClient';
import type { RefreshTokenResponse } from './DeviceFlowClient';
import type { AuthTokens, TokenStore } from './tokens';

const silentLogger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

const MESSAGES = { refreshFailed: 'Session expired.', stillUnauthorized: 'Session invalid.' };

function tokens(overrides: Partial<AuthTokens> = {}): AuthTokens {
  return {
    accessToken: 'access-0',
    refreshToken: 'refresh-0',
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
    userId: 'user-1',
    ...overrides,
  };
}

/** A store whose durable copy can be rewritten behind its cache, as another process would. */
function memoryStore(initial: AuthTokens | null) {
  let durable = initial;
  let cached = initial;
  const store = {
    getAuthTokens: vi.fn(async () => cached),
    reloadAuthTokens: vi.fn(async () => {
      cached = durable;
      return durable;
    }),
    setAuthTokens: vi.fn(async (next: AuthTokens, expectedRefreshToken?: string) => {
      if (expectedRefreshToken !== undefined && durable?.refreshToken !== expectedRefreshToken) return false;
      durable = next;
      cached = next;
      return true;
    }),
    clearAuthTokens: vi.fn(async (expectedRefreshToken?: string) => {
      if (expectedRefreshToken !== undefined && durable?.refreshToken !== expectedRefreshToken) return false;
      durable = null;
      cached = null;
      return true;
    }),
    isAuthenticated: vi.fn(async () => cached !== null),
  } satisfies TokenStore;
  return {
    store,
    durable: () => durable,
    /** Another process writing the shared storage; this process's cache does not see it. */
    writeBehind(next: AuthTokens | null) {
      durable = next;
    },
  };
}

function httpError(status: number, config: InternalAxiosRequestConfig = {} as InternalAxiosRequestConfig) {
  return new AxiosError(`HTTP ${status}`, 'ERR_BAD_RESPONSE', config, {}, {
    status,
    statusText: String(status),
    data: {},
    headers: {},
    config,
  } as AxiosResponse);
}

function grant(index: number, rotate = true): RefreshTokenResponse {
  return {
    access_token: `access-${index}`,
    refresh_token: rotate ? `refresh-${index}` : undefined,
    token_type: 'Bearer',
    expires_in: 1800,
  } as RefreshTokenResponse;
}

function build(
  store: TokenStore,
  refreshToken: ReturnType<typeof vi.fn>,
  onTokensCleared = vi.fn(),
  options: Partial<AuthenticatedApiClientOptions> = {}
) {
  const client = new AuthenticatedApiClient({
    baseUrl: 'https://b4m.example.com',
    tokenStore: store,
    oauthClient: { refreshToken },
    logger: silentLogger,
    reauthMessages: MESSAGES,
    onTokensCleared,
    ...options,
  });
  // The API accepts only `access-1`; anything else is a 401.
  client.getAxiosInstance().defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
    if (config.headers.Authorization === 'Bearer access-1') {
      return { data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config } as AxiosResponse;
    }
    throw httpError(401, config);
  }) as AxiosAdapter;
  return { client, onTokensCleared };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('Expected a rejection');
}

describe('AuthenticatedApiClient refresh failures', () => {
  it.each([
    ['a 503', httpError(503)],
    ['a 429', httpError(429)],
    ['a timeout', new AxiosError('timeout of 30000ms exceeded', 'ECONNABORTED')],
    ['a network error', new AxiosError('Network Error', 'ERR_NETWORK')],
  ])('keeps the stored tokens when the refresh fails with %s', async (_label, failure) => {
    const stored = tokens();
    const { store, durable } = memoryStore(stored);
    const { client, onTokensCleared } = build(store, vi.fn().mockRejectedValue(failure));

    const err = await rejection(client.get('/api/identify'));

    expect(err).not.toBeInstanceOf(SessionRevokedError);
    expect(err.message).toBe(MESSAGES.refreshFailed);
    expect(store.clearAuthTokens).not.toHaveBeenCalled();
    expect(onTokensCleared).not.toHaveBeenCalled();
    expect(durable()).toEqual(stored);
  });

  it.each([400, 401])('clears the tokens and reports why when the refresh endpoint answers %i', async status => {
    const { store, durable } = memoryStore(tokens());
    const { client, onTokensCleared } = build(store, vi.fn().mockRejectedValue(httpError(status)));

    const err = await rejection(client.get('/api/identify'));

    expect(err).toBeInstanceOf(SessionRevokedError);
    expect(durable()).toBeNull();
    expect(onTokensCleared).toHaveBeenCalledWith(expect.stringContaining(`HTTP ${status}`));
  });

  it('clears only the rejected refresh token, so the store can keep a newer one saved meanwhile', async () => {
    const stored = tokens();
    const { store } = memoryStore(stored);
    const { client } = build(store, vi.fn().mockRejectedValue(httpError(401)));

    await rejection(client.get('/api/identify'));

    expect(store.clearAuthTokens).toHaveBeenCalledWith(stored.refreshToken);
  });

  it('keeps a sign-in saved between the re-read and the clear, without reporting a clear', async () => {
    const memory = memoryStore(tokens());
    const newer = tokens({ accessToken: 'access-9', refreshToken: 'refresh-9' });
    const reload = memory.store.reloadAuthTokens.getMockImplementation()!;
    let reads = 0;
    memory.store.reloadAuthTokens.mockImplementation(async () => {
      const read = await reload();
      // The second read is the one after the rejection; another process signs in right after it.
      if (++reads === 2) memory.writeBehind(newer);
      return read;
    });
    const { client, onTokensCleared } = build(memory.store, vi.fn().mockRejectedValue(httpError(401)));

    await expect(client.refreshSession()).resolves.toEqual(newer);
    expect(memory.durable()).toEqual(newer);
    expect(onTokensCleared).not.toHaveBeenCalled();
  });

  it('does not save the rotated tokens over a logout that landed after the post-exchange check', async () => {
    const memory = memoryStore(tokens());
    const reload = memory.store.reloadAuthTokens.getMockImplementation()!;
    let reads = 0;
    memory.store.reloadAuthTokens.mockImplementation(async () => {
      const read = await reload();
      if (++reads === 2) memory.writeBehind(null);
      return read;
    });
    const { client } = build(memory.store, vi.fn().mockResolvedValue(grant(1)));

    await expect(client.refreshSession()).rejects.toThrow(MESSAGES.notLoggedIn);
    expect(memory.durable()).toBeNull();
  });

  it('words a rejected refresh and one that could not complete apart when the host says how', async () => {
    const reauthMessages = { ...MESSAGES, refreshUnavailable: 'Could not reach the server.' };
    const rejected = build(memoryStore(tokens()).store, vi.fn().mockRejectedValue(httpError(401)), vi.fn(), {
      reauthMessages,
    });
    const unreachable = build(memoryStore(tokens()).store, vi.fn().mockRejectedValue(httpError(503)), vi.fn(), {
      reauthMessages,
    });

    const revoked = await rejection(rejected.client.get('/api/identify'));
    const transient = await rejection(unreachable.client.get('/api/identify'));

    expect(revoked).toBeInstanceOf(SessionRevokedError);
    expect(revoked.message).toBe(MESSAGES.refreshFailed);
    expect(transient).not.toBeInstanceOf(SessionRevokedError);
    expect(transient.message).toBe('Could not reach the server.');
  });

  it('does not clear a token that another process rotated in while the rejected exchange was in flight', async () => {
    const memory = memoryStore(tokens());
    const newer = tokens({ accessToken: 'access-9', refreshToken: 'refresh-9' });
    const refreshToken = vi.fn(async () => {
      memory.writeBehind(newer);
      throw httpError(401);
    });
    const { client, onTokensCleared } = build(memory.store, refreshToken);

    await expect(client.refreshSession()).resolves.toEqual(newer);
    expect(memory.durable()).toEqual(newer);
    expect(onTokensCleared).not.toHaveBeenCalled();
  });

  it('keeps the tokens when a request still 401s after a successful refresh', async () => {
    const { store, durable } = memoryStore(tokens());
    const { client, onTokensCleared } = build(store, vi.fn().mockResolvedValue(grant(2)));

    const err = await rejection(client.get('/api/identify'));

    expect(err).toBeInstanceOf(SessionRevokedError);
    expect(err.message).toBe(MESSAGES.stillUnauthorized);
    expect(durable()?.refreshToken).toBe('refresh-2');
    expect(onTokensCleared).not.toHaveBeenCalled();
  });
});

describe('AuthenticatedApiClient single-flight refresh', () => {
  it('makes one refresh exchange for a burst of concurrent 401s', async () => {
    const { store } = memoryStore(tokens());
    let release: (value: RefreshTokenResponse) => void = () => {};
    const refreshToken = vi.fn(() => new Promise<RefreshTokenResponse>(resolve => (release = resolve)));
    const { client } = build(store, refreshToken);

    const calls = [client.get('/a'), client.get('/b'), client.get('/c')];
    await vi.waitFor(() => expect(refreshToken).toHaveBeenCalled());
    release(grant(1));

    await expect(Promise.all(calls)).resolves.toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(refreshToken).toHaveBeenCalledTimes(1);
  });

  it('shares one exchange between a host-driven refresh and a 401', async () => {
    const { store } = memoryStore(tokens());
    let release: (value: RefreshTokenResponse) => void = () => {};
    const refreshToken = vi.fn(() => new Promise<RefreshTokenResponse>(resolve => (release = resolve)));
    const { client } = build(store, refreshToken);

    const proactive = client.refreshSession('access-0');
    const request = client.get('/a');
    await vi.waitFor(() => expect(refreshToken).toHaveBeenCalled());
    release(grant(1));

    await expect(proactive).resolves.toMatchObject({ accessToken: 'access-1' });
    await expect(request).resolves.toEqual({ ok: true });
    expect(refreshToken).toHaveBeenCalledTimes(1);
  });

  it('exchanges again on a later refresh once the previous one has settled', async () => {
    const { store } = memoryStore(tokens());
    const refreshToken = vi.fn().mockResolvedValueOnce(grant(1)).mockResolvedValueOnce(grant(2));
    const { client } = build(store, refreshToken);

    await expect(client.refreshSession()).resolves.toMatchObject({ accessToken: 'access-1' });
    await expect(client.refreshSession()).resolves.toMatchObject({ accessToken: 'access-2' });
    expect(refreshToken).toHaveBeenCalledTimes(2);
  });

  it('retries a 401 that lands just after a refresh with the stored token, without another exchange', async () => {
    const { store } = memoryStore(
      tokens({ accessToken: 'access-1', expiresAt: new Date(Date.now() + 60_000).toISOString() })
    );
    // The request goes out with the token the store held when it was built; by the time the 401
    // comes back the store holds access-1, as it would after a concurrent refresh replaced it.
    store.getAuthTokens.mockResolvedValueOnce(tokens({ accessToken: 'access-0' }));
    const refreshToken = vi.fn();
    const { client } = build(store, refreshToken);
    const seen: Array<string | undefined> = [];
    const adapter = client.getAxiosInstance().defaults.adapter as AxiosAdapter;
    client.getAxiosInstance().defaults.adapter = (async config => {
      seen.push(config.headers.Authorization as string | undefined);
      return adapter(config);
    }) as AxiosAdapter;

    await expect(client.get('/a')).resolves.toEqual({ ok: true });
    expect(seen).toEqual(['Bearer access-0', 'Bearer access-1']);
    expect(refreshToken).not.toHaveBeenCalled();
  });
});

describe('AuthenticatedApiClient refresh write-back', () => {
  it('never writes back the refresh token it presented when a newer one was stored meanwhile', async () => {
    const memory = memoryStore(tokens());
    const newer = tokens({ accessToken: 'access-7', refreshToken: 'refresh-7' });
    // The server coalesced this exchange onto a sibling's rotation, so it carries no new
    // refresh token - the case that used to fall back to the stale presented one.
    const refreshToken = vi.fn(async () => {
      memory.writeBehind(newer);
      return grant(1, false);
    });
    const { client } = build(memory.store, refreshToken);

    await expect(client.refreshSession()).resolves.toEqual(newer);
    expect(memory.store.setAuthTokens).not.toHaveBeenCalled();
    expect(memory.durable()).toEqual(newer);
  });

  it('does not resurrect tokens that were cleared during the exchange', async () => {
    const memory = memoryStore(tokens());
    const refreshToken = vi.fn(async () => {
      memory.writeBehind(null);
      return grant(1);
    });
    const { client } = build(memory.store, refreshToken);

    await expect(client.refreshSession()).rejects.toThrow();
    expect(memory.durable()).toBeNull();
  });

  it('keeps the presented refresh token when the server does not rotate it', async () => {
    const memory = memoryStore(tokens());
    const { client } = build(memory.store, vi.fn().mockResolvedValue(grant(1, false)));

    await client.refreshSession();

    expect(memory.durable()).toMatchObject({ accessToken: 'access-1', refreshToken: 'refresh-0' });
  });
});

describe('AuthenticatedApiClient cross-process refresh', () => {
  it('presents the refresh token in storage, not the cached one another process already rotated', async () => {
    const memory = memoryStore(tokens());
    memory.writeBehind(tokens({ accessToken: 'access-5', refreshToken: 'refresh-5' }));
    const refreshToken = vi.fn().mockResolvedValue(grant(6));
    const { client } = build(memory.store, refreshToken);

    await client.refreshSession();

    expect(refreshToken).toHaveBeenCalledWith('refresh-5');
    expect(memory.durable()).toMatchObject({ refreshToken: 'refresh-6' });
  });

  it('adopts a still-valid token another process refreshed instead of exchanging again', async () => {
    const memory = memoryStore(tokens());
    const sibling = tokens({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
    });
    memory.writeBehind(sibling);
    const refreshToken = vi.fn();
    const { client } = build(memory.store, refreshToken);

    await expect(client.get('/a')).resolves.toEqual({ ok: true });
    expect(refreshToken).not.toHaveBeenCalled();
    expect(memory.store.reloadAuthTokens).toHaveBeenCalled();
  });

  function lockedStore(memory: ReturnType<typeof memoryStore>, whileWaiting: () => void = () => {}) {
    const lock = { held: false };
    const store: TokenStore = {
      ...memory.store,
      async withRefreshLock<T>(work: () => Promise<T>): Promise<T> {
        whileWaiting();
        lock.held = true;
        try {
          return await work();
        } finally {
          lock.held = false;
        }
      },
    };
    return { store, lock };
  }

  it('exchanges and saves while holding the store refresh lock', async () => {
    const memory = memoryStore(tokens());
    const { store, lock } = lockedStore(memory);
    const heldDuring: boolean[] = [];
    memory.store.setAuthTokens.mockImplementationOnce(async (next: AuthTokens) => {
      heldDuring.push(lock.held);
      memory.writeBehind(next);
    });
    const refreshToken = vi.fn(async () => {
      heldDuring.push(lock.held);
      return grant(1);
    });

    await build(store, refreshToken).client.refreshSession();

    expect(heldDuring).toEqual([true, true]);
  });

  it('adopts the tokens the previous lock holder rotated in instead of exchanging', async () => {
    const memory = memoryStore(tokens());
    const rotated = tokens({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
    });
    const { store } = lockedStore(memory, () => memory.writeBehind(rotated));
    const refreshToken = vi.fn().mockResolvedValue(grant(2));

    expect(await build(store, refreshToken).client.refreshSession()).toEqual(rotated);
    expect(refreshToken).not.toHaveBeenCalled();
  });
});

describe('AuthenticatedApiClient refreshUnexpiredOn401', () => {
  const unexpired = (overrides: Partial<AuthTokens> = {}) =>
    tokens({ expiresAt: new Date(Date.now() + 600_000).toISOString(), ...overrides });

  it('leaves a 401 on an unexpired token alone by default', async () => {
    const { store } = memoryStore(unexpired());
    const refreshToken = vi.fn().mockResolvedValue(grant(1));
    const { client } = build(store, refreshToken);

    const err = await rejection(client.get('/a'));

    expect(err).toBeInstanceOf(AxiosError);
    expect(refreshToken).not.toHaveBeenCalled();
  });

  it('refreshes and retries once when the server refuses a token still inside its lifetime', async () => {
    const { store, durable } = memoryStore(unexpired());
    const refreshToken = vi.fn().mockResolvedValue(grant(1));
    const { client } = build(store, refreshToken, vi.fn(), { refreshUnexpiredOn401: true });

    await expect(client.get('/a')).resolves.toEqual({ ok: true });
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(durable()?.accessToken).toBe('access-1');
  });

  it('shares one refresh between concurrent 401s on an unexpired token', async () => {
    const { store } = memoryStore(unexpired());
    let release: (value: RefreshTokenResponse) => void = () => {};
    const refreshToken = vi.fn(() => new Promise<RefreshTokenResponse>(resolve => (release = resolve)));
    const { client } = build(store, refreshToken, vi.fn(), { refreshUnexpiredOn401: true });

    const calls = [client.get('/a'), client.get('/b'), client.get('/c')];
    await vi.waitFor(() => expect(refreshToken).toHaveBeenCalled());
    release(grant(1));

    await expect(Promise.all(calls)).resolves.toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(refreshToken).toHaveBeenCalledTimes(1);
  });

  it('adopts a token another process rotated into storage instead of exchanging', async () => {
    const memory = memoryStore(unexpired());
    memory.writeBehind(unexpired({ accessToken: 'access-1', refreshToken: 'refresh-1' }));
    const refreshToken = vi.fn();
    const { client } = build(memory.store, refreshToken, vi.fn(), { refreshUnexpiredOn401: true });

    await expect(client.get('/a')).resolves.toEqual({ ok: true });
    expect(refreshToken).not.toHaveBeenCalled();
  });

  it('reports a request that is still refused after the refresh', async () => {
    const { store, durable } = memoryStore(unexpired());
    const onStillUnauthorized = vi.fn();
    const { client, onTokensCleared } = build(store, vi.fn().mockResolvedValue(grant(2)), vi.fn(), {
      refreshUnexpiredOn401: true,
      onStillUnauthorized,
    });

    const err = await rejection(client.get('/a'));

    expect(err).toBeInstanceOf(SessionRevokedError);
    expect(onStillUnauthorized).toHaveBeenCalledTimes(1);
    expect(onTokensCleared).not.toHaveBeenCalled();
    expect(durable()?.refreshToken).toBe('refresh-2');
  });
});

describe('AuthenticatedApiClient streamed 401 bodies', () => {
  it('buffers a streamed 401 body so isPassThrough401 and the caller can both read it', async () => {
    const { store } = memoryStore(tokens());
    const refreshToken = vi.fn();
    const isPassThrough401 = vi.fn((data: unknown) => typeof data === 'string' && data.includes('provider_rejected'));
    const { client } = build(store, refreshToken, vi.fn(), { isPassThrough401 });
    client.getAxiosInstance().defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
      throw new AxiosError('HTTP 401', 'ERR_BAD_REQUEST', config, {}, {
        status: 401,
        statusText: '401',
        data: Readable.from([Buffer.from('{"errorCode":"provider_rejected"}')]),
        headers: {},
        config,
      } as AxiosResponse);
    }) as AxiosAdapter;

    const err = (await rejection(client.get('/a', { responseType: 'stream' }))) as AxiosError;

    expect(refreshToken).not.toHaveBeenCalled();
    expect(err.response?.data).toBe('{"errorCode":"provider_rejected"}');
  });
});

describe('onRequestFailed', () => {
  const failing =
    (...outcomes: Array<number | Error>): AxiosAdapter =>
    async config => {
      const outcome = outcomes.length > 1 ? outcomes.shift()! : outcomes[0];
      if (outcome === 200) {
        return { data: {}, status: 200, statusText: 'OK', headers: {}, config } as AxiosResponse;
      }
      if (typeof outcome !== 'number') throw outcome;
      const error = httpError(outcome, config);
      error.response!.headers = { 'x-request-id': 'req-9' };
      throw error;
    };

  function hooked(adapter: AxiosAdapter, options: Partial<AuthenticatedApiClientOptions> = {}) {
    const onRequestFailed = vi.fn();
    const client = new AuthenticatedApiClient({
      baseUrl: 'https://b4m.example.com',
      tokenStore: memoryStore(tokens()).store,
      oauthClient: { refreshToken: vi.fn(async () => grant(1)) },
      logger: silentLogger,
      reauthMessages: MESSAGES,
      onRequestFailed,
      ...options,
    });
    client.getAxiosInstance().defaults.adapter = adapter;
    return { client, onRequestFailed };
  }

  it('reports method, url without its query, status and request id, and nothing else', async () => {
    const { client, onRequestFailed } = hooked(failing(502));
    await expect(client.post('/api/things?q=secret#frag', { body: 'secret' })).rejects.toThrow('HTTP 502');
    expect(onRequestFailed.mock.calls).toEqual([
      [{ method: 'POST', url: '/api/things', status: 502, requestId: 'req-9' }],
    ]);
  });

  it('reports a network failure without a status', async () => {
    const { client, onRequestFailed } = hooked(async config => {
      throw new AxiosError('Network Error', 'ERR_NETWORK', config);
    });
    await expect(client.get('/api/things')).rejects.toThrow('Network Error');
    expect(onRequestFailed.mock.calls).toEqual([[{ method: 'GET', url: '/api/things' }]]);
  });

  it('stays quiet when a 401 succeeds after the refresh', async () => {
    const { client, onRequestFailed } = hooked(failing(401, 200));
    await client.get('/api/things');
    expect(onRequestFailed).not.toHaveBeenCalled();
  });

  it.each([
    ['the retry fails differently', [401, 500], 500],
    ['the retry is still refused', [401, 401], 401],
  ])('reports once when %s', async (_label, outcomes, status) => {
    const { client, onRequestFailed } = hooked(failing(...outcomes));
    await expect(client.get('/api/things')).rejects.toThrow();
    expect(onRequestFailed).toHaveBeenCalledTimes(1);
    expect(onRequestFailed).toHaveBeenCalledWith(expect.objectContaining({ status }));
  });

  it('reports each of several requests that fail on one shared refresh', async () => {
    const { client, onRequestFailed } = hooked(failing(401), {
      oauthClient: { refreshToken: vi.fn().mockRejectedValue(httpError(400)) },
    });
    await Promise.allSettled([client.get('/api/a'), client.get('/api/b')]);
    expect(onRequestFailed.mock.calls.map(([failure]) => failure.url).sort()).toEqual(['/api/a', '/api/b']);
  });

  it('stays quiet for a request the caller cancelled', async () => {
    const abort = new AbortController();
    const { client, onRequestFailed } = hooked(async () => {
      abort.abort();
      throw new CanceledError();
    });
    await expect(client.get('/api/things', { signal: abort.signal })).rejects.toThrow('canceled');
    abort.abort();
    await expect(client.get('/api/things', { signal: abort.signal })).rejects.toThrow('canceled');
    expect(onRequestFailed).not.toHaveBeenCalled();
  });

  it('keeps the original rejection when the hook throws', async () => {
    const { client } = hooked(failing(500), {
      onRequestFailed: () => {
        throw new Error('hook broke');
      },
    });
    await expect(client.get('/api/things')).rejects.toThrow('HTTP 500');
  });

  it('fires once from a session-bound client, and not once the session has changed', async () => {
    let current = true;
    const { client, onRequestFailed } = hooked(failing(500));
    const bound = client.withSessionGuard(() => current);
    bound.getAxiosInstance().defaults.adapter = failing(500);
    await expect(bound.get('/api/things')).rejects.toThrow('HTTP 500');
    expect(onRequestFailed).toHaveBeenCalledTimes(1);
    current = false;
    await expect(bound.get('/api/things')).rejects.toThrow('account or environment changed');
    expect(onRequestFailed).toHaveBeenCalledTimes(1);
  });

  it('reports with API key auth too', async () => {
    const { client, onRequestFailed } = hooked(failing(401), { apiKey: 'key' });
    await expect(client.get('/api/things')).rejects.toThrow('HTTP 401');
    expect(onRequestFailed).toHaveBeenCalledTimes(1);
  });
});
