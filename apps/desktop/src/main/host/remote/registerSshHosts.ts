import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ipcMain } from 'electron';
import { z } from 'zod';
import type {
  HostConnectionState,
  HostEntry,
  HostKeyOffer,
  HostInstallProgressEvent,
  HostInstallResult,
  HostUninstallResult,
  ManualHostAddState,
  SshAliasDescription,
  SshAliasEntry,
  SshHostRouteEntry,
} from '@shared/hostConnection';
import { sshRouteDestination } from '@shared/sshTarget';
import { IPC_CHANNELS } from '@shared/ipc';
import { appWindows } from '../../windows';
import { LOCAL_HOST_ID, type ConnectionManager } from '../ConnectionManager';
import { DEFAULT_HOST_LINK_TUNING } from '../HostLink';
import { hostArtifactProvider, type HostArtifactSource } from './install/hostArtifact';
import { HostInstaller } from './install/HostInstaller';
import { HostProvisioner, queryRunningWork } from './install/HostProvisioner';
import { createAliasDescriber } from './aliasDescriber';
import { DesktopKnownHosts, type DesktopKnownHost } from './hostKeys/desktopKnownHosts';
import { capturedLine, type CapturedHostKey } from './hostKeys/hostKeyCapture';
import { HostKeyInspector } from './hostKeys/hostKeyInspector';
import { HostKeyReviewer } from './hostKeys/hostKeyReviewer';
import { ManualHostAdder } from './ManualHostAdder';
import { createProcessTransport } from './processTransport';
import type { RemoteRuntimeProvider } from './runtime';
import { listSshHosts } from './sshConfig';
import { describeSshHost, requireSshAlias, resolveSshEnvironment, sshScriptSpec, sshSpec } from './sshCommand';
import { SshHostDirectory } from './SshHostDirectory';
import { SSH_HOSTS_FILE_NAME, sshHostsFile } from './sshHostsFile';

/** Desktop's own known_hosts, in userData beside `hosts.json`: the host keys the user trusted in Desktop. */
export const KNOWN_HOSTS_FILE_NAME = 'known_hosts';

export type SshHostsOptions = {
  /** userData; `hosts.json` and `known_hosts` live here. */
  dataDirectory: string;
  /** This Desktop's version: the host program version it installs and connects to. */
  version: string;
  /** Where this Desktop's copy of the host program comes from. */
  artifactSource: HostArtifactSource;
  /** The pinned Node runtime installs put on a remote machine; one provider for the whole app, so concurrent installs share a download. */
  runtime: RemoteRuntimeProvider;
  /** Installs and updates for the local host, when the local daemon serves it (main/host/local). */
  localProvisioner?: Pick<HostProvisioner, 'install' | 'update'>;
  log(message: string): void;
};

const hostIdInput = z.string().min(1);
const fingerprintInput = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);
const updateOptionsInput = z.object({ force: z.boolean() }).strict();

/** Validates a `host:uninstall` request; the local host is part of Desktop and never uninstalled. */
export function uninstallRequest(hostId: unknown, uninstallOptions: unknown): { hostId: string; force: boolean } {
  const valid = hostIdInput.parse(hostId);
  const { force } = updateOptionsInput.parse(uninstallOptions);
  if (valid === LOCAL_HOST_ID) throw new Error('The local host is part of Desktop and cannot be uninstalled');
  return { hostId: valid, force };
}

/**
 * Each host's latest install or update step until it finishes. An install main starts on its own
 * can fail before any window listens, so a new listener is sent these first (installProgressReplay).
 */
const unfinishedProgress = new Map<string, HostInstallProgressEvent>();

/** Sends install progress for any host, the local one included, to every window. */
export function broadcastInstallProgress(event: HostInstallProgressEvent): void {
  const { phase } = event.progress;
  if (phase === 'done' || phase === 'confirmationRequired' || phase === 'removed') {
    unfinishedProgress.delete(event.hostId);
  } else unfinishedProgress.set(event.hostId, event);
  for (const window of appWindows()) {
    if (!window.webContents.isDestroyed()) window.webContents.send(IPC_CHANNELS.hostInstallProgress, event);
  }
}

/** Sends the typed-host add's state to every window; a window opened later reads the snapshot. */
function broadcastManualAdd(state: ManualHostAddState): void {
  for (const window of appWindows()) {
    if (!window.webContents.isDestroyed()) window.webContents.send(IPC_CHANNELS.hostSshManualChanged, state);
  }
}

/** Each host's status as forgetFailuresOnConnect last saw it. */
const lastStatus = new Map<string, HostConnectionState['status']>();

