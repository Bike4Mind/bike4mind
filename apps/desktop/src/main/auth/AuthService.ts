import {
  AuthenticatedApiClient,
  DeviceFlowClient,
  NotAuthenticatedError,
  SessionRevokedError,
  type AuthenticatedApiClientOptions,
  type AuthLogger,
  type AuthTokens,
  type RefreshingOAuthClient,
  type TokenStore,
} from '@bike4mind/client-auth';
import type { OAuthDeviceClientId } from '@bike4mind/common';
import { isExternallyOpenable } from '@shared/externalLinks';
import { z } from 'zod';
import type {
  AccountPage,
  AuthState,
  DesktopUser,
  EnvironmentSelection,
  ResolvedEnvironment,
  SetEnvironmentResult,
} from '@shared/auth';
import {
  hostedAvailable,
  migrateSelection,
  normalizeSelection,
  resolveEnvironment,
  validateSelection,
} from './environment';
import { classifyIdentifyFailure } from './identifyFailure';
import { fetchProfilePhoto, LOCAL_FILE_PROXY_BASE, type ProfilePhotoCache } from './profilePhoto';
import { msUntilProactiveRefresh, msUntilRefreshRetry } from './refreshSchedule';
import type { TokenVault } from './tokenVault';
import { isCredentialAccepted401 } from './unauthorizedBody';

/**
 * This app's RFC 8628 registration. Typed against the server's allowlist
 * (`OAUTH_DEVICE_CLIENT_IDS`) so a typo fails to compile rather than at the initiate call.
 *
 * The same id MUST reach both `/api/oauth/device/initiate` and `/api/oauth/device/token`:
 * the token endpoint rejects a device code whose stored `clientId` differs from the redeeming
 * `client_id` (RFC 8628 s3.4). Constructing one {@link DeviceFlowClient} with it is what
 * guarantees that.
 */
export const DESKTOP_OAUTH_CLIENT_ID: OAuthDeviceClientId = 'b4m-desktop';

/** Where each blocked state is resolved. MFA lives in a modal on the web app's root. */
const ACCOUNT_PAGE_PATHS: Record<Exclude<AccountPage, 'verification'>, string> = {
  policy: '/accept-policies',
  mfa: '/',
};

interface IdentifyResponse {
  user?: Record<string, unknown> | null;
}

/** The one serverConfig field this service reads; everything else on that route is chat's. */
interface ServerConfigResponse {
  cdnUrl?: string;
}

export interface AuthServiceDeps {
  vault: TokenVault;
  logger: AuthLogger;
  openExternal(url: string): Promise<void>;
  /** `!app.isPackaged`: a source run falls back to the local dev server. */
  devFallback: boolean;
  userAgent: string;
  onStateChanged(state: AuthState): void;
  /** The RFC 8628 client id to sign in with; defaults to {@link DESKTOP_OAUTH_CLIENT_ID}. */
  clientId?: OAuthDeviceClientId;
  /**
   * Where the signed-in user's picture is kept. Optional: without it the panel draws initials,
   * which is also what every failure along the way falls back to.
   */
  profilePhotos?: ProfilePhotoCache;
  /** Hears of every API request that finally failed; see AuthenticatedApiClientOptions. */
  onRequestFailed?: AuthenticatedApiClientOptions['onRequestFailed'];
  /** Overridable so tests can drive the flow without a network. */
  createDeviceFlowClient?: (baseUrl: string) => DeviceFlowClient;
  /** Handed the options the service would build its own client with. */
  createApiClient?: (options: AuthenticatedApiClientOptions) => AuthenticatedApiClient;
}

/** What the panel says when the session ended without the user signing out. */
const SESSION_EXPIRED_MESSAGE = 'Your session expired. Sign in again to continue.';
const SIGNED_OUT_ELSEWHERE_MESSAGE = 'You were signed out in another window. Sign in again to continue.';

/**
 * Owns the whole device-authorization flow and every token, in the main process.
 *
 * Nothing here returns a credential to a caller: the only outward channel is
 * {@link AuthServiceDeps.onStateChanged}, which carries derived {@link AuthState}. Tokens are
 * read from the vault at the moment of use and handed straight to the shared HTTP layer.
 */
