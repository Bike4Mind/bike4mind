import type { IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import type { InstalledAppsSnapshot } from '@shared/installedApps';
import { handleAppBridgeRequest, type AppBridgeContext } from './bridge';
import type { AppIdentityRegistry } from './identity';
import type { InstalledAppRuntime } from './runtime';
import type { AppSessionPort } from './appSessions';

type IpcMainLike = {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void;
};

export type InstalledAppsIpcDeps<S extends AppSessionPort> = {
  ipcMain: IpcMainLike;
  identity: AppIdentityRegistry;
  /** Resolves once start-up (partition cleanup, cache load) is done; calls before that wait. */
  runtime(): Promise<Pick<InstalledAppRuntime<S>, 'snapshot' | 'refresh' | 'open' | 'uninstall'> & AppBridgeContext>;
};

/**
 * Two surfaces on one ipcMain. The main renderer's (list, refresh, open, uninstall) refuses any
 * installed-app window, so an app can never manage apps. The bridge channel answers only
 * installed-app main frames, resolved from the sender (identity.ts).
 */
export function registerInstalledAppsIpc<S extends AppSessionPort>(deps: InstalledAppsIpcDeps<S>): void {
  const { ipcMain, identity, runtime } = deps;

  const fromHostRenderer = <T>(handler: (...args: unknown[]) => Promise<T> | T) => {
    return (event: IpcMainInvokeEvent, ...args: unknown[]): Promise<T> | T => {
      if (identity.isAppWebContents(event.sender.id)) throw new Error('Not available to installed apps');
      return handler(...args);
    };
  };
  type Runtime = Awaited<ReturnType<typeof runtime>>;
  const withRuntime =
    <T>(use: (ready: Runtime, ...args: unknown[]) => Promise<T> | T) =>
    async (...args: unknown[]): Promise<T> =>
      use(await runtime(), ...args);

  ipcMain.handle(
    IPC_CHANNELS.installedAppsList,
    fromHostRenderer(withRuntime((ready): InstalledAppsSnapshot => ready.snapshot()))
  );
  ipcMain.handle(IPC_CHANNELS.installedAppsRefresh, fromHostRenderer(withRuntime(ready => ready.refresh())));
  ipcMain.handle(
    IPC_CHANNELS.installedAppsOpen,
    fromHostRenderer(withRuntime((ready, appId) => ready.open(typeof appId === 'string' ? appId : '')))
  );
  ipcMain.handle(
    IPC_CHANNELS.installedAppsUninstall,
    fromHostRenderer(withRuntime((ready, appId) => ready.uninstall(typeof appId === 'string' ? appId : '')))
  );

  ipcMain.handle(IPC_CHANNELS.installedAppBridgeRequest, async (event, message) =>
    handleAppBridgeRequest(identity.resolveCaller(event), message, await runtime())
  );
}
