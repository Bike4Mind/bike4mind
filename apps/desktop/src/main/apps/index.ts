import { join } from 'node:path';
import { app, BrowserWindow, ipcMain, net, protocol, screen, session as electronSession, type Session } from 'electron';
import { APP_URL_SCHEME } from '@bike4mind/common';
import { IPC_CHANNELS } from '@shared/ipc';
import type { AuthState } from '@shared/auth';
import type { AuthService } from '../auth/AuthService';
import { sessionScopeFor, sessionScopeKey } from '../chat/sessionScope';
import { trackMainWindowState } from '../mainWindowState';
import { privateFile } from '../privateFile';
import { appWindows, markInstalledAppWindow } from '../windows';
import { createAppRequestHandler, INSTALLED_APP_SCHEME_PRIVILEGES, isAllowedAppRequest } from './appProtocol';
import { AppSessionFactory, type AppSessionPort } from './appSessions';
import { AppBundleStore } from './bundleStore';
import { createDevFixtureServer } from './devFixtureServer';
import { createHttpInstalledAppsServer } from './httpServerClient';
import { AppIdentityRegistry } from './identity';
import { InstallCache } from './installCache';
import { registerInstalledAppsIpc } from './ipc';
import { PartitionCleanup } from './partitionCleanup';
import { InstalledAppRuntime } from './runtime';
import type { InstalledAppsServer } from './serverClient';
import { appWindowWebPreferences, AppWindowHost, type AppWindowPort, type AppWindowSpec } from './windowHost';
import { APP_WINDOW_MIN_SIZE, AppWindowStateStore } from './windowState';

// Attach points left for later work: a deep link (`open app <appId>` only) and a macOS launcher
// bundle both end in InstalledAppRuntime.open; an update flow replaces the record and calls it again.

/** Before `whenReady`, with the other schemes in main/index.ts. */
export function registerInstalledAppScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: APP_URL_SCHEME, privileges: INSTALLED_APP_SCHEME_PRIVILEGES }]);
}

/** Dev only: serve installed apps from a folder instead of the server (devFixtureServer.ts). */
const DEV_FIXTURES_ENV = 'B4M_DESKTOP_DEV_INSTALLED_APPS';

type ElectronAppSession = AppSessionPort & { readonly session: Session };

type InstalledAppsOptions = {
  auth: AuthService;
  userData: string;
  onAuthStateChanged(listener: (state: AuthState) => void): () => void;
};

/**
 * Wire the installed-app runtime. Its IPC is registered at once; calls wait for start-up, which
 * must finish deleting pending partitions before the first app session can exist.
 */
export function registerInstalledApps(options: InstalledAppsOptions): Promise<InstalledAppRuntime<ElectronAppSession>> {
  const identity = new AppIdentityRegistry();
  const ready = startInstalledApps(options, identity);
  registerInstalledAppsIpc({ ipcMain, identity, runtime: () => ready });
  return ready;
}

