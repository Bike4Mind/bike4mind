import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppId } from '@bike4mind/common';
import { describe, expect, it, vi } from 'vitest';
import type { PrivateFile } from '../privateFile';
import { AppSessionFactory, type AppSessionPort } from './appSessions';
import { appPartition, appSlot, scopeTagOf, type AppSlot } from './appSlot';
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
  OBJECT_ID,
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
    installApp: vi.fn<InstalledAppsServer['installApp']>(async request => {
      const [id, bundle] = Object.entries(options.bundles)[0];
      const record = installRecord(id, bundle.descriptor.hash, request);
      records = [...records, record];
      return record;
    }),
    fetchSettings: vi.fn<InstalledAppsServer['fetchSettings']>(async () => [
      { settingName: 'EnableInstalledApps', settingValue: 'true' },
    ]),
    fetchAvailability: vi.fn<InstalledAppsServer['fetchAvailability']>(async () => ({ available: true })),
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
  const configureSession = vi.fn(async (): Promise<void> => undefined);
  const sessionFactory = new AppSessionFactory<AppSessionPort>({
    fromPartition: partition => {
      const session: AppSessionPort = { clearData: vi.fn(async () => undefined) };
      sessions.set(partition, session);
      return session;
    },
    configure: configureSession,
  });

  const identity = new AppIdentityRegistry();
  const windowsByApp = new Map<string, FakeWindow>();
  // Electron reports a destroyed window closed later; the test decides when.
  const pendingCloses: (() => void)[] = [];
  let nextId = 1;
  let failLoads = false;
  let runtime: InstalledAppRuntime<AppSessionPort> | null = null;
  const windows = new AppWindowHost<AppSessionPort>({
    identity,
    onClosed: id => runtime?.windowClosed(id),
    createWindow: spec => {
      const listeners: (() => void)[] = [];
      const window: FakeWindow = {
        webContentsId: nextId++,
        denyWindowOpen: vi.fn(),
        guardNavigation: vi.fn(),
        lockTitle: vi.fn(),
        loadURL: vi.fn(async () => {
          if (failLoads) throw new Error('ERR_FAILED');
          return { status: 'loaded' as const };
        }),
        focus: vi.fn(),
        // The page has a beforeunload handler: a plain close() would leave it open.
        close: vi.fn(),
        destroy: vi.fn(() => pendingCloses.push(() => window.fireClosed())),
        onClosed: (listener: () => void) => {
          listeners.push(listener);
        },
        fireClosed: () => listeners.splice(0).forEach(listener => listener()),
      };
      windowsByApp.set(spec.appId, window);
      return window;
    },
  });

  const partitions = {
    schedule: vi.fn(async (_slot: AppSlot) => undefined),
    cancel: vi.fn(async (_slot: AppSlot) => undefined),
  };
  const windowStates = {
    placement: () => ({ bounds: { width: 800, height: 600 }, maximized: false }),
    sinkFor: () => ({ update: async () => undefined }),
    forget: vi.fn(async (_slot: AppSlot) => undefined),
  };
  const state = { scope: 'scope-a' as string | null, online: true, canOpenWindow: true };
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
    canOpenWindow: () => state.canOpenWindow,
    workAreas: () => [],
    onChange,
  });

  return {
    configureSession,
    runtime,
    server,
    sessions,
    identity,
    windowsByApp,
    partitions,
    windowStates,
    state,
    onChange,
    cache,
    bundleStore,
    setRecords: (next: unknown[]) => {
      records = next;
    },
    failNextLoads: () => {
      failLoads = true;
    },
    /** Electron reports every destroyed window closed. */
    flushCloses: () => pendingCloses.splice(0).forEach(close => close()),
  };
}

type FakeWindow = AppWindowPort & { close: ReturnType<typeof vi.fn>; fireClosed(): void };

/** The partition `id` uses under `scope`. */
function partitionOf(id: string, scope = 'scope-a'): string {
  return appPartition(appSlot(scopeTagOf(scope), id as AppId));
}

