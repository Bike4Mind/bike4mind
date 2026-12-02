import {
  APP_BRIDGE_SUPPORTED_API_VERSIONS,
  isAppId,
  isInstalledAppRunnable,
  readInstalledAppListForClient,
  type AppContentHash,
  type AppId,
  type InstalledApp,
  type InstalledAppForClient,
} from '@bike4mind/common';
import type {
  InstalledAppLaunchRefusal,
  InstalledAppOpenResult,
  InstalledAppsSnapshot,
  InstalledAppSummary,
  InstalledAppUninstallResult,
} from '@shared/installedApps';
import { z } from 'zod';
import type { WindowBounds } from '../windowBounds';
import type { AppBridgeAppInfo } from './bridge';
import type { AppBundleStore, VerifiedAppBundle } from './bundleStore';
import type { AppSessionFactory, AppSessionPort } from './appSessions';
import { appIdOfEntry, stateOfEntry, type InstallCache } from './installCache';
import type { PartitionCleanup } from './partitionCleanup';
import { serverFailureOf, type InstalledAppsServer, type InstalledAppsServerFailure } from './serverClient';
import type { AppWindowHost } from './windowHost';
import type { AppWindowStateStore } from './windowState';

const RawPageSchema = z.object({ data: z.array(z.unknown()) });

/** A guard against a server that never ends its cursor chain. 100 per page. */
const MAX_LIST_PAGES = 50;

export type InstalledAppRuntimeDeps<S extends AppSessionPort> = {
  server: Pick<InstalledAppsServer, 'listInstalledApps' | 'revokeInstalledApp'>;
  cache: InstallCache;
  bundles: Pick<AppBundleStore, 'load' | 'prune'>;
  sessions: Pick<AppSessionFactory<S>, 'sessionFor' | 'clearData'>;
  windows: Pick<AppWindowHost<S>, 'open' | 'close' | 'closeAll' | 'isOpen' | 'openAppIds'>;
  windowStates: Pick<AppWindowStateStore, 'placement' | 'sinkFor' | 'forget'>;
  partitions: Pick<PartitionCleanup, 'schedule' | 'cancel'>;
  /** The signed-in session's scope key, or null when signed out. */
  signedInScope(): string | null;
  isOnline(): boolean;
  workAreas(): WindowBounds[];
  /** Called after anything a list would show changes. */
  onChange(snapshot: InstalledAppsSnapshot): void;
};

type RunningApp = { record: InstalledApp; bundle: VerifiedAppBundle };

type RefreshOutcome = { status: 'ok' } | { status: 'failed'; refusal: InstalledAppLaunchRefusal };

/**
 * The installed-app lifecycle: list, open, close, uninstall, and acting on what the server's
 * records say. Online and signed-in only: every launch re-reads the records first, so a revoke
 * or an organization switch-off takes effect at the next launch on every device.
 */
export class InstalledAppRuntime<S extends AppSessionPort> {
  private readonly running = new Map<AppId, RunningApp>();
  private readonly opening = new Map<AppId, Promise<InstalledAppOpenResult>>();

  constructor(private readonly deps: InstalledAppRuntimeDeps<S>) {}

  /** The bundle the scheme handler may serve for `appId`: only while its window is running. */
  activeBundle(appId: AppId): VerifiedAppBundle | null {
    return this.running.get(appId)?.bundle ?? null;
  }

  appInfo(appId: AppId): AppBridgeAppInfo | null {
    const app = this.running.get(appId);
    if (!app) return null;
    return {
      appId: app.record.app_id,
      name: app.record.name,
      artifactId: app.record.artifact_id,
      artifactVersion: app.record.artifact_version,
      grantedCapabilities: app.record.grants.map(grant => grant.capability),
    };
  }

  snapshot(): InstalledAppsSnapshot {
    const scope = this.deps.signedInScope();
    if (scope === null) return { apps: [] };
    const apps: InstalledAppSummary[] = [];
    for (const entry of this.deps.cache.list(scope)) {
      const appId = appIdOfEntry(entry);
      if (appId === null) continue;
      apps.push({
        appId,
        name: entry.compatibility === 'supported' ? entry.record.name : entry.name,
        state: stateOfEntry(entry),
        supported: entry.compatibility === 'supported',
        runnable: isInstalledAppRunnable(entry),
        running: this.deps.windows.isOpen(appId),
      });
    }
    return { apps };
  }