async function startInstalledApps(
  options: InstalledAppsOptions,
  identity: AppIdentityRegistry
): Promise<InstalledAppRuntime<ElectronAppSession>> {
  const root = join(options.userData, 'installed-apps');
  const partitions = new PartitionCleanup(
    privateFile(join(root, 'pending-partition-deletions.json')),
    join(options.userData, 'Partitions')
  );
  await partitions.runPending();

  const devFixtures = app.isPackaged ? undefined : process.env[DEV_FIXTURES_ENV];
  const server: InstalledAppsServer = devFixtures
    ? await createDevFixtureServer(devFixtures)
    : createHttpInstalledAppsServer({ getApiClient: () => options.auth.getApiClient(), fetch: url => net.fetch(url) });
  const signedInScope = devFixtures ? () => 'dev-fixtures' : () => scopeOf(options.auth.getState());

  const cache = new InstallCache(privateFile(join(root, 'records.json')));
  const windowStates = new AppWindowStateStore(join(root, 'windows.json'));
  await Promise.all([cache.load(), windowStates.load()]);

  const bundles = new AppBundleStore(join(root, 'bundles'), server);
  const preloadPath = join(__dirname, '../preload/installedApp.js');

  // The handler and the window host need the runtime, and it needs them; they reach it lazily.
  let runtime: InstalledAppRuntime<ElectronAppSession> | null = null;
  const sessions = new AppSessionFactory<ElectronAppSession>({
    fromPartition: partition => electronAppSession(electronSession.fromPartition(partition)),
    requestHandlerFor: appId =>
      createAppRequestHandler(appId, {
        activeBundle: id => runtime?.activeBundle(id) ?? null,
        readFile: (bundle, path) => bundles.readFile(bundle, path),
      }),
    isAllowedRequest: isAllowedAppRequest,
  });
  const windows = new AppWindowHost<ElectronAppSession>({
    createWindow: spec => createElectronAppWindow(spec, preloadPath),
    identity,
    onClosed: appId => runtime?.windowClosed(appId),
  });

  runtime = new InstalledAppRuntime<ElectronAppSession>({
    server,
    cache,
    bundles,
    sessions,
    windows,
    windowStates,
    partitions,
    signedInScope,
    isOnline: () => net.isOnline(),
    workAreas: () => screen.getAllDisplays().map(display => display.workArea),
    onChange: snapshot => {
      for (const window of appWindows()) window.webContents.send(IPC_CHANNELS.installedAppsChanged, snapshot);
    },
  });

  let scope = signedInScope();
  const live = runtime;
  options.onAuthStateChanged(() => {
    const next = signedInScope();
    if (next === scope) return;
    scope = next;
    live.closeAll();
    if (next !== null) void live.refresh();
  });
  if (scope !== null) void live.refresh();
  return live;
}

function scopeOf(state: AuthState): string | null {
  if (state.status !== 'signed-in') return null;
  const scope = sessionScopeFor(state);
  return scope ? sessionScopeKey(scope) : null;
}

function electronAppSession(session: Session): ElectronAppSession {
  return {
    session,
    handleScheme: (scheme, handler) => session.protocol.handle(scheme, handler),
    denyAllPermissions: () => {
      session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
      session.setPermissionCheckHandler(() => false);
      session.setDevicePermissionHandler(() => false);
      // An empty answer rejects the capture request.
      session.setDisplayMediaRequestHandler((_request, callback) => callback({}));
      // Unhandled, these pickers would select the first device on their own.
      session.on('select-hid-device', (event, _details, callback) => {
        event.preventDefault();
        callback();
      });
      session.on('select-serial-port', (event, _ports, _webContents, callback) => {
        event.preventDefault();
        callback('');
      });
      session.on('select-usb-device', (event, _details, callback) => {
        event.preventDefault();
        callback();
      });
    },
    blockDownloads: () => session.on('will-download', event => event.preventDefault()),
    restrictRequests: allow =>
      session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !allow(details.url) })),
    clearData: () => session.clearData(),
  };
}

function createElectronAppWindow(spec: AppWindowSpec<ElectronAppSession>, preloadPath: string): AppWindowPort {
  const window = new BrowserWindow({
    ...spec.placement.bounds,
    minWidth: APP_WINDOW_MIN_SIZE.width,
    minHeight: APP_WINDOW_MIN_SIZE.height,
    show: false,
    title: spec.title,
    webPreferences: { ...appWindowWebPreferences(preloadPath), session: spec.session.session },
  });
  markInstalledAppWindow(window);
  window.once('ready-to-show', () => (spec.placement.maximized ? window.maximize() : window.show()));
  trackMainWindowState(window, spec.stateSink);
  const contents = window.webContents;
  contents.on('select-bluetooth-device', (event, _devices, callback) => {
    event.preventDefault();
    callback('');
  });
  contents.on('will-attach-webview', event => event.preventDefault());

  return {
    webContentsId: contents.id,
    denyWindowOpen: () => contents.setWindowOpenHandler(() => ({ action: 'deny' })),
    guardNavigation: allow => {
      const guard = (details: { url: string; preventDefault(): void }) => {
        if (!allow(details.url)) details.preventDefault();
      };
      contents.on('will-navigate', guard);
      contents.on('will-redirect', guard);
      contents.on('will-frame-navigate', guard);
    },
    lockTitle: title => {
      window.on('page-title-updated', event => event.preventDefault());
      window.setTitle(title);
    },
    loadURL: url => window.loadURL(url),
    focus: () => {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    },
    close: () => {
      if (!window.isDestroyed()) window.close();
    },
    onClosed: listener => window.on('closed', listener),
  };
}
