import { join } from 'node:path';
import { app, ipcMain, net, protocol, shell, type WebContents } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import { TOWN_SCHEME, type TownLiveEvent } from '@shared/town';
import { onAuthStateChanged, type AuthService } from '../auth';
import { bobScopeKeyOf } from '../bob';
import { webLiveConnectUrl } from '../claudeImport/webLiveConnect';
import { openRuntimeSocket } from '../claudeImport/WebLiveSocket';
import { TownBundleStore, townDevDirectory } from './TownBundleStore';
import { TownLive } from './TownLive';
import { createTownRequestHandler } from './townProtocol';
import { TownService } from './TownService';

/** Registers Town after ready and returns its shutdown callback. */
export function registerTown(auth: AuthService, userData: string): () => void {
  const service = new TownService({
    scopeKey: () => bobScopeKeyOf(auth.getState()),
    api: () => auth.getSessionBoundApiClient(),
    serverUrl: () => auth.getState().environment.url,
    store: new TownBundleStore(
      join(userData, 'town'),
      (url, init) => net.fetch(url, init),
      townDevDirectory(app.isPackaged)
    ),
    openExternal: url => shell.openExternal(url),
    fetch: (url, init) => net.fetch(url, init),
  });
  const viewers = new Map<WebContents, string>();
  const send = (viewer: WebContents, viewId: string, event: TownLiveEvent) => {
    if (!viewer.isDestroyed()) viewer.send(IPC_CHANNELS.townLive, viewId, event);
  };
  const live = new TownLive({
    connectUrl: () => webLiveConnectUrl(auth.getSessionBoundApiClient()),
    createSocket: openRuntimeSocket,
    authExpiresAt: () => auth.accessTokenExpiresAt(),
    logger: console,
    send: event => {
      for (const [viewer, viewId] of viewers) send(viewer, viewId, event);
    },
  });

  const unsubscribe = onAuthStateChanged(() => {
    if (!service.scopeChanged()) return;
    viewers.clear();
    live.reset();
  });

  const hide = (viewer: WebContents) => {
    if (viewers.delete(viewer) && viewers.size === 0) live.setVisible(false);
  };
  const watched = new WeakSet<WebContents>();
  const setVisible = (viewer: WebContents, viewId: unknown, visible: unknown) => {
    if (visible === false && viewers.get(viewer) === viewId) return hide(viewer);
    if (visible !== true || !service.isCurrentView(viewId) || viewer.isDestroyed()) return;
    if (!watched.has(viewer)) {
      watched.add(viewer);
      viewer.once('destroyed', () => hide(viewer));
      viewer.on('render-process-gone', () => hide(viewer));
      viewer.on('did-navigate', () => hide(viewer));
    }
    const joinExisting = viewers.size > 0 && !viewers.has(viewer);
    viewers.set(viewer, viewId);
    live.setVisible(true);
    if (joinExisting) send(viewer, viewId, live.connectionState());
  };

  protocol.handle(
    TOWN_SCHEME,
    createTownRequestHandler({
      activePage: () => service.activePage(),
      readFile: (active, path) => service.readFile(active, path),
    })
  );
  ipcMain.handle(IPC_CHANNELS.townAvailability, () => service.availability());
  ipcMain.handle(IPC_CHANNELS.townPrepare, () => service.prepare());
  ipcMain.handle(IPC_CHANNELS.townDownload, (_event, offerId: unknown) => service.download(offerId));
  ipcMain.handle(IPC_CHANNELS.townRequest, (_event, viewId: unknown, raw: unknown) => service.request(viewId, raw));
  ipcMain.handle(IPC_CHANNELS.townPortrait, (_event, viewId: unknown, raw: unknown) => service.portrait(viewId, raw));
  ipcMain.handle(IPC_CHANNELS.townOpenExternal, (_event, viewId: unknown, raw: unknown) =>
    service.openExternal(viewId, raw)
  );
  ipcMain.handle(IPC_CHANNELS.townSetVisible, (event, viewId: unknown, visible: unknown) =>
    setVisible(event.sender, viewId, visible)
  );
  return () => {
    unsubscribe();
    service.dispose();
    viewers.clear();
    live.reset();
  };
}
