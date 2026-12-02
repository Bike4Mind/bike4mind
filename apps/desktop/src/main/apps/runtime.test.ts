import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppId } from '@bike4mind/common';
import { describe, expect, it, vi } from 'vitest';
import type { PrivateFile } from '../privateFile';
import { AppSessionFactory, type AppSessionPort } from './appSessions';
import { AppBundleStore } from './bundleStore';
import { AppIdentityRegistry } from './identity';
import { InstallCache } from './installCache';
import { InstalledAppRuntime } from './runtime';
import { InstalledAppsServerError, type InstalledAppsServer } from './serverClient';
import {
  buildBundle,
  bundleResponse,
  DISABLED_STATUS,
  installRecord,
  REVOKED_STATUS,
  type BuiltBundle,
} from './__tests__/support';
import { AppWindowHost, type AppWindowPort } from './windowHost';

function memoryFile(): PrivateFile {
  let contents: string | null = null;
  return {
    read: async () => contents,
    write: async next => {
      contents = next;
    },
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

/**
 * The runtime over real collaborators (cache, bundle store on a temp dir, session factory, window
 * host, identity) with only Electron and the server faked.
 */
async function harness(options: {
  records: unknown[];
  bundles: Record<string, BuiltBundle>;
  responses?: Record<string, unknown>;
}) {
  let records = options.records;
  const server = {
    listInstalledApps: vi.fn<InstalledAppsServer['listInstalledApps']>(async () => ({
      data: records,
      next_cursor: null,
    })),
    revokeInstalledApp: vi.fn<InstalledAppsServer['revokeInstalledApp']>(async id => {
      records = records.map(record =>
        (record as { app_id: string }).app_id === id ? { ...(record as object), status: REVOKED_STATUS } : record
      );
      return {};
    }),
    fetchBundle: vi.fn<InstalledAppsServer['fetchBundle']>(async id => {
      if (options.responses && id in options.responses) return options.responses[id];
      const bundle = options.bundles[id];
      if (!bundle) throw new InstalledAppsServerError({ kind: 'http', status: 404, message: 'missing' });
      return bundleResponse(bundle);
    }),
    downloadFile: vi.fn<InstalledAppsServer['downloadFile']>(async url => {
      for (const bundle of Object.values(options.bundles)) {
        const download = bundle.downloads.find(candidate => candidate.url === url);
        const bytes = download && bundle.bytes.get(download.path);
        if (bytes) return bytes;
      }
      throw new Error('no download');
    }),
  };

  const sessions = new Map<string, AppSessionPort>();
  const sessionFactory = new AppSessionFactory<AppSessionPort>({
    fromPartition: partition => {
      const session: AppSessionPort = {
        handleScheme: vi.fn(),
        denyAllPermissions: vi.fn(),
        blockDownloads: vi.fn(),
        restrictRequests: vi.fn(),
        clearData: vi.fn(async () => undefined),
      };
      sessions.set(partition, session);
      return session;
    },
    requestHandlerFor: () => async () => new Response(''),
    isAllowedRequest: () => false,
  });

  const identity = new AppIdentityRegistry();
  const windowsByApp = new Map<string, AppWindowPort & { fireClosed(): void }>();
  let nextId = 1;
  let failLoads = false;
  let runtime: InstalledAppRuntime<AppSessionPort> | null = null;
  const windows = new AppWindowHost<AppSessionPort>({
    identity,
    onClosed: id => runtime?.windowClosed(id),
    createWindow: spec => {
      const listeners: (() => void)[] = [];
      const window = {
        webContentsId: nextId++,
        denyWindowOpen: vi.fn(),
        guardNavigation: vi.fn(),
        lockTitle: vi.fn(),
        loadURL: vi.fn(async () => {
          if (failLoads) throw new Error('ERR_FAILED');
        }),
        focus: vi.fn(),
        close: vi.fn(() => window.fireClosed()),
        onClosed: (listener: () => void) => listeners.push(listener),
        fireClosed: () => listeners.splice(0).forEach(listener => listener()),
      };
      windowsByApp.set(spec.appId, window);
      return window;
    },
  });

  const partitions = {
    schedule: vi.fn(async (_id: AppId) => undefined),
    cancel: vi.fn(async (_id: AppId) => undefined),
  };
  const windowStates = {
    placement: () => ({ bounds: { width: 800, height: 600 }, maximized: false }),
    sinkFor: () => ({ update: async () => undefined }),
    forget: vi.fn(async (_id: AppId) => undefined),
  };
  const state = { scope: 'scope-a' as string | null, online: true };
  const onChange = vi.fn();
  const cache = new InstallCache(memoryFile());
  const bundleStore = new AppBundleStore(await mkdtemp(join(tmpdir(), 'app-runtime-')), server);

  runtime = new InstalledAppRuntime<AppSessionPort>({
    server,
    cache,
    bundles: bundleStore,
    sessions: sessionFactory,
    windows,
    windowStates,
    partitions,
    signedInScope: () => state.scope,
    isOnline: () => state.online,
    workAreas: () => [],
    onChange,
  });

  return {
    runtime,
    server,
    sessions,
    identity,
    windowsByApp,
    partitions,
    windowStates,
    state,
    onChange,
    failNextLoads: () => {
      failLoads = true;
    },
  };
}

async function oneApp(recordOverrides: Record<string, unknown> = {}, manifest = {}): Promise<Harness> {
  const bundle = await buildBundle({ 'index.html': '<p>one</p>' }, manifest);
  return harness({
    records: [installRecord('app-one', bundle.descriptor.hash, recordOverrides)],
    bundles: { 'app-one': bundle },
  });
}

describe('InstalledAppRuntime.open', () => {
  it('opens an active, verified app and serves its bundle only while the window runs', async () => {
    const { runtime, windowsByApp, identity } = await oneApp();

    expect(await runtime.open('app-one')).toEqual({ status: 'opened' });
    expect(runtime.activeBundle('app-one' as AppId)).not.toBeNull();
    expect(runtime.appInfo('app-one' as AppId)).toMatchObject({
      appId: 'app-one',
      name: 'App app-one',
      artifactVersion: 3,
    });

    const window = windowsByApp.get('app-one');
    window?.fireClosed();
    expect(runtime.activeBundle('app-one' as AppId)).toBeNull();
    expect(runtime.appInfo('app-one' as AppId)).toBeNull();
    expect(identity.appOf(window?.webContentsId ?? -1)).toBeNull();
  });

  it('refuses when signed out', async () => {
    const h = await oneApp();
    h.state.scope = null;
    expect(await h.runtime.open('app-one')).toEqual({ status: 'refused', refusal: { reason: 'signed_out' } });
    expect(h.server.listInstalledApps).not.toHaveBeenCalled();
  });

  it('refuses when offline, and when the server cannot be reached', async () => {
    const h = await oneApp();
    h.state.online = false;
    expect(await h.runtime.open('app-one')).toEqual({ status: 'refused', refusal: { reason: 'offline' } });

    h.state.online = true;
    h.server.listInstalledApps.mockRejectedValueOnce(
      new InstalledAppsServerError({ kind: 'network', message: 'ENOTFOUND' })
    );
    expect(await h.runtime.open('app-one')).toEqual({ status: 'refused', refusal: { reason: 'offline' } });
  });

  it('refuses when the session was revoked on the server', async () => {
    const h = await oneApp();
    h.server.listInstalledApps.mockRejectedValueOnce(new InstalledAppsServerError({ kind: 'signed_out' }));
    expect(await h.runtime.open('app-one')).toEqual({ status: 'refused', refusal: { reason: 'signed_out' } });
  });

  it('refuses an app this account has not installed, and a malformed id', async () => {
    const h = await oneApp();
    expect(await h.runtime.open('app-nine')).toEqual({ status: 'refused', refusal: { reason: 'not_installed' } });
    expect(await h.runtime.open('../etc')).toEqual({ status: 'refused', refusal: { reason: 'not_installed' } });
  });

  it('refuses a revoked app with its reason, without fetching its bundle', async () => {
    const h = await oneApp({ status: REVOKED_STATUS });
    expect(await h.runtime.open('app-one')).toEqual({
      status: 'refused',
      refusal: { reason: 'revoked', detail: 'user_request' },
    });
    expect(h.server.fetchBundle).not.toHaveBeenCalled();
  });

  it('refuses a disabled app with its reason', async () => {
    const h = await oneApp({ status: DISABLED_STATUS });
    expect(await h.runtime.open('app-one')).toEqual({
      status: 'refused',
      refusal: { reason: 'disabled', detail: 'organization_setting' },
    });
  });

  it('refuses a record this client cannot fully read: unknown capability kind or unknown state', async () => {
    const hash = `sha256:${'b'.repeat(64)}`;
    const h = await harness({
      records: [
        installRecord('app-one', hash, {
          grants: [
            {
              capability: { kind: 'teleport' },
              granted_at: '2026-12-01T00:00:00.000Z',
              granted_by: { kind: 'system' },
              bundle_hash: hash,
            },
          ],
        }),
        installRecord('app-two', hash, { status: { state: 'hibernating' } }),
        installRecord('app-three', hash, { status: { state: 'disabled', reason: 'solar_flare' } }),
      ],
      bundles: {},
    });
    expect(await h.runtime.open('app-one')).toEqual({
      status: 'refused',
      refusal: { reason: 'unsupported', detail: 'record' },
    });
    expect(await h.runtime.open('app-two')).toEqual({
      status: 'refused',
      refusal: { reason: 'unsupported', detail: 'record' },
    });
    // An unknown reason still reads as disabled: the known part of the state wins.
    expect(await h.runtime.open('app-three')).toEqual({
      status: 'refused',
      refusal: { reason: 'disabled', detail: null },
    });
    expect(h.server.fetchBundle).not.toHaveBeenCalled();

    const snapshot = h.runtime.snapshot();
    expect(snapshot.apps.map(app => [app.appId, app.supported, app.runnable])).toEqual([
      ['app-one', false, false],
      ['app-two', false, false],
      ['app-three', false, false],
    ]);
  });

  it('refuses an app built for a bridge version this client does not speak', async () => {
    const h = await oneApp({}, { api_version: 9 });
    expect(await h.runtime.open('app-one')).toEqual({
      status: 'refused',
      refusal: { reason: 'unsupported', detail: 'api_version' },
    });
    expect(h.windowsByApp.size).toBe(0);
  });

  it('refuses an unverifiable bundle and opens no window', async () => {
    const bundle = await buildBundle({ 'index.html': '<p>one</p>' });
    const forged = { ...bundle.descriptor, manifest: { ...bundle.descriptor.manifest, name: 'Forged' } };
    const h = await harness({
      records: [installRecord('app-one', bundle.descriptor.hash)],
      bundles: { 'app-one': bundle },
      responses: { 'app-one': bundleResponse(bundle, forged) },
    });
    expect(await h.runtime.open('app-one')).toEqual({
      status: 'refused',
      refusal: { reason: 'unverifiable', detail: 'hash_mismatch' },
    });
    expect(h.windowsByApp.size).toBe(0);
    expect(h.runtime.activeBundle('app-one' as AppId)).toBeNull();
  });

  it('refuses as unavailable when the server errors or the window fails to load', async () => {
    const h = await oneApp();
    h.server.listInstalledApps.mockRejectedValueOnce(
      new InstalledAppsServerError({ kind: 'http', status: 500, message: 'x' })
    );
    expect(await h.runtime.open('app-one')).toEqual({
      status: 'refused',
      refusal: { reason: 'unavailable', detail: 'Server answered 500' },
    });

    h.failNextLoads();
    expect(await h.runtime.open('app-one')).toEqual({
      status: 'refused',
      refusal: { reason: 'unavailable', detail: 'ERR_FAILED' },
    });
    expect(h.runtime.activeBundle('app-one' as AppId)).toBeNull();
  });

  it('closes a running app once its record is no longer runnable', async () => {
    const bundle = await buildBundle({ 'index.html': '<p>one</p>' });
    let status: unknown = { state: 'active' };
    const h = await harness({ records: [], bundles: { 'app-one': bundle } });
    h.server.listInstalledApps.mockImplementation(async () => ({
      data: [installRecord('app-one', bundle.descriptor.hash, { status })],
      next_cursor: null,
    }));
    await h.runtime.open('app-one');
    status = DISABLED_STATUS;

    await h.runtime.refresh();

    expect(h.windowsByApp.get('app-one')?.close).toHaveBeenCalled();
    expect(h.runtime.activeBundle('app-one' as AppId)).toBeNull();
  });
});

describe('InstalledAppRuntime.uninstall', () => {
  it("revokes on the server and wipes only that app's local data", async () => {
    const one = await buildBundle({ 'index.html': 'one' });
    const two = await buildBundle({ 'index.html': 'two' });
    const h = await harness({
      records: [installRecord('app-one', one.descriptor.hash), installRecord('app-two', two.descriptor.hash)],
      bundles: { 'app-one': one, 'app-two': two },
    });
    await h.runtime.open('app-one');
    await h.runtime.open('app-two');

    expect(await h.runtime.uninstall('app-one')).toEqual({ status: 'uninstalled' });

    expect(h.server.revokeInstalledApp).toHaveBeenCalledWith('app-one');
    expect(h.windowsByApp.get('app-one')?.close).toHaveBeenCalled();
    expect(h.windowsByApp.get('app-two')?.close).not.toHaveBeenCalled();
    expect(h.sessions.get('persist:app-app-one')?.clearData).toHaveBeenCalledTimes(1);
    expect(h.sessions.get('persist:app-app-two')?.clearData).not.toHaveBeenCalled();
    expect(h.partitions.schedule.mock.calls).toEqual([['app-one']]);
    expect(h.windowStates.forget.mock.calls).toEqual([['app-one']]);
    expect(h.runtime.activeBundle('app-two' as AppId)).not.toBeNull();
    expect(await h.runtime.open('app-one')).toEqual({
      status: 'refused',
      refusal: { reason: 'revoked', detail: 'user_request' },
    });
  });

  it('removes a revoked app locally on any device once, when a refresh first sees it', async () => {
    const h = await oneApp({ status: REVOKED_STATUS });
    await h.runtime.refresh();
    await h.runtime.refresh();
    expect(h.partitions.schedule.mock.calls).toEqual([['app-one']]);
    expect(h.sessions.get('persist:app-app-one')?.clearData).toHaveBeenCalledTimes(1);
  });

  it('keeps local data when the server does not confirm the revoke', async () => {
    const h = await oneApp();
    h.server.revokeInstalledApp.mockRejectedValueOnce(
      new InstalledAppsServerError({ kind: 'http', status: 503, message: 'x' })
    );
    expect(await h.runtime.uninstall('app-one')).toEqual({
      status: 'failed',
      reason: 'unavailable',
      detail: 'Server answered 503',
    });
    expect(h.partitions.schedule).not.toHaveBeenCalled();

    h.state.scope = null;
    expect(await h.runtime.uninstall('app-one')).toEqual({ status: 'failed', reason: 'signed_out' });
  });
});

describe('InstalledAppRuntime.closeAll', () => {
  it('closes every app window and serves nothing afterwards', async () => {
    const h = await oneApp();
    await h.runtime.open('app-one');
    h.runtime.closeAll();
    expect(h.windowsByApp.get('app-one')?.close).toHaveBeenCalled();
    expect(h.runtime.activeBundle('app-one' as AppId)).toBeNull();
  });
});
