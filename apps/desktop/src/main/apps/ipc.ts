import type { IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import type { InstalledAppsSnapshot } from '@shared/installedApps';
import { handleAppBridgeRequest, type AppBridgeContext } from './bridge';
import type { AppIdentityRegistry } from './identity';
import type { InstalledAppRuntime } from './runtime';
import type { AppSessionPort } from './appSessions';

type InvokeListener = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

export type InstalledAppsIpcDeps<S extends AppSessionPort> = {
  /** The gated ipcMain: these handlers answer first-party windows only (main/ipcGate.ts). */
  handle(channel: string, listener: InvokeListener): void;
  /** Registers past the gate; for the bridge channel only (handleFromUntrustedRenderer). */
  handleFromUntrustedRenderer(channel: string, listener: InvokeListener): void;
  identity: AppIdentityRegistry;
  /** Resolves once start-up (partition cleanup, cache load) is done; calls before that wait. */
  runtime(): Promise<
    Pick<InstalledAppRuntime<S>, 'snapshot' | 'refresh' | 'available' | 'install' | 'open' | 'uninstall'> &
      AppBridgeContext
  >;
};

/**
 * Two surfaces. The main renderer's (list, refresh, availability, install, open, uninstall) sit behind the trusted-sender
 * gate like every other handler, so an installed app can never reach them. The bridge channel is
 * the one an installed app may call; it answers only an installed-app main frame, which it
 * resolves from the sender (identity.ts), and throws for anything else.
 */
export function registerInstalledAppsIpc<S extends AppSessionPort>(deps: InstalledAppsIpcDeps<S>): void {
  const { identity, runtime } = deps;
  const appIdArgument = (value: unknown) => (typeof value === 'string' ? value : '');

  deps.handle(IPC_CHANNELS.installedAppsList, async (): Promise<InstalledAppsSnapshot> => (await runtime()).snapshot());
  deps.handle(IPC_CHANNELS.installedAppsRefresh, async () => (await runtime()).refresh());
  deps.handle(IPC_CHANNELS.installedAppsAvailable, async (_event, artifactId) =>
    (await runtime()).available(typeof artifactId === 'string' ? artifactId : undefined)
  );
  deps.handle(IPC_CHANNELS.installedAppsInstall, async (_event, request) => {
    const { artifactId, artifactVersion, name, icon } = (request ?? {}) as Record<string, unknown>;
    return (await runtime()).install({
      artifactId: typeof artifactId === 'string' ? artifactId : '',
      artifactVersion: typeof artifactVersion === 'number' ? artifactVersion : 0,
      ...(typeof name === 'string' ? { name } : {}),
      ...(typeof icon === 'string' ? { icon } : {}),
    });
  });
  deps.handle(IPC_CHANNELS.installedAppsOpen, async (_event, appId) => (await runtime()).open(appIdArgument(appId)));
  deps.handle(IPC_CHANNELS.installedAppsUninstall, async (_event, appId) =>
    (await runtime()).uninstall(appIdArgument(appId))
  );

  deps.handleFromUntrustedRenderer(IPC_CHANNELS.installedAppBridgeRequest, async (event, message) =>
    handleAppBridgeRequest(identity.resolveCaller(event), message, await runtime())
  );
}