const slotIds = (calls: [AppSlot][]) => calls.map(([slot]) => slot.appId);

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>(settle => (resolve = settle));
  return { promise, resolve };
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

  it('keeps every installed app when the server list never ends, rather than reading it as uninstalls', async () => {
    const h = await oneApp();
    await h.runtime.open('app-one');
    h.server.listInstalledApps.mockClear();
    h.server.listInstalledApps.mockImplementation(async () => ({ data: [], next_cursor: 'more' }));

    await h.runtime.refresh();

    expect(h.server.listInstalledApps).toHaveBeenCalledTimes(50);
    expect(h.windowsByApp.get('app-one')?.destroy).not.toHaveBeenCalled();
    expect(h.sessions.get(partitionOf('app-one'))?.clearData).not.toHaveBeenCalled();
    expect(h.partitions.schedule).not.toHaveBeenCalled();
    expect(await h.runtime.open('app-one')).toEqual({
      status: 'refused',
      refusal: { reason: 'unavailable', detail: 'List did not end' },
    });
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

    expect(h.windowsByApp.get('app-one')?.destroy).toHaveBeenCalled();
    expect(h.runtime.activeBundle('app-one' as AppId)).toBeNull();
  });

  it('closes a running app whose record now pins another bundle or grants another capability set', async () => {
    const first = await buildBundle({ 'index.html': '<p>v1</p>' });
    const second = await buildBundle({ 'index.html': '<p>v2</p>' });
    const h = await harness({
      records: [installRecord('app-one', first.descriptor.hash)],
      bundles: { 'app-one': first },
    });

    await h.runtime.open('app-one');
    h.setRecords([installRecord('app-one', first.descriptor.hash, { name: 'Renamed' })]);
    await h.runtime.refresh();
    // Nothing the page runs under changed: it keeps running, and app.info reads the new record.
    expect(h.windowsByApp.get('app-one')?.destroy).not.toHaveBeenCalled();
    expect(h.runtime.appInfo('app-one' as AppId)?.name).toBe('Renamed');

    h.setRecords([installRecord('app-one', second.descriptor.hash)]);
    await h.runtime.refresh();
    expect(h.windowsByApp.get('app-one')?.destroy).toHaveBeenCalled();
    expect(h.runtime.activeBundle('app-one' as AppId)).toBeNull();

    h.flushCloses();
    const granted = installRecord('app-one', first.descriptor.hash, {
      grants: [
        {
          capability: { kind: 'notifications' },
          granted_at: '2026-12-01T00:00:00.000Z',
          granted_by: { kind: 'system' },
          bundle_hash: first.descriptor.hash,
        },
      ],
    });
    h.setRecords([installRecord('app-one', first.descriptor.hash)]);
    expect(await h.runtime.open('app-one')).toEqual({ status: 'opened' });
    h.setRecords([granted]);
    await h.runtime.refresh();
    expect(h.runtime.activeBundle('app-one' as AppId)).toBeNull();
  });

  it('does not open an app revoked while its bundle was downloading', async () => {
    const h = await oneApp();
    const fetched = deferred<void>();
    const original = h.server.fetchBundle.getMockImplementation();
    h.server.fetchBundle.mockImplementationOnce(async id => {
      await fetched.promise;
      return original?.(id);
    });

    const opening = h.runtime.open('app-one');
    await vi.waitFor(() => expect(h.server.fetchBundle).toHaveBeenCalled());
    await h.runtime.uninstall('app-one');
    fetched.resolve();

    expect(await opening).toEqual({ status: 'refused', refusal: { reason: 'revoked', detail: 'user_request' } });
    expect(h.windowsByApp.size).toBe(0);
    expect(h.runtime.activeBundle('app-one' as AppId)).toBeNull();
  });

  it('does not open an app whose account signed out while it was opening', async () => {
    const h = await oneApp();
    const fetched = deferred<void>();
    const original = h.server.fetchBundle.getMockImplementation();
    h.server.fetchBundle.mockImplementationOnce(async id => {
      await fetched.promise;
      return original?.(id);
    });

    const opening = h.runtime.open('app-one');
    await vi.waitFor(() => expect(h.server.fetchBundle).toHaveBeenCalled());
    h.runtime.closeAll();
    fetched.resolve();

    expect(await opening).toEqual({ status: 'refused', refusal: { reason: 'signed_out' } });
    expect(h.windowsByApp.size).toBe(0);
  });

  it('refuses an in-flight open when quit starts and allows a retry if quit is canceled', async () => {
    const h = await oneApp();
    const partitionReady = deferred<undefined>();
    h.partitions.cancel.mockReturnValueOnce(partitionReady.promise);

    const opening = h.runtime.open('app-one');
    await vi.waitFor(() => expect(h.partitions.cancel).toHaveBeenCalledOnce());
    h.state.canOpenWindow = false;
    partitionReady.resolve(undefined);

    expect(await opening).toEqual({
      status: 'refused',
      refusal: { reason: 'unavailable', detail: 'Desktop is quitting' },
    });
    expect(h.windowsByApp.size).toBe(0);

    h.state.canOpenWindow = true;
    expect(await h.runtime.open('app-one')).toEqual({ status: 'opened' });
  });

  it('refuses an open when quit starts while the app session is being set up', async () => {
    const h = await oneApp();
    const configured = deferred<void>();
    h.configureSession.mockReturnValueOnce(configured.promise);

    const opening = h.runtime.open('app-one');
    await vi.waitFor(() => expect(h.configureSession).toHaveBeenCalledOnce());
    h.state.canOpenWindow = false;
    configured.resolve();

    expect(await opening).toEqual({
      status: 'refused',
      refusal: { reason: 'unavailable', detail: 'Desktop is quitting' },
    });
    expect(h.windowsByApp.size).toBe(0);
  });

  it("keeps a reopened app running when its old window's close is reported late", async () => {
    const h = await oneApp();
    await h.runtime.open('app-one');
    const first = h.windowsByApp.get('app-one');
    h.runtime.closeAll();
    expect(await h.runtime.open('app-one')).toEqual({ status: 'opened' });
    expect(h.windowsByApp.get('app-one')).not.toBe(first);

    h.flushCloses();

    expect(h.runtime.activeBundle('app-one' as AppId)).not.toBeNull();
    expect(h.runtime.snapshot().apps[0]?.running).toBe(true);
  });
});