export class AuthService {
  private state: AuthState;
  private device: DeviceFlowClient | null = null;
  private api: AuthenticatedApiClient | null = null;
  private tokenStore: TokenStore | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshAttempt = 0;

  /**
   * The access token a request was refused with even after a refresh. The vault keeps it (only a
   * rejected refresh token clears it), so adoptStoredSession must not take it straight back. Memory
   * only, never logged.
   */
  private rejectedAccessToken: string | null = null;
  private adopting: Promise<boolean> | null = null;

  /**
   * Bumped whenever an in-flight sign-in stops being the current one (cancelled, or the
   * environment changed under it). The shared poller has no cancellation of its own, so a
   * superseded attempt is identified on resolution and its result dropped. Its polling does
   * continue in the background until the 10-minute device code expires; that is bounded and
   * costs one request per 5 seconds, which the token endpoint's own rate limit tolerates.
   */
  private signInGeneration = 0;
  private identityEpoch = 0;
  private sessionClient: {
    base: AuthenticatedApiClient;
    epoch: number;
    generation: number;
    client: AuthenticatedApiClient;
  } | null = null;

  /**
   * Bumped whenever the photo on screen stops being the right one - a sign-out, an environment
   * change, a fresh identity round-trip. The download runs detached from sign-in so a slow or
   * dead CDN cannot hold the panel up, which means its result has to be checked for staleness
   * on arrival rather than cancelled.
   */
  private photoGeneration = 0;

  /** serverConfig's `cdnUrl`, cached per environment: it is one round trip and it never moves. */
  private cdnUrlCache: { environmentUrl: string; cdnUrl: string } | null = null;

  constructor(private readonly deps: AuthServiceDeps) {
    this.state = {
      status: 'initializing',
      environment: { preset: 'local', url: '', label: 'Unconfigured' },
      hostedAvailable: hostedAvailable(),
      storage: 'available',
      busy: 'restoring',
    };
  }

  getState(): AuthState {
    return this.state;
  }

  /**
   * The authenticated HTTP client for the current environment, or null when there is no usable
   * session. Main-process only, and deliberately not reachable over IPC: the instance injects
   * the access token into every request, so handing it across the contextBridge would hand the
   * renderer the credential this whole arrangement keeps out of it (see src/shared/ipc.ts).
   */
  getApiClient(): AuthenticatedApiClient | null {
    return this.state.status === 'signed-in' ? this.api : null;
  }

  /**
   * When the stored access token expires (epoch ms), or null when there is none. Only the expiry
   * leaves this class: a websocket opened with a ticket lasts as long as the token that minted it.
   */
  async accessTokenExpiresAt(): Promise<number | null> {
    if (this.state.status !== 'signed-in') return null;
    const expiresAt = (await this.currentTokens())?.expiresAt;
    const ms = expiresAt ? Date.parse(expiresAt) : NaN;
    return Number.isFinite(ms) ? ms : null;
  }

  /** Bind an operation to the account and environment visible when it starts. */
  getSessionBoundApiClient(): AuthenticatedApiClient | null {
    const base = this.api;
    const userId = this.state.user?.id;
    if (
      !base ||
      !userId ||
      this.state.status !== 'signed-in' ||
      this.state.busy !== 'idle' ||
      this.state.reauthRequired
    )
      return null;
    const epoch = this.identityEpoch;
    const generation = this.signInGeneration;
    if (
      this.sessionClient?.base === base &&
      this.sessionClient.epoch === epoch &&
      this.sessionClient.generation === generation
    )
      return this.sessionClient.client;
    const client = base.withSessionGuard(
      tokens =>
        this.api === base &&
        this.identityEpoch === epoch &&
        this.signInGeneration === generation &&
        this.state.status === 'signed-in' &&
        this.state.busy === 'idle' &&
        !this.state.reauthRequired &&
        this.state.user?.id === userId &&
        (tokens === null || (tokens.userId === userId && readUserIdClaim(tokens.accessToken) === userId))
    );
    this.sessionClient = { base, epoch, generation, client };
    return client;
  }

