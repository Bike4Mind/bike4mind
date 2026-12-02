import { APP_URL_SCHEME, type AppId } from '@bike4mind/common';

/** The partition an app's storage lives in; one per app, never shared. */
export function appPartition(appId: AppId): string {
  return `persist:app-${appId}`;
}

/** The directory Chromium keeps that partition in, relative to userData. */
export function appPartitionDirectoryName(appId: AppId): string {
  return `app-${appId}`;
}

/**
 * What the factory needs from an Electron session, phrased as the policy it applies. The
 * production adapter (electronAppSession in index.ts) maps each onto the Session API.
 */
export type AppSessionPort = {
  handleScheme(scheme: string, handler: (request: Request) => Promise<Response>): void;
  /** Deny every permission request and check, device access and display capture. */
  denyAllPermissions(): void;
  /** Cancel every download the page starts. */
  blockDownloads(): void;
  /** Cancel any request whose URL `allow` refuses: the network stays closed below the CSP too. */
  restrictRequests(allow: (url: string) => boolean): void;
  /** Clear storage, cache and everything else the session holds on disk. */
  clearData(): Promise<void>;
};

export type AppSessionFactoryDeps<S extends AppSessionPort> = {
  fromPartition(partition: string): S;
  requestHandlerFor(appId: AppId): (request: Request) => Promise<Response>;
  isAllowedRequest(appId: AppId, url: string): boolean;
};

/**
 * The one place an app's session is created. Electron's global `protocol.handle` serves only the
 * default session, so each app session gets its own `b4m-app` handler, and it, the permission
 * policy and the request filter are all installed here, before anything can load in it.
 */
export class AppSessionFactory<S extends AppSessionPort> {
  private readonly sessions = new Map<AppId, S>();

  constructor(private readonly deps: AppSessionFactoryDeps<S>) {}

  sessionFor(appId: AppId): S {
    const existing = this.sessions.get(appId);
    if (existing) return existing;
    const session = this.deps.fromPartition(appPartition(appId));
    session.handleScheme(APP_URL_SCHEME, this.deps.requestHandlerFor(appId));
    session.denyAllPermissions();
    session.blockDownloads();
    session.restrictRequests(url => this.deps.isAllowedRequest(appId, url));
    this.sessions.set(appId, session);
    return session;
  }

  /** Wipe the app's stored data. Creates (and so configures) the session if this run had none. */
  async clearData(appId: AppId): Promise<void> {
    await this.sessionFor(appId).clearData();
  }
}
