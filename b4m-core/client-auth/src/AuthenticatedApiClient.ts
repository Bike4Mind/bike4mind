import axios, {
  isAxiosError,
  isCancel,
  type AxiosAdapter,
  type AxiosInstance,
  type AxiosRequestConfig,
  type InternalAxiosRequestConfig,
} from 'axios';
import type { RefreshTokenResponse } from './DeviceFlowClient';
import type { AuthLogger, AuthTokens, TokenStore } from './tokens';

/**
 * Thrown by the response interceptor only when the session is DEFINITIVELY revoked - the
 * refresh token was rejected (400/401 invalid_grant), or a request still 401s after a
 * successful refresh. A transient refresh outage (5xx / network / timeout) throws a plain
 * Error instead, so callers that must distinguish "log out" from "retry" (e.g.
 * checkSessionValid / a WS reconnect loop) can key on the type. The human-readable
 * message is preserved on both paths so existing `error.message.includes(...)` callers are
 * unaffected.
 *
 * It does NOT mean the stored tokens were discarded: only the rejected-refresh path clears
 * them (and reports it through `onTokensCleared`). A 401 that survived a successful refresh
 * keeps them, so that session may still be restorable.
 */
export class SessionRevokedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionRevokedError';
  }
}

/**
 * 401 with no credential at all (no API key, no stored tokens): a config gap, not an expiry.
 * Not a SessionRevokedError, so checkSessionValid still reports "not revoked". The host's message
 * should keep `Authentication failed` for string-matching callers.
 */
export class NotAuthenticatedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotAuthenticatedError';
  }
}

/** A captured session no longer owns this operation. */
export class SessionChangedError extends Error {
  constructor(readonly beforeRequest = false) {
    super('The account or environment changed. Please try again from the current session.');
    this.name = 'SessionChangedError';
  }
}

/** The one thing the refresh-on-401 path needs from an OAuth client. */
export interface RefreshingOAuthClient {
  refreshToken(refreshToken: string): Promise<RefreshTokenResponse>;
}

/**
 * User-facing re-authentication prompts. They name a host-specific action ("run `b4m login`",
 * "open Settings"), so the host supplies them rather than this package inventing wording.
 */
export interface ReauthMessages {
  /** The refresh endpoint rejected the refresh token: the session is over. */
  refreshFailed: string;
  /**
   * A refresh could not complete (network, timeout, 5xx, 429) and the tokens were kept.
   * Defaults to `refreshFailed`.
   */
  refreshUnavailable?: string;
  /** A request still 401d after a successful refresh. */
  stillUnauthorized: string;
  /** A request 401d and there are no stored tokens to refresh. */
  notLoggedIn?: string;
}

/** A request that finally failed, without its body, headers or query string. */
export interface RequestFailure {
  method: string;
  /** As the caller gave it (relative to `baseUrl` or absolute), cut at the query string or hash. */
  url: string;
  /** Absent when no response arrived. */
  status?: number;
  requestId?: string;
}

export interface AuthenticatedApiClientOptions {
  baseUrl: string;
  tokenStore: TokenStore;
  oauthClient: RefreshingOAuthClient;
  logger: AuthLogger;
  reauthMessages: ReauthMessages;
  /** Per-request timeout in ms. Omitted leaves axios unbounded. */
  timeoutMs?: number;
  /** Extra default headers, e.g. a client's User-Agent. Merged over `Content-Type`. */
  headers?: Record<string, string>;
  /**
   * When set, requests authenticate with this instance API key via the `x-api-key` header
   * and the OAuth-JWT path (Bearer injection + refresh-on-401) is bypassed entirely.
   */
  apiKey?: string;
  /**
   * A 401 whose body this returns true for is passed through untouched, including on the
   * post-refresh retry: the B4M credential was accepted, so refreshing cannot fix it (e.g. a
   * missing AI-provider key).
   */
  isPassThrough401?: (data: unknown) => boolean;
  /**
   * Called after this client has cleared the stored tokens because the session is definitively
   * gone (the refresh token was rejected). Lets a host that tracks signed-in state show the user
   * signed out, with the reason, instead of carrying on over an empty store.
   */
  onTokensCleared?: (reason: string) => void;
  /**
   * Refresh on a 401 even while the stored access token is inside its own lifetime. Off by
   * default, which treats such a 401 as transient. A host that would rather re-authenticate than
   * keep presenting a token the server has stopped accepting (a secret rotation, a tokenVersion
   * bump) turns it on.
   */
  refreshUnexpiredOn401?: boolean;
  /**
   * Called when a request still 401s after a successful refresh. The tokens are kept (see
   * {@link SessionRevokedError}); this lets a host stop using them until the user signs in again.
   */
  onStillUnauthorized?: (reason: string) => void;
  /**
   * Called once per request that finally failed: not for a 401 the refresh-and-retry recovered, and
   * not for one the caller cancelled or a session change stopped. The outcome is unaffected if it throws.
   */
  onRequestFailed?: (failure: RequestFailure) => void;
  /** Return true synchronously for the captured host session. API-key transport checks receive null. */
  isSessionCurrent?: (tokens: AuthTokens | null) => boolean;
}