  /** Read the stored environment and session. Call after the app `ready` event. */
  async initialize(): Promise<void> {
    // First, so no read or token refresh races the re-save.
    await this.deps.vault.reencrypt();
    const stored = await this.deps.vault.getEnvironment();
    const selection = migrateSelection(stored);
    // Stored so the pick follows the baked default if it moves, not just labelled on each read.
    if (selection !== stored && selection) {
      try {
        await this.deps.vault.setEnvironment(selection);
      } catch (err) {
        this.deps.logger.warn(
          `AUTH: could not store the migrated environment: ${err instanceof Error ? err.message : 'unknown'}`
        );
      }
    }
    await this.applyEnvironment(selection);
  }

  async signIn(): Promise<void> {
    if (!this.device || !this.endpointUrl()) {
      this.patch({ error: { message: 'Choose a server before signing in.', remedy: 'choose-environment' } });
      return;
    }
    if (this.state.busy === 'signing-in') return;
    if (await this.adoptStoredSession()) return;

    const generation = ++this.signInGeneration;
    const device = this.device;
    this.patch({ busy: 'signing-in', error: undefined, pending: undefined });

    try {
      const flow = await device.initiateDeviceFlow();
      if (generation !== this.signInGeneration) return;
      // The complete URI is optional; without it the browser opens the plain page and the user types the code.
      const openTarget = flow.verification_uri_complete ?? flow.verification_uri;

      this.patch({
        status: 'awaiting-approval',
        pending: {
          userCode: flow.user_code,
          verificationUri: flow.verification_uri,
          verificationUriComplete: openTarget,
          expiresAt: new Date(Date.now() + flow.expires_in * 1000).toISOString(),
          browserOpened: false,
        },
      });

      const browserOpened = await this.tryOpenExternal(openTarget);
      if (generation !== this.signInGeneration) return;
      if (this.state.pending) {
        this.patch({ pending: { ...this.state.pending, browserOpened } });
      }

      const token = await device.waitForAuthorization(flow.device_code, flow.interval);
      if (generation !== this.signInGeneration) return;

      await this.persistGrant(token.access_token, token.refresh_token, token.expires_in);
      // Approval is done but identity is not yet confirmed. Leaving the status on
      // `awaiting-approval` here would publish a state that still claims to be waiting while
      // carrying no code to display.
      this.patch({ status: 'initializing', pending: undefined, busy: 'restoring' });
      await this.identify();
    } catch (err) {
      if (generation !== this.signInGeneration) return;
      this.patch({
        status: 'signed-out',
        busy: 'idle',
        pending: undefined,
        error: { message: signInErrorMessage(err), remedy: 'retry-sign-in' },
      });
    }
  }

  async cancelSignIn(): Promise<void> {
    this.signInGeneration++;
    this.patch({ status: 'signed-out', busy: 'idle', pending: undefined, error: undefined });
  }

  async signOut(): Promise<void> {
    this.signInGeneration++;
    this.photoGeneration++;
    this.clearRefreshTimer();
    this.patch({ busy: 'signing-out' });

    const url = this.endpointUrl();
    try {
      // Revokes this session server-side. Best effort: a failure here must not leave the app
      // holding credentials it has already told the user it discarded.
      await this.api?.get('/api/logout');
    } catch (err) {
      this.deps.logger.warn(`AUTH: logout request failed: ${err instanceof Error ? err.message : 'unknown'}`);
    }

    if (url) {
      this.deps.logger.warn('AUTH: clearing stored tokens: the user signed out');
      await this.deps.vault.clearTokens(url);
    }
    // The picture goes with the session: dropping `user` clears it from the panel, and this
    // clears it from disk, so the next account does not inherit the last one's face.
    await this.forgetProfilePhoto();
    this.patch({
      status: 'signed-out',
      busy: 'idle',
      user: undefined,
      pending: undefined,
      error: undefined,
      reauthRequired: undefined,
    });
  }

  async setEnvironment(selection: EnvironmentSelection): Promise<SetEnvironmentResult> {
    const validation = validateSelection(selection);
    if (!validation.ok) return { ok: false, error: validation.error };

    const normalized = normalizeSelection(selection);
    this.signInGeneration++;
    this.photoGeneration++;
    this.clearRefreshTimer();
    await this.deps.vault.setEnvironment(normalized);
    await this.applyEnvironment(normalized);
    return { ok: true };
  }

  /** Re-run the identity round-trip once the user has cleared a policy or MFA block. */
  async retryIdentity(): Promise<void> {
    if (!this.api) return;
    this.patch({ busy: 'restoring', error: undefined });
    await this.identify();
  }

