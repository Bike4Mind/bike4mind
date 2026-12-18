import { join } from 'node:path';
import type { HostConnectionState, HostEntry, HostInstallProgressEvent, HostRunningWork } from '@shared/hostConnection';
import { HostConnectError } from '@shared/hostProtocol';
import { relateHostBuild } from '@shared/hostBuild';
import type { ClientIdentity } from '../handshake';
import { LOCAL_HOST_ID, type HostConnector } from '../ConnectionManager';
import { DEFAULT_HOST_LINK_TUNING } from '../HostLink';
import { createProcessTransport, type ProcessSpec, type ProcessTransport } from '../remote/processTransport';
import type { HostArtifact } from '../remote/install/hostArtifact';
import { HostProvisioner, queryRunningWork } from '../remote/install/HostProvisioner';
import { readCurrentPointer } from './currentPointer';
import { LocalInstaller, type LocalInstallerOptions } from './LocalInstaller';
import { localHostPaths } from './localHostPaths';
import { runtimeEnv, type SpawnRuntime } from './runtimeProcess';

/** How this computer is named in install and connection messages. */
export const LOCAL_HOST_LABEL = 'This computer';

/** The app resource that holds the pinned runtime (electron-builder.yml `extraResources`, node-runtime.cjs RESOURCE_DIR). */
const RUNTIME_RESOURCE_DIRECTORY = 'node-runtime';
/** electron-builder's `${os}` names, which name a source run's prepared runtime under out/node-runtime. */
const BUILDER_OS: Readonly<Partial<Record<NodeJS.Platform, string>>> = { darwin: 'mac', linux: 'linux', win32: 'win' };

/** Where this Desktop's pinned runtime is: the packaged resource, or what packaging prepared in a source checkout. */
export function localRuntimeDirectory(
  source: { packaged: true; resourcesPath: string } | { packaged: false; appPath: string },
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  if (source.packaged) return join(source.resourcesPath, RUNTIME_RESOURCE_DIRECTORY);
  return join(source.appPath, 'out', 'node-runtime', `${BUILDER_OS[platform] ?? platform}-${arch}`);
}

/**
 * `b4m-host connect` for the active version, run by that version's own runtime: the command the
 * remote path runs through ssh, started here directly with an argument array. Rejects with
 * HostConnectError (`notInstalled`) when no version is active. `env` is the environment it starts
 * from (Desktop's own), less what runtimeEnv strips.
 */
export async function localConnectSpec(root: string, env: NodeJS.ProcessEnv = process.env): Promise<ProcessSpec> {
  const paths = localHostPaths(root);
  const read = await readCurrentPointer(paths.current);
  if (read.state !== 'present') {
    throw new HostConnectError({
      kind: 'notInstalled',
      detail: `The Bike4Mind host program is not installed on ${LOCAL_HOST_LABEL.toLowerCase()}`,
      stderrTail: '',
    });
  }
  const directory = paths.version(read.pointer.version);
  return {
    command: paths.runtime(directory),
    args: [paths.entry(directory), 'connect', '--data-dir', root],
    env: runtimeEnv(env),
    cwd: root,
    label: LOCAL_HOST_LABEL,
  };
}

/**
 * Opens a connection to this computer's daemon through `b4m-host connect`, which starts the
 * daemon when none runs; the same process transport a remote host's connection uses. The daemon
 * is detached, so it outlives the connection and Desktop. The transport reports a process it could
 * not start as `sshFailed`, which retries; here no ssh is involved, so it is the installed runtime
 * that cannot run, reported as `nodeMissing`, which waits for the user.
 */
export async function ensureLocalDaemon(
  root: string,
  options: { spawnProcess?: SpawnRuntime; onProtocolError?(detail: string): void; env?: NodeJS.ProcessEnv } = {}
): Promise<ProcessTransport> {
  const spec = await localConnectSpec(root, options.env);
  try {
    return await createProcessTransport(spec, options);
  } catch (error) {
    if (!(error instanceof HostConnectError) || error.failure.kind !== 'sshFailed') throw error;
    throw new HostConnectError({
      ...error.failure,
      kind: 'nodeMissing',
      detail: `${error.failure.detail}. Its installed Node runtime cannot run; reinstall Bike4Mind.`,
    });
  }
}

/**
 * A connection that ended before or after the handshake (`reconnecting`), or failed for a reason
 * the installed build could cause. Not one that has nothing installed or a platform it cannot run on.
 */
const failedToConnect = (state: HostConnectionState): boolean =>
  state.status === 'reconnecting' ||
  (state.status === 'failed' && state.failure.kind !== 'notInstalled' && state.failure.kind !== 'unsupportedPlatform');