type ResponseErrorHandler = NonNullable<Parameters<AxiosInstance['interceptors']['response']['use']>[1]>;

/** Enough of an error body to classify it; a 401 body is a few hundred bytes. */
const ERROR_BODY_LIMIT = 64 * 1024;

function isReadableStream(data: unknown): data is AsyncIterable<unknown> {
  return (
    typeof data === 'object' &&
    data !== null &&
    typeof (data as { pipe?: unknown }).pipe === 'function' &&
    typeof (data as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
  );
}

/**
 * A `responseType: 'stream'` request hands back its error body as a stream, which neither
 * `isPassThrough401` nor the caller can read synchronously. Buffered into a string in place, so
 * both see the same body. A read that fails leaves an empty string rather than a spent stream.
 */
async function bufferStreamedBody(response: { data?: unknown } | undefined): Promise<void> {
  if (!response || !isReadableStream(response.data)) return;
  const decoder = new TextDecoder();
  let text = '';
  try {
    for await (const chunk of response.data) {
      text += typeof chunk === 'string' ? chunk : decoder.decode(chunk as Uint8Array, { stream: true });
      if (text.length >= ERROR_BODY_LIMIT) break;
    }
  } catch {
    // Unreadable body: classified as an ordinary 401.
  }
  response.data = text.slice(0, ERROR_BODY_LIMIT);
}

function isExpired(tokens: AuthTokens): boolean {
  return new Date(tokens.expiresAt).getTime() <= Date.now();
}

function bearerToken(config: AxiosRequestConfig | undefined): string | undefined {
  const header: unknown = config?.headers?.Authorization;
  return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
}

/**
 * Authenticated API client for B4M services.
 * Injects access tokens from the supplied {@link TokenStore} and refreshes them on a 401.
 */
export class AuthenticatedApiClient {
  private client: AxiosInstance;
  private tokenStore: TokenStore;
  private oauthClient: RefreshingOAuthClient;
  private logger: AuthLogger;
  private apiKey?: string;
  private isPassThrough401?: (data: unknown) => boolean;
  private onTokensCleared?: (reason: string) => void;
  private onStillUnauthorized?: (reason: string) => void;
  private refreshUnexpiredOn401: boolean;
  private reauthMessages: Required<ReauthMessages>;
  /** The one refresh exchange in flight, shared by every caller - see {@link refreshSession}. */
  private refreshState: { inFlight: Promise<AuthTokens> | null } = { inFlight: null };
  private readonly sessionAdapters = new WeakMap<AxiosAdapter, AxiosAdapter>();

  constructor(private readonly options: AuthenticatedApiClientOptions) {
    this.tokenStore = options.tokenStore;
    this.oauthClient = options.oauthClient;
    this.logger = options.logger;
    this.apiKey = options.apiKey;
    this.isPassThrough401 = options.isPassThrough401;
    this.onTokensCleared = options.onTokensCleared;
    this.onStillUnauthorized = options.onStillUnauthorized;
    this.refreshUnexpiredOn401 = options.refreshUnexpiredOn401 ?? false;
    this.reauthMessages = {
      notLoggedIn: 'Authentication failed: not logged in.',
      ...options.reauthMessages,
      refreshUnavailable: options.reauthMessages.refreshUnavailable ?? options.reauthMessages.refreshFailed,
    };
    const { refreshUnavailable, stillUnauthorized, notLoggedIn } = this.reauthMessages;

    this.client = axios.create({
      baseURL: options.baseUrl,
      timeout: options.timeoutMs,
      headers: {
        'Content-Type': 'application/json',
        ...options.headers,
      },
    });

    // Add request interceptor to inject credentials. An API key takes precedence and
    // never mixes with a stored JWT - the two auth schemes are mutually exclusive.
    this.client.interceptors.request.use(
      async config => {
        if (this.apiKey) {
          this.assertSession(null, !('_retry' in config && config._retry === true));
          this.guardTransport(config, null);
          config.headers['x-api-key'] = this.apiKey;
          return config;
        }

        const tokens = await this.tokenStore.getAuthTokens();
        this.assertSession(tokens, !('_retry' in config && config._retry === true));
        if (this.options.isSessionCurrent && !tokens)
          throw new SessionChangedError(!('_retry' in config && config._retry === true));
        this.guardTransport(config, tokens);

        if (tokens) {
          config.headers.Authorization = `Bearer ${tokens.accessToken}`;
        }

        return config;
      },
      error => Promise.reject(error)
    );

    // Add response interceptor for token refresh
    this.client.interceptors.response.use(
      response => response,
      this.reportingFailures(async error => {
        const originalRequest = error.config;

        // Log HTTP errors (debug level - these are handled by the retry logic below)
        if (error.response?.status === 401) {
          this.logger.debug('AUTH: Received 401 Unauthorized');
        } else if (error.response?.status === 403) {
          this.logger.error('AUTH: Received 403 Forbidden');
        }

        // API-key auth has no refresh token to rotate, so a 401 is terminal - skip
        // the JWT refresh dance and let the caller surface it.
        if (this.apiKey) {
          return Promise.reject(error);
        }

        if (error.response?.status === 401) await bufferStreamedBody(error.response);

        if (error.response?.status === 401 && this.isPassThrough401?.(error.response.data)) {
          return Promise.reject(error);
        }

        // If 401 and we haven't retried yet, try to refresh token
        if (error.response?.status === 401 && !originalRequest._retry) {
          originalRequest._retry = true;

          // Outside the try: the catch below would rewrite a no-token throw as refreshUnavailable.
          const tokens = await this.tokenStore.getAuthTokens();
          this.assertSession(tokens);

          if (!tokens) {
            throw new NotAuthenticatedError(notLoggedIn);
          }

          const sentAccessToken = bearerToken(originalRequest);

          // The store already moved past the token this request carried (a refresh landed while
          // it was in flight): retry with the current one rather than spending another rotation.
          if (sentAccessToken !== tokens.accessToken && !isExpired(tokens) && !this.refreshState.inFlight) {
            this.logger.debug('AUTH: Retrying with the access token stored since this request was sent');
            originalRequest.headers.Authorization = `Bearer ${tokens.accessToken}`;
            return this.client(originalRequest);
          }

          // Skip refresh while the stored access token has not expired yet: a 401 against a
          // token that is still inside its own lifetime is far more likely a transient server
          // error than an auth failure, and refreshing would spend a rotation for nothing. A
          // refresh already in flight is joined instead: it is about to replace this token.
          //
          // NOTE: this means a tokenVersion kill-switch bump is not detected as a revocation
          // until the token actually expires (checkSessionValid reports it valid until then).
          // REST calls still 401 in the meantime, so it is a bounded no-teardown delay, not
          // retained access.
          if (!this.refreshUnexpiredOn401 && !isExpired(tokens) && !this.refreshState.inFlight) {
            this.logger.debug('AUTH: Access token has not expired, skipping refresh - 401 is likely transient');
            return Promise.reject(error);
          }

          let refreshed: AuthTokens;
          try {
            refreshed = await this.refreshSession(sentAccessToken);
          } catch (refreshError) {
            if (
              refreshError instanceof SessionRevokedError ||
              refreshError instanceof NotAuthenticatedError ||
              refreshError instanceof SessionChangedError
            ) {
              throw refreshError;
            }
            // A 5xx / network / timeout / 429 is a transient outage: the tokens stay, and a plain
            // Error (`refreshUnavailable` defaults to the old message, so string-matching callers
            // are unaffected) keeps
            // revoke-vs-transient consumers retrying instead of tearing down.
            this.logger.warn('AUTH: Token refresh temporarily unavailable');
            throw new Error(refreshUnavailable);
          }

          originalRequest.headers.Authorization = `Bearer ${refreshed.accessToken}`;
          this.logger.debug('AUTH: Retrying request with new token');
          return this.client(originalRequest);
        }

        // A 401 that survives a successful refresh is reported as a revocation, but the tokens
        // stay: the refresh endpoint just accepted them, so only it can say the session is gone.
        if (error.response?.status === 401 && originalRequest._retry) {
          const current = await this.readStoredTokens();
          this.assertSession(current);
          this.logger.debug('AUTH: Token refresh retry failed');
          if (current?.accessToken === bearerToken(originalRequest)) {
            this.onStillUnauthorized?.('a request was still refused after the session was refreshed');
          }
          throw new SessionRevokedError(stillUnauthorized);
        }

        return Promise.reject(error);
      })
    );
  }

  /** Wraps the response error handler so `onRequestFailed` hears how the request ended after any retry. */
  private reportingFailures(handle: ResponseErrorHandler): ResponseErrorHandler {
    return async error => {
      // The retry of a 401 passes through here on its own; the request it belongs to reports it.
      const isRetry = error?.config?._retry === true;
      try {
        return await handle(error);
      } catch (final) {
        if (!isRetry) this.notifyRequestFailed(error, final);
        throw final;
      }
    };
  }

  private notifyRequestFailed(first: unknown, final: unknown): void {
    if (!this.options.onRequestFailed || !isAxiosError(first) || !first.config) return;
    if (isCancel(first) || isCancel(final) || first.config.signal?.aborted || final instanceof SessionChangedError) {
      return;
    }
    const response = isAxiosError(final) ? final.response : first.response;
    const requestId: unknown = response?.headers?.['x-request-id'];
    try {
      this.options.onRequestFailed({
        method: (first.config.method ?? 'get').toUpperCase(),
        url: (first.config.url ?? '').split(/[?#]/, 1)[0] ?? '',
        ...(response ? { status: response.status } : {}),
        ...(typeof requestId === 'string' && requestId ? { requestId } : {}),
      });
    } catch {
      this.logger.debug('[ApiClient] onRequestFailed threw');
    }
  }

  /**
   * Exchange the stored refresh token for a new access token, and persist the result.
   *
   * Single flight: every caller in this process - a 401 here, a host's proactive timer - shares
   * one exchange, so a burst of 401s spends one rotation rather than one each.
   *
   * `rejectedAccessToken` is the access token the caller found wanting. When the store (re-read
   * from storage, not a cache) already holds a different, unexpired one, another flow or another
   * process refreshed first, and that token is returned with no exchange at all.
   * A caller that passes no `rejectedAccessToken` never takes this adopt path: it always exchanges.
   *
   * Rejects with {@link SessionRevokedError} only when the refresh endpoint answered 400/401 -
   * the one case in which the stored tokens are cleared. Any other failure (network, timeout,
   * 5xx, 429) is rethrown as-is and leaves the tokens untouched.
   */
  async refreshSession(rejectedAccessToken?: string): Promise<AuthTokens> {
    await this.readStoredTokens();
    if (!this.refreshState.inFlight) {
      this.refreshState.inFlight = this.lockedExchange(rejectedAccessToken).finally(() => {
        this.refreshState.inFlight = null;
      });
    }
    const refreshed = await this.refreshState.inFlight;
    this.assertSession(refreshed);
    return refreshed;
  }

  /** A session-bound client that shares refresh rotations with this client. */
  withSessionGuard(isSessionCurrent: (tokens: AuthTokens | null) => boolean): AuthenticatedApiClient {
    const inherited = this.options.isSessionCurrent;
    const fork = new AuthenticatedApiClient({
      ...this.options,
      isSessionCurrent: tokens =>
        (inherited === undefined || inherited(tokens) === true) && isSessionCurrent(tokens) === true,
    });
    fork.refreshState = this.refreshState;
    return fork;
  }

  private assertSession(tokens: AuthTokens | null, beforeRequest = false): void {
    if (this.options.isSessionCurrent && this.options.isSessionCurrent(tokens) !== true) {
      throw new SessionChangedError(beforeRequest);
    }
  }

  private guardTransport(config: InternalAxiosRequestConfig<unknown>, tokens: AuthTokens | null): void {
    if (!this.options.isSessionCurrent) return;
    const selected = axios.getAdapter(config.adapter ?? this.client.defaults.adapter);
    const adapter = this.sessionAdapters.get(selected) ?? selected;
    const guarded: AxiosAdapter = request => {
      this.assertSession(tokens, !('_retry' in request && request._retry === true));
      return adapter(request);
    };
    this.sessionAdapters.set(guarded, adapter);
    config.adapter = guarded;
  }

  private async lockedExchange(rejectedAccessToken: string | undefined): Promise<AuthTokens> {
    const store = this.tokenStore;
    if (!store.withRefreshLock) return this.exchangeRefreshToken(rejectedAccessToken, undefined);
    const seen = await this.readStoredTokens();
    return store.withRefreshLock(() => this.exchangeRefreshToken(rejectedAccessToken, seen?.refreshToken));
  }

  /** `seenRefreshToken`: the refresh token stored before waiting on the refresh lock, if one was taken. */
  private async exchangeRefreshToken(
    rejectedAccessToken: string | undefined,
    seenRefreshToken: string | undefined
  ): Promise<AuthTokens> {
    const presented = await this.readStoredTokens();
    if (!presented) throw new NotAuthenticatedError(this.reauthMessages.notLoggedIn);

    const rotatedWhileWaiting = seenRefreshToken !== undefined && presented.refreshToken !== seenRefreshToken;
    const rejectedWasReplaced = rejectedAccessToken !== undefined && presented.accessToken !== rejectedAccessToken;
    if ((rotatedWhileWaiting || rejectedWasReplaced) && !isExpired(presented)) {
      this.logger.debug('AUTH: Stored tokens were already refreshed elsewhere, adopting them');
      return presented;
    }

    this.logger.debug('AUTH: Attempting token refresh');
    let response: RefreshTokenResponse;
    this.assertSession(presented);
    try {
      response = await this.oauthClient.refreshToken(presented.refreshToken);
    } catch (refreshError) {
      if (this.options.isSessionCurrent) await this.readStoredTokens();
      const status = isAxiosError(refreshError) ? refreshError.response?.status : undefined;
      if (status !== 400 && status !== 401) throw refreshError;

      // Rejected - but if the stored refresh token changed while this exchange was in flight,
      // the rejection is about a token nobody holds any more. Keep the newer one.
      const current = await this.readStoredTokens();
      if (current && current.refreshToken !== presented.refreshToken) {
        this.logger.warn('AUTH: Refresh rejected for a token already replaced in storage; keeping the newer one');
        return current;
      }
      if (current) {
        const reason = `refresh token rejected by the server (HTTP ${status})`;
        this.logger.warn(`AUTH: Clearing stored tokens: ${reason}`);
        this.assertSession(current);
        const cleared = await this.tokenStore.clearAuthTokens(presented.refreshToken);
        const now = await this.readStoredTokens();
        this.assertSession(now);
        // An inconclusive storage comparison can retain the rejected cached copy.
        // Only a different credential can be adopted in place of this revoked one.
        if (
          now &&
          (now.accessToken !== presented.accessToken ||
            now.refreshToken !== presented.refreshToken ||
            now.userId !== presented.userId)
        ) {
          return now;
        }
        if (!now && cleared !== false) {
          this.onTokensCleared?.(reason);
        }
      }
      throw new SessionRevokedError(this.reauthMessages.refreshFailed);
    }
    this.logger.debug('AUTH: Token refresh successful');

    // Compare-and-set: write only if storage still holds the refresh token this exchange
    // presented. Anything else there is newer (a sign-in, or another process's rotation), and
    // overwriting it would put a superseded token back - whose next use reads as theft and
    // revokes the whole session. Cleared meanwhile means signed out: do not resurrect it.
    const current = await this.readStoredTokens();
    this.assertSession(current);
    if (!current) throw new NotAuthenticatedError(this.reauthMessages.notLoggedIn);
    if (current.refreshToken !== presented.refreshToken) {
      this.logger.debug('AUTH: Stored tokens changed during refresh, keeping the stored ones');
      return current;
    }

    const next: AuthTokens = {
      accessToken: response.access_token,
      // Absent when the server did not rotate the chain (RFC 6749 s6) - keep the one we
      // presented rather than persisting undefined, which would erase the credential.
      refreshToken: response.refresh_token ?? presented.refreshToken,
      expiresAt: new Date(Date.now() + response.expires_in * 1000).toISOString(),
      userId: presented.userId,
    };
    // The check above and this save are separate calls; the store re-checks so a logout in between stands.
    if ((await this.tokenStore.setAuthTokens(next, presented.refreshToken)) === false) {
      const now = await this.readStoredTokens();
      if (!now) throw new NotAuthenticatedError(this.reauthMessages.notLoggedIn);
      return now;
    }
    return next;
  }

  private async readStoredTokens(): Promise<AuthTokens | null> {
    const tokens = await (this.tokenStore.reloadAuthTokens
      ? this.tokenStore.reloadAuthTokens()
      : this.tokenStore.getAuthTokens());
    this.assertSession(tokens);
    return tokens;
  }

  /**
   * Make a GET request
   */
  async get<T = unknown>(url: string, config?: AxiosRequestConfig): Promise<T> {
    const response = await this.client.get<T>(url, config);
    return response.data;
  }

  /**
   * Make a POST request
   */
  async post<T = unknown>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<T> {
    this.logger.debug('[ApiClient] POST request');
    const response = await this.client.post<T>(url, data, config);
    this.logger.debug(`[ApiClient] Response status: ${response.status}`);
    return response.data;
  }

  /**
   * Make a PUT request
   */
  async put<T = unknown>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<T> {
    const response = await this.client.put<T>(url, data, config);
    return response.data;
  }

  /**
   * Make a DELETE request
   */
  async delete<T = unknown>(url: string, config?: AxiosRequestConfig): Promise<T> {
    const response = await this.client.delete<T>(url, config);
    return response.data;
  }

  /**
   * Get the underlying axios instance for advanced use cases (e.g., streaming)
   */
  getAxiosInstance(): AxiosInstance {
    return this.client;
  }

  /**
   * Check if user is authenticated
   */
  async isAuthenticated(): Promise<boolean> {
    if (this.options.isSessionCurrent) return (await this.readStoredTokens()) !== null;
    return this.tokenStore.isAuthenticated();
  }

  /**
   * Get current user information
   */
  async getCurrentUser(): Promise<{ id: string; email?: string; displayName?: string } | null> {
    try {
      const tokens = await this.readStoredTokens();
      if (!tokens) return null;

      // TODO: Implement /api/me endpoint to get user info
      // For now, return basic info from tokens
      return {
        id: tokens.userId,
      };
    } catch {
      return null;
    }
  }

  /**
   * Verifies the session is still valid via a cheap authed GET. The response interceptor
   * above already attempts a token refresh and retries on 401, so a resolved call means the
   * session is valid (fresh or transparently refreshed). Returns false ONLY on a
   * `SessionRevokedError` (the refresh token was rejected, or a 401 survived a refresh);
   * every other outcome - a transient refresh outage, a network blip, or the interceptor's
   * fresh-token 401 skip - is treated as transient and returns true, so callers keep
   * retrying rather than tearing down on a blip.
   *
   * Used by the CLI's WebSocketConnectionManager to distinguish "session revoked" from
   * "transient network issue" when a WS connect attempt fails to open - a WS close event
   * carries no HTTP status, so this is the only way to tell the two apart.
   */
  async checkSessionValid(): Promise<boolean> {
    try {
      await this.get('/api/identify');
      return true;
    } catch (err) {
      return !(err instanceof SessionRevokedError);
    }
  }
}