  async openAccountPage(page: AccountPage): Promise<void> {
    if (page === 'verification') {
      const target = this.state.pending?.verificationUriComplete;
      if (target) await this.tryOpenExternal(target);
      return;
    }

    const base = this.endpointUrl();
    if (base) await this.tryOpenExternal(`${base}${ACCOUNT_PAGE_PATHS[page]}`);
  }

  dispose(): void {
    this.signInGeneration++;
    this.photoGeneration++;
    this.clearRefreshTimer();
  }

  private endpointUrl(): string {
    return this.state.environment.url;
  }

  private async applyEnvironment(selection: EnvironmentSelection | undefined): Promise<void> {
    const resolved = resolveEnvironment(selection, this.deps.devFallback);
    const storage = this.deps.vault.storageStatus();

    if (resolved.status === 'unconfigured') {
      this.device = null;
      this.api = null;
      this.tokenStore = null;
      this.setState({
        status: 'unconfigured',
        environment: { preset: selection?.preset ?? 'custom', url: '', label: 'Unconfigured' },
        hostedAvailable: hostedAvailable(),
        storage,
        busy: 'idle',
        error: { message: 'No server is configured. Pick one to continue.', remedy: 'choose-environment' },
      });
      return;
    }

    const environment: ResolvedEnvironment = resolved.environment;
    this.tokenStore = this.deps.vault.storeFor(environment.url);
    this.device = this.buildDeviceFlowClient(environment.url);
    this.api = this.buildApiClient(environment.url, this.tokenStore);

    this.setState({
      status: 'initializing',
      environment,
      hostedAvailable: hostedAvailable(),
      storage,
      busy: 'restoring',
      user: undefined,
      pending: undefined,
      error: undefined,
    });

    await this.restoreSession();
  }

  /**
   * Adopt whatever the vault already holds for this environment. Tokens are cached per
   * normalized API URL, so switching to a backend the user signed in to before restores that
   * session instead of forcing a fresh device flow.
   */
  private async restoreSession(): Promise<void> {
    const url = this.endpointUrl();
    const tokens = url ? await this.deps.vault.getTokens(url) : null;

    if (!tokens) {
      this.patch({ status: 'signed-out', busy: 'idle' });
      return;
    }

    // An expired stored token is still worth adopting: the shared client refreshes on the
    // first 401, and the proactive timer below fires immediately for an already-elapsed expiry.
    await this.identify(tokens);
  }

  private async identify(knownTokens?: AuthTokens): Promise<void> {
    const api = this.api;
    if (!api) return;

    try {
      const response = await api.get<IdentifyResponse>('/api/identify');
      const tokens = knownTokens ?? (await this.currentTokens());
      const user = toDesktopUser(response.user, tokens?.userId ?? '');
      this.patch({ status: 'signed-in', busy: 'idle', error: undefined, user, reauthRequired: undefined });
      this.refreshAttempt = 0;
      this.rejectedAccessToken = null;
      // Detached on purpose: this is a download, and sign-in must not wait on one.
      void this.refreshProfilePhoto(user.id, readPhotoSource(response.user));
      await this.scheduleProactiveRefresh();
    } catch (err) {
      const failure = classifyIdentifyFailure(err);

      if (failure.outcome === 'transient') {
        // Credentials are fine, the backend is not reachable. Keep the session and name the
        // account from the stored token rather than pretending the user is signed out.
        const tokens = knownTokens ?? (await this.currentTokens());
        this.patch({
          status: 'signed-in',
          busy: 'idle',
          user: this.state.user ?? (tokens ? { id: tokens.userId } : undefined),
          error: failure.error,
          reauthRequired: undefined,
        });
        await this.scheduleProactiveRefresh();
        return;
      }

      if (failure.outcome === 'signed-out') {
        this.clearRefreshTimer();
        if (this.state.reauthRequired) {
          // Re-authentication was already under way (a session adopted from the vault, or a fresh
          // sign-in, that was refused): stay on the conversation and keep waiting.
          this.patch({ status: 'signed-out', busy: 'idle', error: failure.error });
          return;
        }
        this.patch({ status: 'signed-out', busy: 'idle', user: undefined, error: failure.error });
        return;
      }

      // Policy acceptance and MFA are authenticated states, not login failures: the token is
      // good and must be kept, so that once the user clears the block in the browser a retry
      // succeeds without a second device flow.
      this.patch({ status: failure.outcome, busy: 'idle', error: failure.error, reauthRequired: undefined });
      await this.scheduleProactiveRefresh();
    }
  }