describe('InstalledAppRuntime scopes', () => {
  it("keeps each account's copy of the same app id in its own partition", async () => {
    const h = await oneApp();
    await h.runtime.open('app-one');
    h.runtime.closeAll();
    h.flushCloses();

    h.state.scope = 'scope-b';
    await h.runtime.open('app-one');
    expect(h.sessions.has(partitionOf('app-one', 'scope-a'))).toBe(true);
    expect(h.sessions.has(partitionOf('app-one', 'scope-b'))).toBe(true);

    expect(await h.runtime.uninstall('app-one')).toEqual({ status: 'uninstalled' });
    expect(h.sessions.get(partitionOf('app-one', 'scope-b'))?.clearData).toHaveBeenCalledTimes(1);
    expect(h.sessions.get(partitionOf('app-one', 'scope-a'))?.clearData).not.toHaveBeenCalled();
    expect(h.partitions.schedule.mock.calls.map(([slot]) => slot.key)).toEqual([
      appSlot(scopeTagOf('scope-b'), 'app-one' as AppId).key,
    ]);
    // Scope A's records are untouched by B's uninstall.
    expect(h.cache.find('scope-a', 'app-one' as AppId)).toMatchObject({ compatibility: 'supported' });
  });
});

describe('InstalledAppRuntime.uninstall', () => {
  it('still schedules the partition and forgets the app when the live clear fails', async () => {
    const one = await buildBundle({ 'index.html': 'one' });
    const h = await harness({ records: [installRecord('app-one', one.descriptor.hash)], bundles: { 'app-one': one } });
    await h.runtime.open('app-one');
    const session = h.sessions.get(partitionOf('app-one'));
    if (!session) throw new Error('app-one has no session');
    vi.mocked(session.clearData).mockRejectedValueOnce(new Error('EBUSY'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await h.runtime.uninstall('app-one')).toEqual({ status: 'uninstalled' });

    expect(slotIds(h.partitions.schedule.mock.calls)).toEqual(['app-one']);
    expect(slotIds(h.windowStates.forget.mock.calls)).toEqual(['app-one']);
    expect(await h.runtime.open('app-one')).toMatchObject({ status: 'refused' });
    warn.mockRestore();
  });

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
    expect(h.windowsByApp.get('app-one')?.destroy).toHaveBeenCalled();
    expect(h.windowsByApp.get('app-two')?.destroy).not.toHaveBeenCalled();
    expect(h.sessions.get(partitionOf('app-one'))?.clearData).toHaveBeenCalledTimes(1);
    expect(h.sessions.get(partitionOf('app-two'))?.clearData).not.toHaveBeenCalled();
    expect(slotIds(h.partitions.schedule.mock.calls)).toEqual(['app-one']);
    expect(slotIds(h.windowStates.forget.mock.calls)).toEqual(['app-one']);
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
    expect(slotIds(h.partitions.schedule.mock.calls)).toEqual(['app-one']);
    expect(h.sessions.get(partitionOf('app-one'))?.clearData).toHaveBeenCalledTimes(1);
  });

  it('refuses a malformed id without calling the server', async () => {
    const h = await oneApp();
    expect(await h.runtime.uninstall('../etc')).toEqual({ status: 'failed', reason: 'not_installed' });
    expect(h.server.revokeInstalledApp).not.toHaveBeenCalled();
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

  it('drops a queued uninstall if the account changes before it starts', async () => {
    const h = await oneApp();
    const page = deferred<unknown>();
    const listing = deferred<void>();
    h.server.listInstalledApps.mockImplementationOnce(() => {
      listing.resolve();
      return page.promise;
    });
    const refresh = h.runtime.refresh();
    await listing.promise;
    const uninstall = h.runtime.uninstall('app-one');
    h.state.scope = 'scope-b';
    h.runtime.closeAll();
    page.resolve({ data: [], next_cursor: null });

    await refresh;
    expect(await uninstall).toEqual({ status: 'failed', reason: 'signed_out' });
    expect(h.server.revokeInstalledApp).not.toHaveBeenCalled();
    expect(h.partitions.schedule).not.toHaveBeenCalled();
  });
});

describe('InstalledAppRuntime.install', () => {
  const request = { artifactId: OBJECT_ID, artifactVersion: 3 };
  const empty = async () => {
    const bundle = await buildBundle({ 'index.html': 'one' });
    return harness({ records: [], bundles: { 'app-one': bundle } });
  };

  it('refuses an unusable name or icon without calling the server', async () => {
    const h = await empty();
    for (const choice of [{ name: ' ' }, { icon: 'A' }]) {
      expect(await h.runtime.install({ ...request, ...choice })).toMatchObject({ reason: 'not_installable' });
    }
    expect(h.server.installApp).not.toHaveBeenCalled();
  });

  it('sends a chosen name and icon and lists them', async () => {
    const h = await empty();
    await h.runtime.install({ ...request, name: 'Tips', icon: '\u{1F680}' });
    expect(h.server.installApp).toHaveBeenCalledWith(expect.objectContaining({ name: 'Tips', icon: '\u{1F680}' }));
    expect(h.runtime.snapshot().apps).toEqual([expect.objectContaining({ icon: '\u{1F680}' })]);
  });

  it('installs with no grants and lists the new app with what it was granted', async () => {
    const h = await empty();
    expect(await h.runtime.install(request)).toEqual({ status: 'installed', appId: 'app-one' });
    expect(h.server.installApp).toHaveBeenCalledWith({ artifact_id: OBJECT_ID, artifact_version: 3, grants: [] });
    expect(h.runtime.snapshot().apps).toEqual([
      expect.objectContaining({ artifactId: OBJECT_ID, artifactVersion: 3, grants: [], declined: [] }),
    ]);
  });

  it.each([
    [403, 'forbidden'],
    [404, 'not_found'],
    [409, 'conflict'],
    [422, 'not_installable'],
    [429, 'rate_limited'],
    [500, 'unavailable'],
  ])('names a %i refusal %s and keeps the server sentence', async (status, reason) => {
    const h = await empty();
    h.server.installApp.mockRejectedValueOnce(
      new InstalledAppsServerError({ kind: 'http', status, message: 'x', serverMessage: 'Because' })
    );
    expect(await h.runtime.install(request)).toEqual({ status: 'failed', reason, detail: 'Because' });
  });

  it('never calls the server when signed out, offline or given no artifact', async () => {
    const h = await empty();
    expect(await h.runtime.install({ artifactId: '', artifactVersion: 0 })).toMatchObject({ reason: 'not_found' });
    h.state.online = false;
    expect(await h.runtime.install(request)).toMatchObject({ reason: 'offline' });
    h.state.scope = null;
    expect(await h.runtime.install(request)).toMatchObject({ reason: 'signed_out' });
    expect(h.server.installApp).not.toHaveBeenCalled();
  });
});

describe('InstalledAppRuntime list after a change', () => {
  const request = { artifactId: OBJECT_ID, artifactVersion: 3 };
  const listDown = () => new InstalledAppsServerError({ kind: 'http', status: 503, message: 'x' });
  const ids = (h: Harness) => h.runtime.snapshot().apps.map(app => app.appId);

  it('shows an install and drops an uninstall even when the re-read fails', async () => {
    const bundle = await buildBundle({ 'index.html': 'one' });
    const h = await harness({ records: [], bundles: { 'app-one': bundle } });
    h.server.listInstalledApps.mockRejectedValueOnce(listDown());
    await h.runtime.install(request);
    expect(ids(h)).toEqual(['app-one']);
    await h.runtime.open('app-one');
    const prune = vi.spyOn(h.bundleStore, 'prune');

    h.server.listInstalledApps.mockRejectedValueOnce(listDown());
    await h.runtime.uninstall('app-one');
    expect(ids(h)).toEqual([]);
    expect(prune).toHaveBeenCalledWith(new Set());
  });

  it.each([
    ['a 409', new InstalledAppsServerError({ kind: 'http', status: 409, message: 'x' }), 1],
    ['a lost answer', new InstalledAppsServerError({ kind: 'network', message: 'x' }), 1],
    ['a 403', new InstalledAppsServerError({ kind: 'http', status: 403, message: 'x' }), 0],
  ])('re-reads after %s only when the install may exist', async (_label, error, reads) => {
    const h = await oneApp();
    h.server.installApp.mockRejectedValueOnce(error);
    await h.runtime.install(request);
    expect(h.server.listInstalledApps).toHaveBeenCalledTimes(reads);
  });

  it('drops the answer of an install whose account signed out while it ran', async () => {
    const h = await oneApp();
    h.server.installApp.mockImplementationOnce(async () => {
      h.state.scope = null;
      return {};
    });
    expect(await h.runtime.install(request)).toEqual({ status: 'failed', reason: 'signed_out' });
    expect(h.server.listInstalledApps).not.toHaveBeenCalled();
  });

  it('drops the answer even if the original account signs back in before it arrives', async () => {
    const h = await oneApp();
    const record = await h.server.installApp({ artifact_id: OBJECT_ID, artifact_version: 3, grants: [] });
    const response = deferred<unknown>();
    h.server.installApp.mockReturnValueOnce(response.promise);
    const install = h.runtime.install(request);
    h.state.scope = null;
    h.runtime.closeAll();
    h.state.scope = 'scope-a';
    h.runtime.closeAll();
    response.resolve(record);

    expect(await install).toEqual({ status: 'failed', reason: 'signed_out' });
    expect(ids(h)).toEqual([]);
    expect(h.server.listInstalledApps).not.toHaveBeenCalled();
  });
});

describe('InstalledAppRuntime.available', () => {
  it('follows the server setting and reads every failure as off', async () => {
    const h = await oneApp();
    expect(await h.runtime.available()).toBe(true);
    for (const rows of [[], [{ settingName: 'EnableInstalledApps', settingValue: false }], null]) {
      h.server.fetchSettings.mockResolvedValueOnce(rows);
      expect(await h.runtime.available()).toBe(false);
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.server.fetchSettings.mockRejectedValueOnce(new Error('down'));
    expect(await h.runtime.available()).toBe(false);
    warn.mockRestore();
    h.state.scope = null;
    expect(await h.runtime.available()).toBe(false);
  });
});

describe('InstalledAppRuntime.available for one artifact', () => {
  const httpError = (status: number) => new InstalledAppsServerError({ kind: 'http', status, message: 'refused' });

  it("takes the server's answer over the platform setting", async () => {
    const h = await oneApp();
    h.server.fetchSettings.mockResolvedValue([]);
    expect(await h.runtime.available('art-1')).toBe(true);
    expect(h.server.fetchAvailability).toHaveBeenCalledWith('art-1');
    h.server.fetchAvailability.mockResolvedValueOnce({ available: false });
    expect(await h.runtime.available('art-1')).toBe(false);
  });

  it.each([404, 405])('follows the platform setting on a server without the route (%i)', async status => {
    const h = await oneApp();
    h.server.fetchAvailability.mockRejectedValue(httpError(status));
    expect(await h.runtime.available('art-1')).toBe(true);
    h.server.fetchSettings.mockResolvedValueOnce([]);
    expect(await h.runtime.available('art-1')).toBe(false);
  });

  it('reads any other failure or an unrecognized answer as off', async () => {
    const h = await oneApp();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.server.fetchAvailability.mockRejectedValueOnce(httpError(500));
    expect(await h.runtime.available('art-1')).toBe(false);
    h.server.fetchAvailability.mockResolvedValueOnce({});
    expect(await h.runtime.available('art-1')).toBe(false);
    warn.mockRestore();
    h.state.scope = null;
    expect(await h.runtime.available('art-1')).toBe(false);
  });
});

describe('InstalledAppRuntime.closeAll', () => {
  it('closes every app window, even one whose page would refuse a close, and serves nothing afterwards', async () => {
    const h = await oneApp();
    await h.runtime.open('app-one');
    const window = h.windowsByApp.get('app-one');
    h.runtime.closeAll();
    expect(window?.destroy).toHaveBeenCalled();
    expect(window?.close).not.toHaveBeenCalled();
    expect(h.runtime.activeBundle('app-one' as AppId)).toBeNull();
    expect(h.runtime.snapshot().apps[0]?.running).toBe(false);
  });
});