  /** Re-read the records from the server and act on them; the snapshot afterwards. */
  async refresh(): Promise<InstalledAppsSnapshot> {
    await this.refreshRecords();
    return this.snapshot();
  }

  open(rawAppId: string): Promise<InstalledAppOpenResult> {
    if (!isAppId(rawAppId)) return Promise.resolve(refused({ reason: 'not_installed' }));
    const appId = rawAppId;
    const inFlight = this.opening.get(appId);
    if (inFlight) return inFlight;
    const opening = this.openChecked(appId).finally(() => this.opening.delete(appId));
    this.opening.set(appId, opening);
    return opening;
  }

  async uninstall(rawAppId: string): Promise<InstalledAppUninstallResult> {
    const scope = this.deps.signedInScope();
    if (scope === null) return { status: 'failed', reason: 'signed_out' };
    if (!this.deps.isOnline()) return { status: 'failed', reason: 'offline' };
    if (!isAppId(rawAppId)) return { status: 'uninstalled' };
    const appId = rawAppId;

    try {
      await this.deps.server.revokeInstalledApp(appId);
    } catch (error) {
      const failure = serverFailureOf(error);
      // Already gone on the server: there is nothing left to revoke, only local data to remove.
      if (!(failure.kind === 'http' && failure.status === 404)) return uninstallFailure(failure);
    }
    await this.removeLocally(scope, appId);
    // Best effort: the record now reads revoked, and removeLocally has already run for it.
    await this.refreshRecords();
    return { status: 'uninstalled' };
  }

  close(appId: AppId): void {
    this.deps.windows.close(appId);
  }

  /** Signed out or switched account: no app may keep running under a session it does not own. */
  closeAll(): void {
    this.deps.windows.closeAll();
    this.running.clear();
    this.emit();
  }

  /** The window host reports a window gone; its bundle is no longer servable. */
  windowClosed(appId: AppId): void {
    this.running.delete(appId);
    this.emit();
  }

  private async openChecked(appId: AppId): Promise<InstalledAppOpenResult> {
    if (this.deps.signedInScope() === null) return refused({ reason: 'signed_out' });
    if (!this.deps.isOnline()) return refused({ reason: 'offline' });

    const refreshed = await this.refreshRecords();
    if (refreshed.status === 'failed') return refused(refreshed.refusal);
    const scope = this.deps.signedInScope();
    if (scope === null) return refused({ reason: 'signed_out' });

    const entry = this.deps.cache.find(scope, appId);
    if (!entry) return refused({ reason: 'not_installed' });
    const blocked = recordRefusal(entry);
    if (blocked) return refused(blocked);
    if (entry.compatibility !== 'supported') return refused({ reason: 'unsupported', detail: 'record' });
    const { record } = entry;

    const running = this.running.get(appId);
    if (running && this.deps.windows.isOpen(appId)) return this.showWindow(record, running.bundle);

    const loaded = await this.deps.bundles.load(appId, record.bundle_hash);
    if (loaded.status === 'refused') return refused(loaded.refusal);
    const { bundle } = loaded;
    if (!APP_BRIDGE_SUPPORTED_API_VERSIONS.includes(bundle.descriptor.manifest.api_version)) {
      return refused({ reason: 'unsupported', detail: 'api_version' });
    }
    // The world may have moved while the bundle downloaded.
    if (this.deps.signedInScope() !== scope) return refused({ reason: 'signed_out' });
    return this.showWindow(record, bundle);
  }

  private async showWindow(record: InstalledApp, bundle: VerifiedAppBundle): Promise<InstalledAppOpenResult> {
    const appId = record.app_id;
    await this.deps.partitions.cancel(appId);
    this.running.set(appId, { record, bundle });
    const opened = await this.deps.windows.open(
      {
        appId,
        title: record.name,
        session: this.deps.sessions.sessionFor(appId),
        placement: this.deps.windowStates.placement(appId, this.deps.workAreas()),
        stateSink: this.deps.windowStates.sinkFor(appId),
      },
      bundle.descriptor.manifest.entry
    );
    if (opened.status === 'failed') {
      this.running.delete(appId);
      this.emit();
      return refused({ reason: 'unavailable', detail: opened.message });
    }
    this.emit();
    return { status: 'opened' };
  }