  /**
   * Put the signed-in account's picture on screen, if it has one and it can be had.
   *
   * Every exit is silent and leaves the panel on its initials: a missing avatar is not a
   * failure anyone needs to read about, and this runs detached from sign-in, so surfacing an
   * error here would also mean surfacing it long after the user got on with what they came for.
   */
  private async refreshProfilePhoto(userId: string, source: string | undefined): Promise<void> {
    const cache = this.deps.profilePhotos;
    const api = this.api;
    const generation = ++this.photoGeneration;

    if (!cache || !api || !userId) return;
    if (!source) {
      // The account cleared its picture; the cached bytes are now the wrong answer.
      await this.forgetProfilePhoto();
      return;
    }

    const cdnUrl = await this.resolveCdnUrl(api);
    if (generation !== this.photoGeneration) return;

    const url = await fetchProfilePhoto({
      api,
      cache,
      logger: this.deps.logger,
      userId,
      source,
      cdnUrl,
      isCurrent: () => generation === this.photoGeneration,
    });
    if (!url || generation !== this.photoGeneration) return;
    // Re-read the user off the state rather than closing over it: a refresh may have replaced
    // it while this was downloading, and the photo belongs to whoever is signed in now.
    if (this.state.status !== 'signed-in' || this.state.user?.id !== userId) return;
    this.patch({ user: { ...this.state.user, photoUrl: url } });
  }

  private async forgetProfilePhoto(): Promise<void> {
    try {
      await this.deps.profilePhotos?.clear();
    } catch (err) {
      this.deps.logger.warn(
        `AUTH: could not clear the profile photo: ${err instanceof Error ? err.message : 'unknown'}`
      );
    }
  }

  /**
   * The deployment's CDN base, which is what turns a stored photo key into a URL.
   *
   * Hosted stages advertise an absolute CDN. A self-host or personal dev stage is supposed to
   * advertise the local file proxy instead, but only does so when its operator set
   * `NEXT_PUBLIC_CDN_URL`; left unset, serverConfig answers with an empty string and every
   * photo on that deployment silently falls back to initials. So an answered-but-empty
   * `cdnUrl` resolves to the proxy, which is where such a stack serves bucket keys from.
   *
   * A lookup that *failed* is treated differently and stays empty: it says nothing about how
   * the deployment serves files, and it is not cached either, so the next environment switch
   * asks again rather than inheriting a guess made during an outage.
   */
  private async resolveCdnUrl(api: AuthenticatedApiClient): Promise<string> {
    const environmentUrl = this.endpointUrl();
    if (this.cdnUrlCache?.environmentUrl === environmentUrl) return this.cdnUrlCache.cdnUrl;

    let cdnUrl = '';
    try {
      cdnUrl = (await api.get<ServerConfigResponse>('/api/settings/serverConfig'))?.cdnUrl || LOCAL_FILE_PROXY_BASE;
    } catch (err) {
      this.deps.logger.warn(`AUTH: serverConfig lookup failed: ${err instanceof Error ? err.message : 'unknown'}`);
      return '';
    }

    this.cdnUrlCache = { environmentUrl, cdnUrl };
    return cdnUrl;
  }

  private async currentTokens(): Promise<AuthTokens | null> {
    return this.tokenStore ? this.tokenStore.getAuthTokens() : null;
  }

  private async persistGrant(accessToken: string, refreshToken: string, expiresInSeconds: number): Promise<void> {
    const url = this.endpointUrl();
    if (!url) return;

    await this.deps.vault.setTokens(url, {
      accessToken,
      refreshToken,
      expiresAt: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
      userId: readUserIdClaim(accessToken),
    });
  }