/**
 * Forgets a host's failed install when the host moves into `connected`: it connected since, so the
 * failure is stale. Only the move counts, as in useHostOperation: a failed update leaves the host
 * connected on the build it had, and that failure stays. A connection does not mean an uninstall
 * succeeded: refusals can reconnect the still-installed host, so those failures stay too.
 */
export function forgetFailuresOnConnect(hosts: readonly HostEntry[]): void {
  const seen = new Set<string>();
  for (const host of hosts) {
    seen.add(host.hostId);
    const status = host.state.status;
    const connectedNow = status === 'connected' && lastStatus.get(host.hostId) !== 'connected';
    lastStatus.set(host.hostId, status);
    const progress = unfinishedProgress.get(host.hostId);
    if (connectedNow && progress?.progress.phase === 'failed' && progress.kind !== 'uninstall') {
      unfinishedProgress.delete(host.hostId);
    }
  }
  for (const hostId of lastStatus.keys()) if (!seen.has(hostId)) lastStatus.delete(hostId);
}

/** What a window that starts listening to install progress has missed: each unfinished host's latest step. */
export function installProgressReplay(): HostInstallProgressEvent[] {
  return [...unfinishedProgress.values()];
}

/**
 * Registers the remote hosts saved in `hosts.json` with the ConnectionManager, each connecting
 * through `ssh <alias> b4m-host connect` once HostProvisioner has checked the machine, and serves
 * the bridge's SSH, install and update calls. Their arguments arrive from a renderer, so each is
 * validated here before it reaches anything else.
 */
