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
  title: string;
  session: S;
  placement: { bounds: WindowSize | WindowBounds; maximized: boolean };
  stateSink: WindowStateSink;
};

/**
 * What the host needs from a BrowserWindow, as policy. The production adapter (index.ts) builds
 * the window with appWindowWebPreferences and maps each method onto its webContents.
 */
export type AppWindowPort = {
  readonly webContentsId: number;
  /** Deny every `window.open` and target=_blank. */
  denyWindowOpen(): void;
  /** Cancel any navigation, redirect or frame navigation whose URL `allow` refuses. */
  guardNavigation(allow: (url: string) => boolean): void;
  /** Keep the window titled with the app's name, whatever the page sets. */
  lockTitle(title: string): void;
  loadURL(url: string): Promise<void>;
  focus(): void;
  close(): void;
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
    window.lockTitle(spec.title);

    try {
      await window.loadURL(appUrl(appId, entry));
      return { status: 'opened' };
    } catch (error) {
      window.close();
      return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
    }
  }

  close(appId: AppId): void {
    this.windows.get(appId)?.close();
  }

  closeAll(): void {
    for (const window of [...this.windows.values()]) window.close();
  }
}
