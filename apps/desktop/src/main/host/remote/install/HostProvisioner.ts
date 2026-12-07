import { busySessions } from '@shared/hostBusy';
import type {
  HostInstallFailure,
  HostInstallProgress,
  HostInstallProgressEvent,
  HostInstallResult,
  HostRunningWork,
  HostUninstallResult,
} from '@shared/hostConnection';
import {
  HOST_CONNECT_FAILURE_KINDS,
  HostConnectError,
  hostMethods,
  type HostConnectFailure,
  type HostTransport,
} from '@shared/hostProtocol';
import { relateHostBuild } from '@shared/hostBuild';
import { HostNeedsUserError, initializeHost, withTimeout, type ClientIdentity } from '../../handshake';
import { HostArtifactRuntimeMissingError, type HostArtifact } from './hostArtifact';
import type { HostInstallDriver } from './hostInstallDriver';
import { HostInstallError } from './HostInstaller';
import type { HostProbe } from './hostProbe';

/**
 * Where a host is installed to: the target its driver reaches it through (an SSH alias, or the
 * local machine's label), and whether the user agreed to installs. `installWhenAbsent`: a machine
 * with no install gets one without asking, as this computer does; otherwise it waits for the user.
 */
export type HostInstallTarget = {
  alias: string;
  installConsent: boolean;
  installWhenAbsent?: boolean;
  /** False for a host the user disconnected; an uninstall refused untouched leaves it that way. */
  enabled?: boolean;
};

export type HostProvisionerOptions<Probe extends HostProbe = HostProbe> = {
  installer: HostInstallDriver<Probe>;
  /** This Desktop's copy of the host program; rejects when it has none it can use. */
  artifact(): Promise<HostArtifact>;
  /** This Desktop's version: the one it installs and connects to. */
  version: string;
  hosts: {
    installTarget(hostId: string): HostInstallTarget | null;
    setInstallConsent(hostId: string, consent: boolean): Promise<void>;
  };
  /** Starts connecting to the host now (ConnectionManager.connect). */
  reconnect(hostId: string): void;
  /**
   * Takes the host offline (ConnectionManager.disconnect), so no connection respawns its daemon.
   * This and `forget` are omitted for the local host, which is never uninstalled.
   */
  disconnect?(hostId: string): void;
  /**
   * Removes the host from this Desktop, its saved host key included (ConnectionManager.remove). It
   * rejects only for a host already gone; saving the removal logs its own failures (SshHostDirectory).
   */
  forget?(hostId: string): Promise<void>;
  /** What the daemon `alias` reaches is doing; see queryRunningWork. */
  runningWork(alias: string): Promise<HostRunningWork>;
  onProgress(event: HostInstallProgressEvent): void;
  log(message: string): void;
};

const CONNECT_FAILURE_KINDS: ReadonlySet<string> = new Set(HOST_CONNECT_FAILURE_KINDS);

function asConnectFailure(failure: HostInstallFailure): HostConnectFailure | null {
  const { kind } = failure;
  return isConnectFailureKind(kind) ? { ...failure, kind } : null;
}