  /**
   * Refresh ahead of expiry rather than on a 401. A 30-minute access token that lapses
   * mid-session would break a WebSocket whose connect ticket was minted from it, and a socket
   * already open never produces the 401 that a lazy refresh waits for.
   */
  private async scheduleProactiveRefresh(): Promise<void> {
    this.clearRefreshTimer();

    const tokens = await this.currentTokens();
    if (!tokens) return;

    const delay = msUntilProactiveRefresh(tokens.expiresAt, Date.now());
    this.refreshTimer = setTimeout(() => {
      void this.refreshNow();
    }, delay);
  }

  /**
   * The proactive refresh. It goes through the API client's {@link AuthenticatedApiClient.refreshSession}
   * rather than calling the token endpoint itself, so it shares one in-flight exchange with the
   * client's refresh-on-401 and inherits its rules: the refresh token presented is the one on disk
   * (another instance may have rotated it), a newer stored token is never overwritten, and tokens
   * are cleared only when the server rejects the refresh token.
   */
  private async refreshNow(): Promise<void> {
    this.refreshTimer = null;
    const api = this.api;
    const generation = this.signInGeneration;
    const tokens = await this.currentTokens();
    if (!api || generation !== this.signInGeneration) return;
    if (!tokens) {
      // Still signed-in, but the vault no longer holds this environment's tokens: another
      // instance sharing it signed out. Show signed-out rather than stopping the timer over
      // nothing, which would leave the UI signed-in until restart.
      this.endSession('the stored tokens were removed by another process', SIGNED_OUT_ELSEWHERE_MESSAGE);
      return;
    }

    try {
      await api.refreshSession(tokens.accessToken);
      if (api !== this.api || generation !== this.signInGeneration) return;
      this.refreshAttempt = 0;
      await this.scheduleProactiveRefresh();
    } catch (err) {
      // A sign-out during the exchange is the user's own doing, not a session that ended.
      if (api !== this.api || generation !== this.signInGeneration) return;
      // Revoked. When the server rejects the refresh token the client clears the vault and
      // reports it through handleTokensCleared itself. An empty vault with no such report means
      // another instance removed the tokens - a sign-out elsewhere that nothing else announces.
      if (err instanceof SessionRevokedError) {
        if (this.state.status === 'signed-in' && !(await this.currentTokens())) {
          this.endSession('the stored tokens were removed by another process', SIGNED_OUT_ELSEWHERE_MESSAGE);
        }
        return;
      }
      if (err instanceof NotAuthenticatedError) {
        // The vault emptied under this refresh - a sign-out in another instance sharing it.
        this.endSession('the stored tokens were removed by another process', SIGNED_OUT_ELSEWHERE_MESSAGE);
        return;
      }

      this.refreshAttempt += 1;
      this.deps.logger.warn(`AUTH: proactive refresh failed (attempt ${this.refreshAttempt}): ${describeFailure(err)}`);
      this.refreshTimer = setTimeout(() => {
        void this.refreshNow();
      }, msUntilRefreshRetry(this.refreshAttempt));
    }
  }

  /** The API client cleared the stored tokens because the server rejected the refresh token. */
  private handleTokensCleared(baseUrl: string, reason: string): void {
    // A client built for an environment the user has since left says nothing about this one.
    if (baseUrl !== this.endpointUrl()) return;
    this.endSession(reason);
  }

  /**
   * A request was refused even with a freshly refreshed token. The tokens stay in the vault, which
   * other instances share, but this one stops presenting them until the user signs in again.
   */
  private handleStillUnauthorized(baseUrl: string, reason: string): void {
    if (baseUrl !== this.endpointUrl() || this.state.status !== 'signed-in') return;
    const api = this.api;
    this.endSession(reason);
    void this.currentTokens().then(tokens => {
      if (api === this.api && this.state.reauthRequired) this.rejectedAccessToken = tokens?.accessToken ?? null;
    });
  }

