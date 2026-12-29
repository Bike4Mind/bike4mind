import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@shared/ipc';
import { AppIdentityRegistry } from './identity';
import { registerInstalledAppsIpc, type InstalledAppsIpcDeps } from './ipc';
import type { AppSessionPort } from './appSessions';
import { appId, OBJECT_ID } from './__tests__/support';

type Listener = (event: unknown, ...args: unknown[]) => unknown;

function setUp() {
  const gated = new Map<string, Listener>();
  const ungated = new Map<string, Listener>();
  const identity = new AppIdentityRegistry();
  const runtime = {
    snapshot: vi.fn(() => ({ apps: [] })),
    refresh: vi.fn(async () => ({ apps: [] })),
    open: vi.fn(async () => ({ status: 'opened' as const })),
    uninstall: vi.fn(async () => ({ status: 'uninstalled' as const })),
    available: vi.fn(async () => true),
    install: vi.fn(async () => ({ status: 'installed' as const, appId: 'app-one' })),
    appInfo: vi.fn(() => ({
      appId: 'app-one',
      name: 'One',
      artifactId: OBJECT_ID,
      artifactVersion: 1,
      grantedCapabilities: [],
    })),
  };
  const deps: InstalledAppsIpcDeps<AppSessionPort> = {
    handle: (channel, listener) => gated.set(channel, listener as Listener),
    handleFromUntrustedRenderer: (channel, listener) => ungated.set(channel, listener as Listener),
    identity,
    runtime: async () => runtime as unknown as Awaited<ReturnType<InstalledAppsIpcDeps<AppSessionPort>['runtime']>>,
  };
  registerInstalledAppsIpc(deps);
  return { gated, ungated, identity, runtime };
}

describe('registerInstalledAppsIpc', () => {
  it("puts the main renderer's channels behind the gate and only the bridge past it", () => {
    const { gated, ungated } = setUp();
    expect([...gated.keys()].sort()).toEqual(
      [
        IPC_CHANNELS.installedAppsList,
        IPC_CHANNELS.installedAppsRefresh,
        IPC_CHANNELS.installedAppsAvailable,
        IPC_CHANNELS.installedAppsInstall,
        IPC_CHANNELS.installedAppsOpen,
        IPC_CHANNELS.installedAppsUninstall,
      ].sort()
    );
    expect([...ungated.keys()]).toEqual([IPC_CHANNELS.installedAppBridgeRequest]);
  });

  it('passes an id argument through as a string and nothing else', async () => {
    const { gated, runtime } = setUp();
    await gated.get(IPC_CHANNELS.installedAppsOpen)?.({}, 'app-one');
    await gated.get(IPC_CHANNELS.installedAppsUninstall)?.({}, { toString: () => 'app-one' });
    expect(runtime.open).toHaveBeenCalledWith('app-one');
    expect(runtime.uninstall).toHaveBeenCalledWith('');
  });

  it('passes the artifact id to available only when it is a string', async () => {
    const { gated, runtime } = setUp();
    await gated.get(IPC_CHANNELS.installedAppsAvailable)?.({}, 'art-1');
    expect(runtime.available).toHaveBeenLastCalledWith('art-1');
    await gated.get(IPC_CHANNELS.installedAppsAvailable)?.({}, 42);
    expect(runtime.available).toHaveBeenLastCalledWith(undefined);
  });

  it('passes only typed install fields to install', async () => {
    const { gated, runtime } = setUp();
    await gated.get(IPC_CHANNELS.installedAppsInstall)?.({}, { artifactId: 'a', artifactVersion: 2, grants: ['llm'] });
    expect(runtime.install).toHaveBeenLastCalledWith({ artifactId: 'a', artifactVersion: 2 });
    await gated.get(IPC_CHANNELS.installedAppsInstall)?.(
      {},
      { artifactId: 'a', artifactVersion: 2, name: 'Tips', icon: 7 }
    );
    expect(runtime.install).toHaveBeenLastCalledWith({ artifactId: 'a', artifactVersion: 2, name: 'Tips' });
    await gated.get(IPC_CHANNELS.installedAppsInstall)?.({}, null);
    expect(runtime.install).toHaveBeenLastCalledWith({ artifactId: '', artifactVersion: 0 });
  });

  it('answers the bridge only for a mapped installed-app main frame, as the app it is', async () => {
    const { ungated, identity, runtime } = setUp();
    const bridge = ungated.get(IPC_CHANNELS.installedAppBridgeRequest);
    identity.register(5, appId('app-one'));
    const request = { id: 'r1', method: 'app.info', apiVersion: 1, params: {}, appId: 'app-two' };

    const answered = await bridge?.(
      { sender: { id: 5 }, senderFrame: { parent: null, url: 'b4m-app://app-one/' } },
      request
    );
    expect(answered).toMatchObject({ ok: true, result: { appId: 'app-one' } });
    expect(runtime.appInfo).toHaveBeenCalledWith('app-one');

    for (const event of [
      { sender: { id: 6 }, senderFrame: { parent: null, url: 'b4m-app://app-one/' } },
      { sender: { id: 5 }, senderFrame: { parent: {}, url: 'b4m-app://app-one/' } },
      { sender: { id: 5 }, senderFrame: { parent: null, url: 'b4m-app://app-two/' } },
    ]) {
      await expect(bridge?.(event, request)).rejects.toThrow();
    }
  });
});