export type LocalDaemonHostOptions = {
  /** localHostRoot(app.isPackaged). */
  root: string;
  /** localRuntimeDirectory(...). */
  runtimeDirectory: string;
  /** This Desktop's version: the one it installs. */
  version: string;
  /** This Desktop's copy of the host program (hostArtifactProvider). */
  artifact(): Promise<HostArtifact>;
  client: ClientIdentity;
  /** Starts connecting this computer's host now (ConnectionManager.connect). */
  reconnect(): void;
  onProgress(event: HostInstallProgressEvent): void;
  log(message: string): void;
  /** Tests only. */
  installer?: Partial<LocalInstallerOptions>;
  /** Tests only; Desktop's own environment by default. */
  env?: NodeJS.ProcessEnv;
  /** Tests only; by default the running daemon is asked (queryRunningWork). */
  runningWork?(): Promise<HostRunningWork>;
};

export type LocalDaemonHost = {
  /** Registers as the local host's connector in place of the in-process one. */
  connector: HostConnector;
  /** Serves the bridge's install and update calls for the local host, with the consent rule remote hosts have. */
  provisioner: HostProvisioner;
  /**
   * Called with every host list: once this computer is connected to an older daemon, tries the
   * update once for that version. It activates only when the daemon is idle; with work running it
   * stays staged and waits for the user's `update(force)` (`confirmationRequired`). When this
   * computer fails to connect, also runs the repair: one check per failure, one reinstall per app run.
   */
  observe(hosts: readonly HostEntry[]): void;
};

/**
 * This computer as a host served by its own `b4m-host` daemon. Before each connection the
 * provisioner checks the install (LocalInstaller): a missing one is installed without asking, an
 * older one with no daemon running is replaced quietly, and an older daemon that is running is
 * connected to as it is until an update may stop it. Nothing here ever falls back to the
 * in-process host: a failure is a state the UI shows. The one retry is a repair: a failed
 * connection checks the active version against its manifest and, if it is damaged, installs it
 * again and connects once more, at most once per app run. A connection that works never re-reads it.
 */
export function createLocalDaemonHost(options: LocalDaemonHostOptions): LocalDaemonHost {
  const { root, log, version } = options;
  const open = () =>
    ensureLocalDaemon(root, { env: options.env, onProtocolError: detail => log(`HOST local: ${detail}`) });
  const installer = new LocalInstaller({ root, runtimeDirectory: options.runtimeDirectory, log, ...options.installer });
  const provisioner = new HostProvisioner({
    installer,
    artifact: options.artifact,
    version,
    hosts: {
      installTarget: hostId =>
        hostId === LOCAL_HOST_ID ? { alias: LOCAL_HOST_LABEL, installConsent: true, installWhenAbsent: true } : null,
      // Desktop always may install its own host.
      setInstallConsent: async () => undefined,
    },
    reconnect: () => options.reconnect(),
    runningWork: () =>
      options.runningWork?.() ?? queryRunningWork(open, options.client, DEFAULT_HOST_LINK_TUNING.requestTimeoutMs, log),
    onProgress: options.onProgress,
    log,
  });
  const tried = new Set<string>();
  // A check per failure, cleared once the host connects again, so the planned drop after an
  // update stops the daemon cannot use up the check a later real failure needs. The reinstall
  // stays once per app run, and a check needs a working connection between failures: no loop.
  let checkedThisFailure = false;
  let reinstalled = false;
  /** Checks the active version against its manifest, and reconnects if it was installed again. */
  const repairOnce = (state: HostConnectionState) => {
    if (checkedThisFailure || reinstalled) return;
    checkedThisFailure = true;
    log(`HOST local: connecting failed (${state.status}); checking the installed host program`);
    void (async () => {
      try {
        const result = await installer.repair(LOCAL_HOST_LABEL, await options.artifact());
        log(`HOST local: installed host program check: ${result}`);
        if (result !== 'repaired') return;
        reinstalled = true;
        options.reconnect();
      } catch (error) {
        log(
          `HOST local: could not repair the installed host program: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    })();
  };
  return {
    connector: {
      prepare: () => provisioner.beforeConnect(LOCAL_HOST_ID, LOCAL_HOST_LABEL),
      connect: open,
    },
    provisioner,
    observe: hosts => {
      const local = hosts.find(host => host.hostId === LOCAL_HOST_ID);
      if (local && failedToConnect(local.state)) repairOnce(local.state);
      if (local?.state.status !== 'connected') return;
      checkedThisFailure = false;
      const running = local.state.info.hostVersion;
      // Only an older build is replaced on its own; a newer one, or a different build of this
      // release (another Desktop sharing this computer), waits for the user's click.
      const { kind } = relateHostBuild(running, version);
      if ((kind !== 'hostOlder' && kind !== 'unknown') || tried.has(running)) return;
      tried.add(running);
      void provisioner.update(LOCAL_HOST_ID, { force: false, startedBy: 'app' }).then(result => {
        log(`HOST local: update from ${running} to ${version}: ${result.status}`);
      });
    },
  };
}