  /**
   * Show signed-out after the session ended on its own, rather than staying signed-in over an
   * empty vault.
   *
   * A session that ends while the user is working becomes `reauthRequired`: the window stays on
   * the conversation (drafts, the thread, the failed turn) with one notice to sign in again, and
   * a session another instance stores meanwhile is picked up (see adoptStoredSession). One that
   * ends before the user ever got in, during restore or sign-in, shows the plain sign-in card.
   */
  private endSession(reason: string, message: string = SESSION_EXPIRED_MESSAGE): void {
    this.deps.logger.warn(`AUTH: signed out: ${reason}`);
    this.clearRefreshTimer();
    // A device flow already under way is the way back in; leave it to finish.
    if (this.state.busy === 'signing-in') return;

    const error = { message, remedy: 'retry-sign-in' as const };
    if (this.state.status === 'signed-in' || this.state.reauthRequired) {
      this.patch({ status: 'signed-out', busy: 'idle', pending: undefined, error, reauthRequired: true });
      return;
    }

    this.photoGeneration++;
    void this.forgetProfilePhoto();
    this.patch({ status: 'signed-out', busy: 'idle', user: undefined, pending: undefined, error });
  }

  /**
   * While waiting on re-authentication, carry on with a session another instance sharing the
   * vault signed in or refreshed. Event-driven (window focus, the sign-in action), never on a
   * timer: one small file read, nothing sent to the server unless there is a new token to try.
   * Resolves true when this instance is signed in again. Single flight: a click on Sign in in an
   * unfocused window fires focus too, and the second caller must wait on the first rather than
   * start a device flow over the session it is adopting.
   */
  adoptStoredSession(): Promise<boolean> {
    if (!this.adopting) {
      this.adopting = this.tryAdoptStoredSession().finally(() => {
        this.adopting = null;
      });
    }
    return this.adopting;
  }