  private async refreshRecords(): Promise<RefreshOutcome> {
    const scope = this.deps.signedInScope();
    if (scope === null) return { status: 'failed', refusal: { reason: 'signed_out' } };

    const records: unknown[] = [];
    let cursor: string | null = null;
    try {
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const page = await this.deps.server.listInstalledApps(cursor);
        // The contract's reader checks the envelope; the cache keeps the records raw and reads
        // each one itself (installCache.ts).
        cursor = readInstalledAppListForClient(page).next_cursor;
        records.push(...RawPageSchema.parse(page).data);
        if (cursor === null) break;
      }
    } catch (error) {
      return { status: 'failed', refusal: refusalForListFailure(error) };
    }

    if (this.deps.signedInScope() !== scope) return { status: 'failed', refusal: { reason: 'signed_out' } };
    const toRemove = await this.deps.cache.replace(scope, records);
    for (const appId of toRemove) await this.removeLocally(scope, appId);
    this.closeUnrunnable(scope);
    await this.pruneBundles(scope);
    this.emit();
    return { status: 'ok' };
  }

  /**
   * Remove everything this device holds for one app, and nothing of any other: its window, its
   * session's data now, and its partition directory at the next launch.
   */
  private async removeLocally(scope: string, appId: AppId): Promise<void> {
    this.deps.windows.close(appId);
    this.running.delete(appId);
    await this.deps.sessions.clearData(appId);
    await this.deps.partitions.schedule(appId);
    await this.deps.windowStates.forget(appId);
    await this.deps.cache.markRemoved(scope, appId);
  }

  /** A running app whose record stopped being runnable (disabled, say) is closed. */
  private closeUnrunnable(scope: string): void {
    for (const appId of this.deps.windows.openAppIds()) {
      const entry = this.deps.cache.find(scope, appId);
      if (!entry || !isInstalledAppRunnable(entry)) this.deps.windows.close(appId);
    }
  }

  private async pruneBundles(scope: string): Promise<void> {
    const keep = new Set<AppContentHash>();
    for (const entry of this.deps.cache.list(scope)) {
      if (entry.compatibility === 'supported' && entry.record.status.state !== 'revoked')
        keep.add(entry.record.bundle_hash);
    }
    for (const app of this.running.values()) keep.add(app.bundle.hash);
    try {
      await this.deps.bundles.prune(keep);
    } catch (error) {
      console.warn(`INSTALLED APPS: could not prune cached bundles: ${String(error)}`);
    }
  }

  private emit(): void {
    this.deps.onChange(this.snapshot());
  }
}

/** Why the record itself stops a launch, from its known state, before compatibility. */
function recordRefusal(entry: InstalledAppForClient): InstalledAppLaunchRefusal | null {
  if (entry.compatibility === 'supported') {
    const { status } = entry.record;
    if (status.state === 'revoked') return { reason: 'revoked', detail: status.reason };
    if (status.state === 'disabled') return { reason: 'disabled', detail: status.reason };
    return null;
  }
  // A record this client cannot read still says revoked or disabled when that part is known.
  if (entry.state === 'revoked') return { reason: 'revoked', detail: null };
  if (entry.state === 'disabled') return { reason: 'disabled', detail: null };
  return null;
}

function refusalForListFailure(error: unknown): InstalledAppLaunchRefusal {
  if (error instanceof z.ZodError) return { reason: 'unavailable', detail: 'Malformed list' };
  const failure = serverFailureOf(error);
  switch (failure.kind) {
    case 'signed_out':
      return { reason: 'signed_out' };
    // Online by the OS's account but the server is unreachable: as good as offline for a launch.
    case 'network':
      return { reason: 'offline' };
    case 'http':
      return { reason: 'unavailable', detail: `Server answered ${failure.status}` };
  }
}

function uninstallFailure(failure: InstalledAppsServerFailure): InstalledAppUninstallResult {
  switch (failure.kind) {
    case 'signed_out':
      return { status: 'failed', reason: 'signed_out' };
    case 'network':
      return { status: 'failed', reason: 'offline', detail: failure.message };
    case 'http':
      return { status: 'failed', reason: 'unavailable', detail: `Server answered ${failure.status}` };
  }
}

function refused(refusal: InstalledAppLaunchRefusal): InstalledAppOpenResult {
  return { status: 'refused', refusal };
}