export function registerSshHosts(manager: ConnectionManager, options: SshHostsOptions): SshHostDirectory {
  const { log, version } = options;
  manager.onStateChanged(forgetFailuresOnConnect);
  const knownHosts = new DesktopKnownHosts(join(options.dataDirectory, KNOWN_HOSTS_FILE_NAME));
  const knownHostsFiles = [knownHosts.path];
  const openTransport = async (alias: string) =>
    createProcessTransport(await sshSpec(alias, { knownHostsFiles }), {
      onProtocolError: detail => log(`HOST: ${detail}`),
    });
  const client = { clientId: randomUUID(), clientName: 'Bike4Mind Desktop installer', clientVersion: version };
  const installer = new HostInstaller({
    scriptSpec: destination => sshScriptSpec(destination, { knownHostsFiles }),
    runtime: options.runtime,
  });
  const inspector = new HostKeyInspector({
    environment: resolveSshEnvironment,
    knownHostsFiles: () => knownHostsFiles,
  });
  /** The installer's probe with `key` alone accepted besides the known keys; the staged file is removed after. */
  const probeWithKey = async (destination: string, key: CapturedHostKey, signal: AbortSignal) => {
    const staged = await knownHosts.stage(capturedLine(key));
    try {
      const checking = new HostInstaller({
        scriptSpec: target => sshScriptSpec(target, { knownHostsFiles: [...knownHostsFiles, staged.path] }),
        runtime: options.runtime,
      });
      return await checking.probe(destination, { signal });
    } finally {
      await staged.discard();
    }
  };
  const recordHostKey = (hostId: string, key: CapturedHostKey) => {
    const entry: DesktopKnownHost = { hostId, ...capturedLine(key) };
    log(`HOST ${hostId}: trusted the ${key.keyType} host key ${key.fingerprint} for ${entry.name}`);
    return knownHosts.add(entry);
  };
  const provisioner: HostProvisioner = new HostProvisioner({
    installer,
    artifact: hostArtifactProvider(options.artifactSource, version),
    version,
    hosts: {
      installTarget: hostId => directory.installTarget(hostId),
      setInstallConsent: (hostId, consent) => directory.setInstallConsent(hostId, consent),
    },
    reconnect: hostId => manager.connect(hostId),
    disconnect: hostId => manager.disconnect(hostId),
    forget: async hostId => manager.remove(hostId),
    runningWork: alias =>
      queryRunningWork(() => openTransport(alias), client, DEFAULT_HOST_LINK_TUNING.requestTimeoutMs, log),
    onProgress: broadcastInstallProgress,
    log,
  });
  const directory: SshHostDirectory = new SshHostDirectory({
    manager,
    store: sshHostsFile(join(options.dataDirectory, SSH_HOSTS_FILE_NAME), log),
    openTransport,
    listConfigHosts: () => listSshHosts(),
    prepareConnection: (id, alias) => provisioner.beforeConnect(id, alias),
    onForget: (id, mergedInto) => (mergedInto ? knownHosts.moveHost(id, mergedInto) : knownHosts.removeHost(id)),
    log,
  });
  const loaded = directory.load().catch((error: unknown) => {
    log(`HOST: could not load the saved SSH hosts: ${error instanceof Error ? error.message : String(error)}`);
  });

  ipcMain.handle(IPC_CHANNELS.hostSshAliases, async (): Promise<SshAliasEntry[]> => {
    await loaded;
    return directory.aliasEntries();
  });
  const configAliases = async (): Promise<string[]> => {
    await loaded;
    return (await directory.aliasEntries()).map(entry => entry.alias);
  };
  // One cache for the aliases and the saved routes, so matching a typed host against them costs
  // no ssh -G that showing the Connections page has not already run.
  const describer = createAliasDescriber({
    aliases: async () => {
      const aliases = await configAliases();
      const saved = directory.list().flatMap(record => record.routes.map(sshRouteDestination));
      return [...new Set([...aliases, ...saved])];
    },
    describe: describeSshHost,
    log,
  });
  ipcMain.handle(IPC_CHANNELS.hostSshDescribeAll, async (): Promise<SshAliasDescription[]> => {
    const aliases = new Set(await configAliases());
    return (await describer.describeAll()).filter(description => aliases.has(description.alias));
  });
  ipcMain.handle(IPC_CHANNELS.hostSshAdd, async (_event, alias: unknown): Promise<string> => {
    const valid = requireSshAlias(alias);
    await loaded;
    return (await directory.add(valid)).id;
  });
  ipcMain.handle(IPC_CHANNELS.hostSshRoutes, async (): Promise<SshHostRouteEntry[]> => {
    await loaded;
    return directory.routeEntries();
  });
  const manualAdder = new ManualHostAdder({
    directory,
    configAliases,
    describe: destination => describer.describeOne(destination),
    probe: (destination, probeOptions) => installer.probe(destination, probeOptions),
    blocker: (probe, label) => installer.installBlocker(probe, label),
    hostKeyCapture: inspector,
    probeWithKey,
    recordHostKey,
    onChange: broadcastManualAdd,
    log,
  });
  const reviewer = new HostKeyReviewer({
    destinationOf: hostId => {
      const route = directory.list().find(record => record.id === hostId)?.routes[0];
      return route ? sshRouteDestination(route) : null;
    },
    capture: inspector,
    probeWithKey,
    recordHostKey,
    reconnect: hostId => manager.connect(hostId),
  });
  ipcMain.handle(IPC_CHANNELS.hostSshManualState, (): ManualHostAddState => manualAdder.snapshot());
  ipcMain.handle(IPC_CHANNELS.hostSshManualAdd, async (_event, input: unknown): Promise<void> => {
    await loaded;
    await manualAdder.add(input);
  });
  ipcMain.handle(IPC_CHANNELS.hostSshManualCancel, (): void => manualAdder.cancel());
  ipcMain.handle(IPC_CHANNELS.hostSshManualConfirmKey, (_event, fingerprint: unknown): void =>
    manualAdder.confirmHostKey(fingerprintInput.parse(fingerprint))
  );
  ipcMain.handle(IPC_CHANNELS.hostSshReviewKey, async (_event, hostId: unknown): Promise<HostKeyOffer> => {
    const valid = hostIdInput.parse(hostId);
    await loaded;
    return reviewer.review(valid);
  });
  ipcMain.handle(IPC_CHANNELS.hostSshTrustKey, async (_event, hostId: unknown, fingerprint: unknown): Promise<void> => {
    const valid = hostIdInput.parse(hostId);
    await loaded;
    await reviewer.trust(valid, fingerprintInput.parse(fingerprint));
  });
  ipcMain.handle(IPC_CHANNELS.hostInstallProgressReplay, (): HostInstallProgressEvent[] => installProgressReplay());
  ipcMain.handle(IPC_CHANNELS.hostInstall, async (_event, hostId: unknown): Promise<HostInstallResult> => {
    const valid = hostIdInput.parse(hostId);
    if (valid === LOCAL_HOST_ID && options.localProvisioner) return options.localProvisioner.install(valid);
    await loaded;
    return provisioner.install(valid);
  });
  ipcMain.handle(
    IPC_CHANNELS.hostUpdate,
    async (_event, hostId: unknown, updateOptions: unknown): Promise<HostInstallResult> => {
      const valid = hostIdInput.parse(hostId);
      const parsed = updateOptionsInput.parse(updateOptions);
      if (valid === LOCAL_HOST_ID && options.localProvisioner) return options.localProvisioner.update(valid, parsed);
      await loaded;
      return provisioner.update(valid, parsed);
    }
  );
  ipcMain.handle(
    IPC_CHANNELS.hostUninstall,
    async (_event, hostId: unknown, uninstallOptions: unknown): Promise<HostUninstallResult> => {
      const { hostId: valid, force } = uninstallRequest(hostId, uninstallOptions);
      await loaded;
      return provisioner.uninstall(valid, { force });
    }
  );
  return directory;
}
