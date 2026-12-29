import {
  APP_BRIDGE_SUPPORTED_API_VERSIONS,
  InstallAppRequestSchema,
  InstalledAppAvailabilitySchema,
  isAppId,
  isInstalledAppRunnable,
  readInstalledAppForClient,
  readInstalledAppListForClient,
  type AppId,
  type InstalledApp,
  type InstalledAppForClient,
} from '@bike4mind/common';
import type {
  InstalledAppInstallFailureReason,
  InstalledAppInstallRequest,
  InstalledAppInstallResult,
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
import { appSlot, scopeTagOf, type AppSlot } from './appSlot';
import { appIdOfEntry, stateOfEntry, type InstallCache } from './installCache';
import type { PartitionCleanup } from './partitionCleanup';
import { serverFailureOf, type InstalledAppsServer, type InstalledAppsServerFailure } from './serverClient';
import type { AppWindowHost } from './windowHost';
import type { AppWindowStateStore } from './windowState';

const RawPageSchema = z.object({ data: z.array(z.unknown()) });
const SettingRowsSchema = z.array(z.object({ settingName: z.string(), settingValue: z.unknown() }));

/** A guard against a server that never ends its cursor chain. 100 per page. */
const MAX_LIST_PAGES = 50;

export type InstalledAppRuntimeDeps<S extends AppSessionPort> = {
  server: Pick<
    InstalledAppsServer,
    'listInstalledApps' | 'installApp' | 'fetchSettings' | 'fetchAvailability' | 'revokeInstalledApp'
  >;
  cache: InstallCache;
  bundles: Pick<AppBundleStore, 'load' | 'prune'>;
  sessions: Pick<AppSessionFactory<S>, 'sessionFor' | 'clearData'>;
  windows: Pick<AppWindowHost<S>, 'open' | 'destroy' | 'destroyAll' | 'isOpen' | 'openAppIds'>;
  windowStates: Pick<AppWindowStateStore, 'placement' | 'sinkFor' | 'forget'>;
  partitions: Pick<PartitionCleanup, 'schedule' | 'cancel'>;
  /** The signed-in session's scope key, or null when signed out. */
  signedInScope(): string | null;
  isOnline(): boolean;
  canOpenWindow(): boolean;
  workAreas(): WindowBounds[];
  /** Called after anything a list would show changes. */
  onChange(snapshot: InstalledAppsSnapshot): void;
};

type RunningApp = { slot: AppSlot; record: InstalledApp; bundle: VerifiedAppBundle };

type RefreshOutcome = { status: 'ok' } | { status: 'failed'; refusal: InstalledAppLaunchRefusal };

/**
 * The installed-app lifecycle: list, install, open, uninstall, and acting on what the server's records say.
 * Online and signed-in only: every launch re-reads the records first, so a revoke or an
 * organization switch-off takes effect at the next launch on every device, and every refresh
 * applies to running apps too (closeUnrunnable).
 *
 * Steps that read or change the records and what follows from them (a refresh, an uninstall, the
 * commit of an open) run one at a time (exclusive), so an open cannot show a window for a record a
 * concurrent refresh has just revoked. closeAll is synchronous and bumps `generation`, which an
 * open in flight checks before it commits.
 */
export class InstalledAppRuntime<S extends AppSessionPort> {
  private readonly running = new Map<AppId, RunningApp>();
  private readonly opening = new Map<AppId, Promise<InstalledAppOpenResult>>();
  private queue: Promise<unknown> = Promise.resolve();
  private generation = 0;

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
      const record = entry.compatibility === 'supported' ? entry.record : null;
      apps.push({
        appId,
        name: entry.compatibility === 'supported' ? entry.record.name : entry.name,
        icon: record?.icon ?? null,
        state: stateOfEntry(entry),
        supported: entry.compatibility === 'supported',
        runnable: isInstalledAppRunnable(entry),
        running: this.deps.windows.isOpen(appId),
        artifactId: record?.artifact_id ?? null,
        artifactVersion: record?.artifact_version ?? null,
        grants: record?.grants.map(grant => grant.capability.kind) ?? [],
        declined: record?.declined.map(decline => decline.capability.kind) ?? [],
      });
    }
    return { apps };
  }

  /** Re-read the records from the server and act on them; the snapshot afterwards. */
  async refresh(): Promise<InstalledAppsSnapshot> {
    await this.refreshRecords();
    return this.snapshot();
  }

  /**
   * Whether to offer Install: for one artifact the server's own answer, without one the platform
   * setting. False on any failure; the install endpoint is what enforces the rule.
   */
  async available(artifactId?: string): Promise<boolean> {
    const scope = this.deps.signedInScope();
    const generation = this.generation;
    if (scope === null || !this.deps.isOnline()) return false;
    try {
      const answer =
        artifactId === undefined ? await this.platformSettingOn() : await this.artifactAvailable(artifactId);
      return this.scopeIsCurrent(scope, generation) && answer;
    } catch (error) {
      console.warn(`INSTALLED APPS: could not read whether installs are offered: ${String(error)}`);
      return false;
    }
  }

  private async artifactAvailable(artifactId: string): Promise<boolean> {
    let response: unknown;
    try {
      response = await this.deps.server.fetchAvailability(artifactId);
    } catch (error) {
      const failure = serverFailureOf(error);
      // A server without the route answers 404, or 405 when its `[appId]` route catches the path.
      if (failure.kind === 'http' && (failure.status === 404 || failure.status === 405)) {
        return this.platformSettingOn();
      }
      throw error;
    }
    return InstalledAppAvailabilitySchema.safeParse(response).data?.available === true;
  }

  private async platformSettingOn(): Promise<boolean> {
    const rows = SettingRowsSchema.safeParse(await this.deps.server.fetchSettings());
    const row = rows.data?.find(candidate => candidate.settingName === 'EnableInstalledApps');
    return String(row?.settingValue).toLowerCase() === 'true';
  }

  async install({
    artifactId,
    artifactVersion,
    name,
    icon,
  }: InstalledAppInstallRequest): Promise<InstalledAppInstallResult> {
    // Browser tier only: there is no consent UI for capabilities, so none is ever granted here.
    const request = InstallAppRequestSchema.safeParse({
      artifact_id: artifactId,
      artifact_version: artifactVersion,
      grants: [],
      ...(name === undefined ? {} : { name }),
      ...(icon === undefined ? {} : { icon }),
    });
    if (!request.success) {
      const badChoice = request.error.issues.some(issue => issue.path[0] === 'name' || issue.path[0] === 'icon');
      return badChoice
        ? { status: 'failed', reason: 'not_installable', detail: 'That name or icon cannot be used.' }
        : { status: 'failed', reason: 'not_found' };
    }
    const scope = this.deps.signedInScope();
    const generation = this.generation;
    if (scope === null) return { status: 'failed', reason: 'signed_out' };
    if (!this.deps.isOnline()) return { status: 'failed', reason: 'offline' };

    let response: unknown;
    try {
      response = await this.deps.server.installApp(request.data);
    } catch (error) {
      if (!this.scopeIsCurrent(scope, generation)) return { status: 'failed', reason: 'signed_out' };
      const failure = serverFailureOf(error);
      // A 409, a lost answer or a server fault can all mean the install exists.
      if (
        failure.kind === 'network' ||
        (failure.kind === 'http' && (failure.status === 409 || failure.status >= 500))
      ) {
        await this.refreshRecords();
      }
      if (!this.scopeIsCurrent(scope, generation)) return { status: 'failed', reason: 'signed_out' };
      return installFailure(failure);
    }
    const appId = appIdOfEntry(readInstalledAppForClient(response));
    await this.exclusive(async () => {
      if (!this.scopeIsCurrent(scope, generation)) return;
      // From the server's own answer, so the list is right even if the re-read below fails.
      if (appId !== null) await this.deps.cache.add(scope, appId, response);
      this.emit();
    });
    if (!this.scopeIsCurrent(scope, generation)) return { status: 'failed', reason: 'signed_out' };
    await this.refreshRecords();
    if (!this.scopeIsCurrent(scope, generation)) return { status: 'failed', reason: 'signed_out' };
    return { status: 'installed', appId };
  }

  open(rawAppId: string): Promise<InstalledAppOpenResult> {
    if (!isAppId(rawAppId)) return Promise.resolve(refused({ reason: 'not_installed' }));
    const appId = rawAppId;
    const inFlight = this.opening.get(appId);
    if (inFlight) return inFlight;
    const opening = this.openChecked(appId).finally(() => {
      if (this.opening.get(appId) === opening) this.opening.delete(appId);
    });
    this.opening.set(appId, opening);
    return opening;
  }

  async uninstall(rawAppId: string): Promise<InstalledAppUninstallResult> {
    if (!isAppId(rawAppId)) return { status: 'failed', reason: 'not_installed' };
    const appId = rawAppId;
    const scope = this.deps.signedInScope();
    const generation = this.generation;
    if (scope === null) return { status: 'failed', reason: 'signed_out' };
    const outcome = await this.exclusive(async (): Promise<InstalledAppUninstallResult> => {
      if (!this.scopeIsCurrent(scope, generation)) return { status: 'failed', reason: 'signed_out' };
      if (!this.deps.isOnline()) return { status: 'failed', reason: 'offline' };
      try {
        await this.deps.server.revokeInstalledApp(appId);
      } catch (error) {
        if (!this.scopeIsCurrent(scope, generation)) return { status: 'failed', reason: 'signed_out' };
        const failure = serverFailureOf(error);
        // Already gone on the server: there is nothing left to revoke, only local data to remove.
        if (!(failure.kind === 'http' && failure.status === 404)) return uninstallFailure(failure);
      }
      if (!this.scopeIsCurrent(scope, generation)) return { status: 'failed', reason: 'signed_out' };
      await this.removeLocally(scope, appId);
      // Dropped now, so the list is right even if the re-read below fails.
      await this.deps.cache.drop(scope, appId);
      this.emit();
      await this.pruneBundles();
      return { status: 'uninstalled' };
    });
    // Best effort: the record now reads revoked, and removeLocally has already run for it.
    if (outcome.status === 'uninstalled' && this.scopeIsCurrent(scope, generation)) await this.refreshRecords();
    return outcome;
  }

  /**
   * Signed out, switched account or quitting: no app may keep running under a session it does not
   * own, and none can delay that. Synchronous, so nothing interleaves with it.
   */
  closeAll(): void {
    this.generation++;
    this.opening.clear();
    this.deps.windows.destroyAll();
    this.running.clear();
    this.emit();
  }

  /** The window host reports a window gone; its bundle is no longer servable. */
  windowClosed(appId: AppId): void {
    // A late report for a window already replaced by a new one for the same app is not this one.
    if (this.deps.windows.isOpen(appId)) return;
    this.running.delete(appId);
    this.emit();
  }

  private async openChecked(appId: AppId): Promise<InstalledAppOpenResult> {
    const generation = this.generation;
    const scope = this.deps.signedInScope();
    if (scope === null) return refused({ reason: 'signed_out' });
    if (!this.deps.isOnline()) return refused({ reason: 'offline' });

    const refreshed = await this.refreshRecords();
    if (refreshed.status === 'failed') return refused(refreshed.refusal);
    if (!this.scopeIsCurrent(scope, generation)) return refused({ reason: 'signed_out' });

    const entry = this.deps.cache.find(scope, appId);
    if (!entry) return refused({ reason: 'not_installed' });
    const blocked = recordRefusal(entry);
    if (blocked) return refused(blocked);
    if (entry.compatibility !== 'supported') return refused({ reason: 'unsupported', detail: 'record' });
    const { record } = entry;

    const loaded = await this.deps.bundles.load(appId, record.bundle_hash);
    if (loaded.status === 'refused') return refused(loaded.refusal);
    const { bundle } = loaded;
    if (!APP_BRIDGE_SUPPORTED_API_VERSIONS.includes(bundle.descriptor.manifest.api_version)) {
      return refused({ reason: 'unsupported', detail: 'api_version' });
    }

    // Commit under the lock, against the records as they are now: the world may have moved while
    // the bundle downloaded. The window is created and mapped inside; its page loads outside.
    type Commit = { result: InstalledAppOpenResult } | { opening: Promise<InstalledAppOpenResult> };
    const commit = await this.exclusive(async (): Promise<Commit> => {
      if (!this.scopeIsCurrent(scope, generation)) {
        return { result: refused({ reason: 'signed_out' }) };
      }
      const current = this.deps.cache.find(scope, appId);
      const stillBlocked = current ? recordRefusal(current) : { reason: 'not_installed' as const };
      if (stillBlocked) return { result: refused(stillBlocked) };
      if (current?.compatibility !== 'supported' || current.record.bundle_hash !== bundle.hash) {
        return { result: refused({ reason: 'unavailable', detail: 'The app changed while opening; try again' }) };
      }
      const slot = appSlot(scopeTagOf(scope), appId);
      const running = this.running.get(appId);
      await this.deps.partitions.cancel(slot);
      const session = await this.deps.sessions.sessionFor(slot);
      if (!this.scopeIsCurrent(scope, generation)) return { result: refused({ reason: 'signed_out' }) };
      if (!this.deps.canOpenWindow()) {
        return { result: refused({ reason: 'unavailable', detail: 'Desktop is quitting' }) };
      }
      const shown = running && this.deps.windows.isOpen(appId) ? running.bundle : bundle;
      return { opening: this.showWindow(slot, session, current.record, shown) };
    });
    const result = 'result' in commit ? commit.result : await commit.opening;
    return this.scopeIsCurrent(scope, generation) ? result : refused({ reason: 'signed_out' });
  }

  /** Synchronously creates (or focuses) the window; the returned promise settles when it loaded. */
  private showWindow(
    slot: AppSlot,
    session: S,
    record: InstalledApp,
    bundle: VerifiedAppBundle
  ): Promise<InstalledAppOpenResult> {
    const appId = record.app_id;
    this.running.set(appId, { slot, record, bundle });
    const opening = this.deps.windows.open(
      {
        appId,
        title: record.name,
        session,
        placement: this.deps.windowStates.placement(slot, this.deps.workAreas()),
        stateSink: this.deps.windowStates.sinkFor(slot),
      },
      bundle.descriptor.manifest.entry
    );
    return this.settleOpen(appId, opening);
  }

  private async settleOpen(
    appId: AppId,
    opening: ReturnType<AppWindowHost<S>['open']>
  ): Promise<InstalledAppOpenResult> {
    const opened = await opening;
    if (opened.status === 'failed') {
      // A newer window for the same app may have opened while this one was loading; it keeps running.
      if (!this.deps.windows.isOpen(appId)) this.running.delete(appId);
      this.emit();
      return refused({ reason: 'unavailable', detail: opened.message });
    }
    this.emit();
    return { status: 'opened' };
  }

  private refreshRecords(): Promise<RefreshOutcome> {
    const scope = this.deps.signedInScope();
    const generation = this.generation;
    return this.exclusive(() => this.refreshRecordsNow(scope, generation));
  }

  /** Run `task` after every earlier exclusive task has settled, and before any later one starts. */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private scopeIsCurrent(scope: string, generation: number): boolean {
    return this.generation === generation && this.deps.signedInScope() === scope;
  }

  private async refreshRecordsNow(scope: string | null, generation: number): Promise<RefreshOutcome> {
    const signedOut = { status: 'failed', refusal: { reason: 'signed_out' } } as const;
    if (scope === null || !this.scopeIsCurrent(scope, generation)) return signedOut;
    const records: unknown[] = [];
    let cursor: string | null = null;
    let listEnded = false;
    try {
      for (let pageIndex = 0; pageIndex < MAX_LIST_PAGES && !listEnded; pageIndex++) {
        const page = await this.deps.server.listInstalledApps(cursor);
        if (!this.scopeIsCurrent(scope, generation)) return signedOut;
        // The contract's reader checks the envelope; the cache keeps the records raw and reads
        // each one itself (installCache.ts).
        cursor = readInstalledAppListForClient(page).next_cursor;
        records.push(...RawPageSchema.parse(page).data);
        listEnded = cursor === null;
      }
    } catch (error) {
      return { status: 'failed', refusal: refusalForListFailure(error) };
    }
    // A truncated list is not the full set: replacing the cache with it would treat every app past
    // the page cap as uninstalled and wipe its local data.
    if (!listEnded) return { status: 'failed', refusal: { reason: 'unavailable', detail: 'List did not end' } };

    const toRemove = await this.deps.cache.replace(scope, records);
    for (const appId of toRemove) await this.removeLocally(scope, appId);
    this.closeUnrunnable(scope);
    await this.pruneBundles();
    this.emit();
    return { status: 'ok' };
  }

  /**
   * Remove everything this device holds for one app, and nothing of any other: its window, its
   * session's data now, and its partition directory at the next launch.
   */
  private async removeLocally(scope: string, appId: AppId): Promise<void> {
    const slot = appSlot(scopeTagOf(scope), appId);
    this.deps.windows.destroy(appId);
    this.running.delete(appId);
    // The partition delete is what guarantees the bytes go, so it is scheduled before the
    // best-effort live clear, whose failure must not leave the record or window state behind.
    await this.deps.partitions.schedule(slot);
    try {
      await this.deps.sessions.clearData(slot);
    } catch (error) {
      console.warn(`INSTALLED APPS: could not clear live storage for ${appId}: ${String(error)}`);
    }
    await this.deps.windowStates.forget(slot);
    await this.deps.cache.markRemoved(scope, appId);
  }

  /**
   * A running app follows its record: it is closed once the record is no longer runnable, or pins
   * a different bundle, or grants a different capability set. Closed rather than reloaded: the
   * page was built and granted for the old record, and the next open loads the new one through
   * every check a launch makes. A change to nothing the page runs under (the name) is taken over.
   */
  private closeUnrunnable(scope: string): void {
    for (const appId of this.deps.windows.openAppIds()) {
      const entry = this.deps.cache.find(scope, appId);
      const app = this.running.get(appId);
      const current = entry?.compatibility === 'supported' && isInstalledAppRunnable(entry) ? entry.record : null;
      if (!current || !app || current.bundle_hash !== app.bundle.hash || !sameGrants(current, app.record)) {
        this.deps.windows.destroy(appId);
        this.running.delete(appId);
        continue;
      }
      app.record = current;
    }
  }

  private async pruneBundles(): Promise<void> {
    // The store is shared by every scope on this device, so it keeps what any of them pins.
    const keep = this.deps.cache.pinnedHashes();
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

function sameGrants(a: InstalledApp, b: InstalledApp): boolean {
  const capabilities = (record: InstalledApp) =>
    record.grants
      .map(grant => JSON.stringify(grant.capability))
      .sort()
      .join('\n');
  return capabilities(a) === capabilities(b);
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

function installFailure(failure: InstalledAppsServerFailure): InstalledAppInstallResult {
  if (failure.kind === 'signed_out') return { status: 'failed', reason: 'signed_out' };
  if (failure.kind === 'network') return { status: 'failed', reason: 'offline', detail: failure.message };
  const reason = INSTALL_FAILURE_BY_STATUS[failure.status] ?? 'unavailable';
  return { status: 'failed', reason, ...(failure.serverMessage ? { detail: failure.serverMessage } : {}) };
}

const INSTALL_FAILURE_BY_STATUS: Partial<Record<number, InstalledAppInstallFailureReason>> = {
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  422: 'not_installable',
  429: 'rate_limited',
};

function refused(refusal: InstalledAppLaunchRefusal): InstalledAppOpenResult {
  return { status: 'refused', refusal };
}