  private async tryAdoptStoredSession(): Promise<boolean> {
    const url = this.endpointUrl();
    const waiting = () =>
      this.state.reauthRequired === true &&
      this.state.status === 'signed-out' &&
      this.state.busy === 'idle' &&
      url === this.endpointUrl();
    if (!waiting()) return false;

    const tokens = await this.deps.vault.reloadTokens(url);
    if (!tokens || tokens.accessToken === this.rejectedAccessToken || !waiting()) return false;

    this.deps.logger.warn('AUTH: adopting a session another instance stored');
    // Marked before the round trip: if it is refused, only a newer token is worth trying.
    this.rejectedAccessToken = tokens.accessToken;
    this.patch({ status: 'initializing', busy: 'restoring', error: undefined });
    await this.identify(tokens);
    return this.state.status === 'signed-in';
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private async tryOpenExternal(url: string): Promise<boolean> {
    if (!isExternallyOpenable(url)) {
      this.deps.logger.warn('AUTH: not opening a link that is not a web or mail address');
      return false;
    }
    try {
      await this.deps.openExternal(url);
      return true;
    } catch (err) {
      this.deps.logger.warn(`AUTH: could not open the browser: ${err instanceof Error ? err.message : 'unknown'}`);
      return false;
    }
  }

  private buildDeviceFlowClient(baseUrl: string): DeviceFlowClient {
    return (
      this.deps.createDeviceFlowClient?.(baseUrl) ??
      new DeviceFlowClient({ baseUrl, clientId: this.deps.clientId ?? DESKTOP_OAUTH_CLIENT_ID })
    );
  }

  /**
   * Every 401 refreshes once and retries once, through the client's single shared refresh, even
   * when the stored token has not expired by its own clock: the server stops accepting a token
   * early (a secret rotation, a tokenVersion bump), and treating that as transient left every
   * request failing until the user signed out by hand. 403 never refreshes - it means "not
   * allowed", which a new token cannot change - and nor does a 401 whose body says the credential
   * was accepted (see ./unauthorizedBody.ts).
   */
  private buildApiClient(baseUrl: string, tokenStore: TokenStore): AuthenticatedApiClient {
    const options: AuthenticatedApiClientOptions = {
      baseUrl,
      tokenStore,
      onTokensCleared: reason => this.handleTokensCleared(baseUrl, reason),
      onStillUnauthorized: reason => this.handleStillUnauthorized(baseUrl, reason),
      refreshUnexpiredOn401: true,
      isPassThrough401: isCredentialAccepted401,
      onRequestFailed: this.deps.onRequestFailed,
      oauthClient: this.loggedRefreshClient(this.buildDeviceFlowClient(baseUrl)),
      logger: this.deps.logger,
      timeoutMs: 30_000,
      headers: { 'User-Agent': this.deps.userAgent, 'X-B4M-Client': this.deps.userAgent },
      reauthMessages: {
        refreshFailed: SESSION_EXPIRED_MESSAGE,
        refreshUnavailable: 'Could not renew your session. Check your connection and try again.',
        stillUnauthorized: SESSION_EXPIRED_MESSAGE,
      },
    };
    return this.deps.createApiClient?.(options) ?? new AuthenticatedApiClient(options);
  }

  /** Every refresh exchange and its outcome, at warn so they reach the installed app's log. */
  private loggedRefreshClient(oauth: RefreshingOAuthClient): RefreshingOAuthClient {
    const logger = this.deps.logger;
    return {
      async refreshToken(refreshToken) {
        logger.warn('AUTH: refreshing the session');
        try {
          const response = await oauth.refreshToken(refreshToken);
          logger.warn('AUTH: session refresh succeeded');
          return response;
        } catch (err) {
          const status = httpStatus(err);
          logger.warn(
            status === 400 || status === 401
              ? `AUTH: session refresh rejected (HTTP ${status})`
              : `AUTH: session refresh failed, network or server: ${describeFailure(err)}`
          );
          throw err;
        }
      },
    };
  }

  private patch(changes: Partial<AuthState>): void {
    this.setState({ ...this.state, ...changes });
  }

  private setState(next: AuthState): void {
    if (
      next.environment.url !== this.state.environment.url ||
      next.status !== this.state.status ||
      next.user?.id !== this.state.user?.id
    )
      this.identityEpoch++;
    this.state = next;
    this.deps.onStateChanged(next);
  }
}

/**
 * Read the `id` claim from our own access token. Not a security decision: `userId` is only
 * the label the vault caches tokens under, so an unreadable payload simply yields no label.
 * The claim is never logged.
 */
function readUserIdClaim(accessToken: string): string {
  const payload = accessToken.split('.')[1];
  if (!payload) return '';

  try {
    const claims = z
      .object({ id: z.string() })
      .safeParse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
    return claims.success ? claims.data.id : '';
  } catch {
    return '';
  }
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * The account's stored profile picture, as it comes off `/api/identify`.
 *
 * `photoUrl` on the User entity, which is a bucket KEY (`profile-photos/<id>/<uuid>.png`),
 * not a loadable URL - resolving it is main's job, see ./profilePhoto.ts. Deliberately not
 * `avatarUrl`, which on that entity belongs to a Notion integration's owner.
 */
export function readPhotoSource(raw: Record<string, unknown> | null | undefined): string | undefined {
  return raw ? readString(raw, 'photoUrl') : undefined;
}

export function toDesktopUser(raw: Record<string, unknown> | null | undefined, fallbackId: string): DesktopUser {
  if (!raw) return { id: fallbackId };

  return {
    id: readString(raw, 'id') ?? readString(raw, '_id') ?? fallbackId,
    email: readString(raw, 'email'),
    username: readString(raw, 'username'),
    nickname: readString(raw, 'nickname'),
    ...(raw.isAdmin === true ? { isAdmin: true } : {}),
  };
}

/** The device grant's error codes are opaque slugs; translate the ones a user can act on. */
function signInErrorMessage(err: unknown): string {
  const status = httpStatus(err);

  // `client_id` is validated against a server-side allowlist, so a schema rejection at initiate
  // means that backend does not know this client - in practice one older than this client id
  // (Desktop or the headless host), not anything the user did. The raw axios "status code 422"
  // gives them nothing to act on.
  if (status === 400 || status === 422) {
    return 'This server did not accept this client. It may be running a version that predates it.';
  }

  if (status === 429) return 'Too many sign-in attempts. Wait a few minutes and try again.';

  const message = err instanceof Error ? err.message : '';
  if (message === 'User denied the authorization request') return 'The sign-in request was denied in the browser.';
  if (message === 'Authorization code has expired') return 'The sign-in code expired. Start again.';
  return message || 'Sign-in failed. Try again.';
}

/** Enough to diagnose a failed refresh from the log: the HTTP status or the error's own name. Never a token. */
function describeFailure(err: unknown): string {
  const status = httpStatus(err);
  if (status !== undefined) return `HTTP ${status}`;
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? `${err.name} ${code}` : err.name;
  }
  return 'unknown';
}

function httpStatus(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const response = (err as { response?: { status?: number } }).response;
  return typeof response?.status === 'number' ? response.status : undefined;
}
