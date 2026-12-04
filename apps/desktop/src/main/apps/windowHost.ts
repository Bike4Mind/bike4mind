import { appIdFromUrl, appUrl, type AppId } from '@bike4mind/common';
import type { WindowStateSink } from '../mainWindowState';
import type { WindowBounds, WindowSize } from '../windowBounds';
import type { AppIdentityRegistry } from './identity';

/**
 * The webPreferences of every installed-app window. A function rather than inline options so
 * the isolation it promises is asserted by a test, not only by reading the adapter.
 */
export function appWindowWebPreferences(preloadPath: string) {
  return {
    preload: preloadPath,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webviewTag: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
    spellcheck: false,
    safeDialogs: true,
  } as const;
}

/** Whether `url` is inside `appId`'s own origin: the only place its window may navigate. */
export function isOwnAppUrl(appId: AppId, url: string): boolean {
  return appIdFromUrl(url) === appId;
}

export type AppWindowSpec<S> = {
  appId: AppId;
  /** The app's name; the OS title bar shows it marked as an installed app (appWindowTitle). */
  title: string;
  session: S;
  placement: { bounds: WindowSize | WindowBounds; maximized: boolean };
  stateSink: WindowStateSink;
};

/**
 * The OS title bar is the one part of an app window the page cannot draw over or change: it shows
 * the app's name and that it is an installed app, never the page's own title. In-window first-party
 * chrome (a toolbar, an origin badge) belongs with the install UI and would attach here.
 */
export function appWindowTitle(name: string): string {
  return `${name} - Bike4Mind app`;
}

/**
 * How loading the entry ended. `superseded`: the page started another main-frame navigation
 * before the entry finished (an inline `location.replace`, a link clicked mid-load), which Electron
 * reports as an aborted load. `currentUrl` is the page the window last committed.
 */
export type AppWindowLoad = { status: 'loaded' } | { status: 'superseded'; currentUrl: string };

/**
 * What the host needs from a BrowserWindow, as policy. The production adapter (appWindowPolicy.ts)
 * builds the window with appWindowWebPreferences and maps each method onto it.
 */
export type AppWindowPort = {
  readonly webContentsId: number;
  /** Deny every `window.open` and target=_blank. */
  denyWindowOpen(): void;
  /** Cancel any navigation, redirect or frame navigation whose URL `allow` refuses. */
  guardNavigation(allow: (url: string) => boolean): void;
  /** Keep the window titled with the app's name, whatever the page sets. */
  lockTitle(title: string): void;
  loadURL(url: string): Promise<AppWindowLoad>;
  focus(): void;
  /** Close now. The page gets no say: no unload handler can keep the window open. */
  destroy(): void;
  onClosed(listener: () => void): void;
};

export type AppWindowHostDeps<S> = {
  createWindow(spec: AppWindowSpec<S>): AppWindowPort;
  identity: AppIdentityRegistry;
  onClosed(appId: AppId): void;
};

export type AppWindowOpen = { status: 'opened' } | { status: 'failed'; message: string };

/** One window per app: opening a running app focuses it. */
export class AppWindowHost<S> {
  private readonly windows = new Map<AppId, AppWindowPort>();

  constructor(private readonly deps: AppWindowHostDeps<S>) {}

  isOpen(appId: AppId): boolean {
    return this.windows.has(appId);
  }

  openAppIds(): AppId[] {
    return [...this.windows.keys()];
  }

  /** Show the app at its manifest entry. Identity is mapped before the first byte can load. */
  async open(spec: AppWindowSpec<S>, entry: string): Promise<AppWindowOpen> {
    const existing = this.windows.get(spec.appId);
    if (existing) {
      existing.focus();
      return { status: 'opened' };
    }

    const window = this.deps.createWindow(spec);
    const { appId } = spec;
    this.deps.identity.register(window.webContentsId, appId);
    this.windows.set(appId, window);
    window.onClosed(() => {
      this.deps.identity.forget(window.webContentsId);
      if (this.windows.get(appId) === window) this.windows.delete(appId);
      this.deps.onClosed(appId);
    });
    window.denyWindowOpen();
    window.guardNavigation(url => isOwnAppUrl(appId, url));
    window.lockTitle(appWindowTitle(spec.title));

    try {
      const load = await window.loadURL(appUrl(appId, entry));
      if (load.status === 'loaded') return { status: 'opened' };
      // The guard only lets the page navigate within its own origin, so a superseded load that left
      // the window on an app URL is the app running. Anything else (a blocked redirect before the
      // entry committed, a window closed meanwhile) did not open it.
      if (this.windows.get(appId) === window && isOwnAppUrl(appId, load.currentUrl)) return { status: 'opened' };
      this.destroyIfCurrent(appId, window);
      return { status: 'failed', message: 'The app navigated away before its entry loaded' };
    } catch (error) {
      this.destroyIfCurrent(appId, window);
      return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Close the app's window because the runtime decided so (sign-out, account switch, uninstall,
   * revoke, a changed record). It is unmapped at once, so the app is not running from here on even
   * before Electron reports the window closed.
   */
  destroy(appId: AppId): void {
    const window = this.windows.get(appId);
    if (!window) return;
    this.windows.delete(appId);
    this.deps.identity.forget(window.webContentsId);
    window.destroy();
  }

  /** A load that settles late must not close a newer window opened for the same app meanwhile. */
  private destroyIfCurrent(appId: AppId, window: AppWindowPort): void {
    if (this.windows.get(appId) === window) this.destroy(appId);
  }

  destroyAll(): void {
    for (const appId of [...this.windows.keys()]) this.destroy(appId);
  }
}