function isConnectFailureKind(kind: string): kind is HostConnectFailure['kind'] {
  return CONNECT_FAILURE_KINDS.has(kind);
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * What a connection attempt reports when an install it started itself failed: a failure that is a
 * connection failure as it is, a missing runtime as `nodeMissing` (failed, never retried), and
 * anything else as `needsInstall`, whose install is the retry; the install's progress and result
 * carry the failure itself.
 */
function connectErrorFor(failure: HostInstallFailure): HostConnectError | HostNeedsUserError {
  const connect = asConnectFailure(failure);
  if (connect) return new HostConnectError(connect);
  if (failure.kind === 'runtimeMissing') return new HostConnectError({ ...failure, kind: 'nodeMissing' });
  return new HostNeedsUserError({ status: 'needsInstall' });
}

const failureOf = (error: unknown): HostInstallFailure =>
  error instanceof HostInstallError
    ? error.failure
    : { kind: 'installFailed', detail: messageOf(error), stderrTail: '' };

/**
 * Whether the machine keeps the build `installed` rather than take this Desktop's (`version`): the
 * same build or a newer one always, and a different build of the same release (relateHostBuild)
 * unless the user asked for this Desktop's. A source run and a packaged build sharing a machine
 * must never replace each other on their own; each replacement is a user's click.
 */
function keeps(installed: string, version: string, userAsked: boolean): boolean {
  const { kind } = relateHostBuild(installed, version);
  return kind === 'same' || kind === 'hostNewer' || (kind === 'differentBuild' && !userAsked);
}

/** The launcher works and is kept: an install would add nothing, be a downgrade, or replace a build nobody asked to replace. */
const launcherKept = (probe: HostProbe, version: string, userAsked: boolean): boolean =>
  probe.launcher.state === 'works' && keeps(probe.launcher.version, version, userAsked);

/**
 * A working launcher of this very build that only needs moving off the machine's own Node.js
 * (see HostInstallDriver.launcherUsesMachineNode) onto the runtime Desktop installs. It moves with
 * the next install, as an older build does, but only where an install can run: a machine that cannot
 * take one (no glibc, say) keeps the launcher that works. A newer build, or a different build of
 * this release, is never replaced for this alone.
 */
function launcherMoves<Probe extends HostProbe>(
  driver: HostInstallDriver<Probe>,
  probe: Probe,
  alias: string,
  version: string
): boolean {
  return (
    probe.launcher.state === 'works' &&
    relateHostBuild(probe.launcher.version, version).kind === 'same' &&
    driver.launcherUsesMachineNode(probe) &&
    driver.installBlocker(probe, alias) === null
  );
}

/** A running daemon a connection serves from as it is, never stopped for this Desktop's build without the user. */
const daemonKept = (probe: HostProbe, version: string): boolean =>
  probe.daemon.state === 'running' && keeps(probe.daemon.version, version, false);

/**
 * A daemon still running that the switch to `target` must restart: one whose version could not be
 * read, or one `target` replaces (see keeps).
 */
const otherDaemonRuns = (probe: HostProbe, target: string, userAsked: boolean): boolean =>
  probe.daemon.state === 'unknown' ||
  (probe.daemon.state === 'running' && !keeps(probe.daemon.version, target, userAsked));

/**
 * Keeps a machine's host program at this Desktop's version, and decides when that may happen
 * without asking. Before each connection (`beforeConnect`) it checks the machine once per run: a
 * missing install waits for the user (`needsInstall`), unless the target installs when absent, as
 * this computer does. With another version installed, a
 * running daemon is connected to as it is (the handshake decides whether its protocol fits, and
 * the UI relates `hostVersion` to this build); a newer build or a different build of this release
 * (relateHostBuild) is connected to as it is too. With no daemon, an older install is replaced
 * quietly when the user has agreed to installs on that host, and otherwise waits for the user
 * (`needsUpdate`). `install` and `update` are the user's answers, and only they replace a
 * different build of this release. An update never stops a daemon with work running unless the
 * caller passes `force` after seeing that work.
 *
 * A working launcher of this build that still runs on the machine's own Node.js (an older Desktop
 * wrote it) is moved onto the pinned runtime like an older build is, quietly or by the user's
 * answer; a daemon running then is left as it is (launcherMoves).
 *
 * Calls for one host run one at a time, so a connection attempt waits for an install in flight
 * rather than racing it; a second Desktop is kept out by the installer's remote lock.
 */
export class HostProvisioner<Probe extends HostProbe = HostProbe> {
  /** Hosts checked at this version since they were last installed or updated by this run. */
  private readonly ready = new Set<string>();
  private readonly queues = new Map<string, Promise<void>>();
  private attempts = 0;

  constructor(private readonly options: HostProvisionerOptions<Probe>) {}

  /**
   * Called by the host's connector before it opens a connection through `alias`, outside the
   * connect timeout (the probe and the install have bounds of their own, HostInstallerTimeouts);
   * a quiet install reports install progress while the host shows `connecting` or `reconnecting`.
   * Resolves when the connection may go ahead; rejects with HostConnectError (ssh failed: retried;
   * the machine cannot run the host program: failed) or HostNeedsUserError. A probe answer it cannot read lets the
   * connection go ahead, so the connection itself reports what is wrong.
   */
  beforeConnect(hostId: string, alias: string): Promise<void> {
    return this.serialized(hostId, () => this.check(hostId, alias));
  }

  /** Records the user's consent to installs on the host, then installs or updates it as `update` does. */
  async install(hostId: string): Promise<HostInstallResult> {
    if (!this.options.hosts.installTarget(hostId))
      throw new Error(`Host ${hostId} has no SSH alias to install through`);
    await this.options.hosts.setInstallConsent(hostId, true);
    return this.serialized(hostId, () => this.bringUpToDate(hostId, false, 'user', 'install'));
  }

  /**
   * Brings the host to this Desktop's version. When a daemon of another version runs, the new
   * version is unpacked beside the active one first and its work asked for right before anything
   * changes: with work running (or none it can list) nothing more happens and the work is returned
   * (`confirmationRequired`) unless `force`; otherwise the new version is activated, the daemon
   * stopped and the host reconnected. Never rejects for a failure on the machine: that is the
   * `failed` result, also reported as progress.
   */
  update(hostId: string, options: { force: boolean; startedBy?: 'user' | 'app' }): Promise<HostInstallResult> {
    return this.serialized(hostId, () =>
      this.bringUpToDate(hostId, options.force, options.startedBy ?? 'user', 'update')
    );
  }

  /**
   * Removes the host program from the machine and then the host from this Desktop. A daemon with
   * work running (or none it can list) is left alone unless `force`. The host is disconnected
   * before the daemon is stopped, as a live connection would start it again, and forgotten only
   * once the machine is clean, since forgetting drops the host key ssh still needs. Never rejects
   * for a failure on the machine: that is `failed`, and the host stays, disconnected only when the
   * uninstall may have stopped its daemon (it is reconnected when the script refused untouched and the host was connected).
   */
  uninstall(hostId: string, options: { force: boolean }): Promise<HostUninstallResult> {
    return this.serialized(hostId, () => this.removeInstall(hostId, options.force));
  }

  private async removeInstall(hostId: string, force: boolean): Promise<HostUninstallResult> {
    const target = this.options.hosts.installTarget(hostId);
    if (!target) throw new Error(`Host ${hostId} has no SSH alias to uninstall through`);
    const { alias } = target;
    const { installer, disconnect, forget } = this.options;
    if (!installer.uninstall || !disconnect || !forget) {
      throw new Error(`Host ${hostId} cannot be uninstalled from Desktop`);
    }
    const emit = this.emitter(hostId, 'user', 'uninstall');
    let disconnected = false;
    try {
      emit({ phase: 'probing' });
      const probe = await installer.probe(alias);
      if (!force && probe.daemon.state !== 'none') {
        const work = await this.options.runningWork(alias);
        if (work.kind === 'unknown' || work.sessions.length > 0) {
          emit({ phase: 'confirmationRequired' });
          return { status: 'confirmationRequired', work };
        }
      }
      this.ready.delete(hostId);
      disconnect(hostId);
      disconnected = true;
      emit({ phase: 'stopping' });
      await installer.uninstall(alias);
    } catch (error) {
      const failure = failureOf(error);
      emit({ phase: 'failed', failure });
      this.options.log(`HOST ${hostId}: uninstalling from ${alias} failed: ${failure.detail}`);
      if (disconnected && target.enabled !== false && error instanceof HostInstallError && error.machineUntouched) {
        this.options.reconnect(hostId);
      }
      return { status: 'failed', failure };
    }
    emit({ phase: 'removed' });
    this.options.log(`HOST ${hostId}: uninstalled the host program from ${alias}`);
    try {
      await forget(hostId);
    } catch (error) {
      this.options.log(`HOST ${hostId}: uninstalled, but the host was already removed: ${messageOf(error)}`);
    }
    return { status: 'uninstalled' };
  }

  private async check(hostId: string, alias: string): Promise<void> {
    if (this.ready.has(hostId)) return;
    const { installer, version } = this.options;
    let probe: Probe;
    try {
      probe = await installer.probe(alias);
    } catch (error) {
      const failure = failureOf(error);
      if (failure.kind === 'sshFailed') throw new HostConnectError({ ...failure, kind: 'sshFailed' });
      this.options.log(`HOST ${hostId}: connecting without a probe: ${failure.detail}`);
      this.ready.add(hostId);
      return;
    }
    // A daemon already running is served as it is even when its launcher is to move: nothing is
    // stopped for that, and the launcher moves with the next install after the daemon has ended.
    const moving = launcherMoves(installer, probe, alias, version);
    if ((launcherKept(probe, version, false) && !moving) || daemonKept(probe, version)) {
      this.ready.add(hostId);
      return;
    }
    // The blocker judges what an install would need now; the launcher and a daemon it started run
    // on what was installed then.
    const blocker = this.options.installer.installBlocker(probe, alias);
    const blocking = blocker && asConnectFailure(blocker);
    if (probe.launcher.state === 'absent') {
      if (this.options.hosts.installTarget(hostId)?.installWhenAbsent === true) {
        const failure = blocker ?? (await this.installQuietly(hostId, alias, probe));
        if (!failure) return;
        throw connectErrorFor(failure);
      }
      if (blocking) throw new HostConnectError(blocking);
      throw new HostNeedsUserError({ status: 'needsInstall' });
    }
    if (probe.daemon.state !== 'none' || (blocker && probe.launcher.state === 'works')) {
      // A daemon of another version, or an older build that still runs where no install can:
      // connect to it as it is rather than stop its work or refuse a host that works.
      if (blocker) this.options.log(`HOST ${hostId}: connecting to the installed host program; ${blocker.detail}`);
      this.ready.add(hostId);
      return;
    }
    if (blocking) throw new HostConnectError(blocking);

    const consent = this.options.hosts.installTarget(hostId)?.installConsent === true;
    if (consent) {
      const failure = await this.installQuietly(hostId, alias, probe);
      if (!failure) return;
      if (failure.kind === 'sshFailed') throw new HostConnectError({ ...failure, kind: 'sshFailed' });
    }
    if (moving) {
      // The launcher works as it is, so a move that did not happen (no consent, or one that failed:
      // no way to download the runtime, a home that cannot run it) never costs the user a host they
      // could use. Only Update or Install moves it then; a failed quiet move is tried again next run.
      this.options.log(`HOST ${hostId}: connecting to the launcher on the machine's own Node.js without moving it`);
      this.ready.add(hostId);
      return;
    }
    // The active build cannot run at all, so the host cannot be used until it is updated.
    throw new HostNeedsUserError({ status: 'needsUpdate', required: probe.launcher.state !== 'works' });
  }

  /** An update nobody asked for: no daemon runs and the user agreed to installs. Null when it worked. */
  private async installQuietly(hostId: string, alias: string, probe: Probe): Promise<HostInstallFailure | null> {
    const emit = this.emitter(hostId, 'app', probe.launcher.state === 'absent' ? 'install' : 'update');
    try {
      emit({ phase: 'preparing' });
      const artifact = await this.artifact();
      await this.options.installer.install(alias, artifact, probe, emit);
      this.ready.add(hostId);
      emit({ phase: 'done', version: artifact.version });
      this.options.log(`HOST ${hostId}: updated the host program on ${alias} to ${artifact.version}`);
      return null;
    } catch (error) {
      const failure = failureOf(error);
      emit({ phase: 'failed', failure });
      this.options.log(`HOST ${hostId}: could not update the host program on ${alias}: ${failure.detail}`);
      return failure;
    }
  }

  private async bringUpToDate(
    hostId: string,
    force: boolean,
    startedBy: HostInstallProgressEvent['startedBy'],
    kind: HostInstallProgressEvent['kind']
  ): Promise<HostInstallResult> {
    const target = this.options.hosts.installTarget(hostId);
    if (!target) throw new Error(`Host ${hostId} has no SSH alias to install through`);
    const { alias } = target;
    const { installer, version } = this.options;
    const emit = this.emitter(hostId, startedBy, kind);
    try {
      emit({ phase: 'preparing' });
      const artifact = await this.artifact();
      emit({ phase: 'probing' });
      const probe = await installer.probe(alias);
      const userAsked = startedBy === 'user';
      const launcherOk = launcherKept(probe, version, userAsked) && !launcherMoves(installer, probe, alias, version);
      // What the launcher serves once the daemon is restarted: its own version when that is kept.
      const kept = launcherOk && probe.launcher.state === 'works' ? probe.launcher.version : version;
      const restart = otherDaemonRuns(probe, kept, userAsked);
      // Only an install meets the blocker; nothing has changed yet, so the host stays usable on
      // the build it has.
      const blocker = launcherOk ? null : installer.installBlocker(probe, alias);
      if (blocker) throw new HostInstallError(blocker);
      if (launcherOk && !restart) {
        // Nothing to replace: a newer host is left as it is, as a downgrade would be no update,
        // and so is a different build of this release unless the user asked for this one.
        const served = probe.daemon.state === 'running' ? probe.daemon.version : kept;
        this.ready.add(hostId);
        emit({ phase: 'done', version: served });
        this.options.reconnect(hostId);
        return { status: 'upToDate', version: served };
      }
      const confirmation = async (): Promise<HostInstallResult | null> => {
        if (!restart || force) return null;
        const work = await this.options.runningWork(alias);
        return work.kind === 'unknown' || work.sessions.length > 0 ? { status: 'confirmationRequired', work } : null;
      };
      const before = await confirmation();
      if (before) {
        emit({ phase: 'confirmationRequired' });
        return before;
      }

      // From here the machine changes; the next connection checks it again if this fails.
      const wasReady = this.ready.delete(hostId);
      if (!launcherOk) await installer.install(alias, artifact, probe, emit, { activate: !restart });
      if (restart) {
        // Work may have started during the upload; the new version stays unpacked if it has.
        const after = await confirmation();
        if (after) {
          // The active version has not changed, so neither has what a connection reaches.
          if (wasReady) this.ready.add(hostId);
          emit({ phase: 'confirmationRequired' });
          return after;
        }
        if (!launcherOk) await installer.activate(alias, version, probe, emit);
        emit({ phase: 'restarting' });
        await installer.stopDaemon(alias);
      }
      this.ready.add(hostId);
      emit({ phase: 'done', version: kept });
      this.options.log(`HOST ${hostId}: installed the host program ${kept} on ${alias}`);
      this.options.reconnect(hostId);
      // Not awaited: the prune waits on the install lock, which another install may hold.
      if (restart) void this.pruneQuietly(hostId, alias, kept, probe);
      return { status: 'installed', version: kept, restarted: restart };
    } catch (error) {
      const failure = failureOf(error);
      emit({ phase: 'failed', failure });
      this.options.log(`HOST ${hostId}: installing on ${alias} failed: ${failure.detail}`);
      return { status: 'failed', failure };
    }
  }

  /** The update already succeeded; a version left behind only costs disk, so a failure is logged. */
  private async pruneQuietly(hostId: string, alias: string, keep: string, probe: Probe): Promise<void> {
    if (!this.options.installer.pruneVersions) return;
    try {
      await this.options.installer.pruneVersions(alias, keep, probe);
    } catch (error) {
      this.options.log(`HOST ${hostId}: could not remove old host versions on ${alias}: ${failureOf(error).detail}`);
    }
  }

  private async artifact(): Promise<HostArtifact> {
    try {
      return await this.options.artifact();
    } catch (error) {
      const kind = error instanceof HostArtifactRuntimeMissingError ? 'runtimeMissing' : 'artifactUnavailable';
      throw new HostInstallError({ kind, detail: messageOf(error), stderrTail: '' });
    }
  }

  /** The progress reporter for one new attempt. */
  private emitter(
    hostId: string,
    startedBy: HostInstallProgressEvent['startedBy'],
    kind: HostInstallProgressEvent['kind']
  ): (progress: HostInstallProgress) => void {
    const attempt = ++this.attempts;
    return progress => this.options.onProgress({ hostId, attempt, startedBy, kind, progress });
  }

  private serialized<T>(hostId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(hostId) ?? Promise.resolve();
    const run = previous.then(task);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.queues.set(hostId, tail);
    void tail.then(() => {
      if (this.queues.get(hostId) === tail) this.queues.delete(hostId);
    });
    return run;
  }
}

/**
 * Asks the daemon `open` reaches which of its sessions have work running, over a connection of
 * its own that it closes again. `unknown` when the daemon cannot be asked: the connection or the
 * handshake fails (another protocol major), or it will not list its sessions.
 */
export async function queryRunningWork(
  open: () => Promise<HostTransport>,
  client: ClientIdentity,
  timeoutMs: number,
  log: (message: string) => void
): Promise<HostRunningWork> {
  let transport: HostTransport;
  try {
    transport = await open();
  } catch (error) {
    log(`HOST: could not reach the running daemon to list its work: ${messageOf(error)}`);
    return { kind: 'unknown' };
  }
  try {
    const handshake = await initializeHost(transport, client, timeoutMs);
    if (!handshake.ok) {
      log('HOST: the running daemon did not accept a connection to list its work');
      return { kind: 'unknown' };
    }
    const raw = await withTimeout(transport.request('session/statuses', {}), timeoutMs, 'session/statuses');
    const parsed = hostMethods['session/statuses'].result.safeParse(raw);
    if (!parsed.success) {
      log('HOST: the running daemon listed its sessions in a shape this Desktop does not read');
      return { kind: 'unknown' };
    }
    return { kind: 'sessions', sessions: busySessions(parsed.data.statuses) };
  } catch (error) {
    log(`HOST: could not list the running daemon's work: ${messageOf(error)}`);
    return { kind: 'unknown' };
  } finally {
    transport.close();
  }
}
