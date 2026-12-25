import { join } from 'node:path';
import { app, ipcMain, net, protocol, shell, type WebContents } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import { TOWN_SCHEME } from '@shared/town';
import { onAuthStateChanged, type AuthService } from '../auth';
import { bobScopeKeyOf } from '../bob';
import { webLiveConnectUrl } from '../claudeImport/webLiveConnect';
import { openRuntimeSocket } from '../claudeImport/WebLiveSocket';
import { TownBundleStore, townDevDirectory } from './TownBundleStore';
import { TownLive } from './TownLive';
import { createTownRequestHandler } from './townProtocol';
import { TownService } from './TownService';
import { TownStorageOwner } from './townStorageReset';

/** The Town's scheme and IPC. Every call goes out from main over the session-bound client. After ready. */
export function registerTown(auth: AuthService, userData: string): void {
  const scopeKey = () => bobScopeKeyOf(auth.getState());
  /** Windows with the place on screen. */
  const viewers = new Set<WebContents>();
  const live = new TownLive({
    connectUrl: () => webLiveConnectUrl(auth.getSessionBoundApiClient()),
    createSocket: openRuntimeSocket,
    authExpiresAt: () => auth.accessTokenExpiresAt(),
    logger: console,
    send: event => {
      for (const viewer of viewers) viewer.send(IPC_CHANNELS.townLive, event);
    },
  });
  const service = new TownService({
    scopeKey,
    api: () => auth.getSessionBoundApiClient(),
    serverUrl: () => auth.getState().environment.url,
    store: new TownBundleStore(
      join(userData, 'town'),
      (url, init) => net.fetch(url, init),
      townDevDirectory(app.isPackaged)
    ),
    storageOwner: new TownStorageOwner(join(userData, 'town', 'storage-owner')),
    openExternal: url => void shell.openExternal(url),
    fetch: (url, init) => net.fetch(url, init),
  });

  onAuthStateChanged(() => {
    if (!service.scopeChanged()) return;
    viewers.clear();
    live.reset();
  });

  const hide = (viewer: WebContents) => {
    if (viewers.delete(viewer) && viewers.size === 0) live.setVisible(false);
  };
  const watched = new WeakSet<WebContents>();
  const setVisible = (viewer: WebContents, visible: boolean) => {
    if (!visible || !scopeKey()) return hide(viewer);
    if (!watched.has(viewer)) {
      watched.add(viewer);
      viewer.once('destroyed', () => hide(viewer));
      // A reloaded window says so again if it still shows the place.
      viewer.on('did-navigate', () => hide(viewer));
    }
    viewers.add(viewer);
    live.setVisible(true);
  };

  protocol.handle(
    TOWN_SCHEME,
    createTownRequestHandler({
      activeBundle: () => service.activeBundle(),
      readFile: (bundle, path) => service.readFile(bundle, path),
      storageReset: () => service.storageReset(),
    })
  );
  ipcMain.handle(IPC_CHANNELS.townAvailability, () => service.availability());
  ipcMain.handle(IPC_CHANNELS.townPrepare, () => service.prepare());
  ipcMain.handle(IPC_CHANNELS.townRequest, (_event, raw: unknown) => service.request(raw));
  ipcMain.handle(IPC_CHANNELS.townPortrait, (_event, raw: unknown) => service.portrait(raw));
  ipcMain.handle(IPC_CHANNELS.townOpenExternal, (_event, raw: unknown) => service.openExternal(raw));
  ipcMain.handle(IPC_CHANNELS.townSetVisible, (event, visible: unknown) => setVisible(event.sender, visible === true));
}
