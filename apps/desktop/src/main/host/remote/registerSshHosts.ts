import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ipcMain } from 'electron';
import { z } from 'zod';
import type {
  HostConnectionState,
  HostEntry,
  HostInstallProgressEvent,
  HostInstallResult,
  SshAliasDescription,
  SshAliasEntry,
} from '@shared/hostConnection';
import { IPC_CHANNELS } from '@shared/ipc';
import { appWindows } from '../../windows';
import { LOCAL_HOST_ID, type ConnectionManager } from '../ConnectionManager';
import { DEFAULT_HOST_LINK_TUNING } from '../HostLink';
import { hostArtifactProvider, type HostArtifactSource } from './install/hostArtifact';
import { HostInstaller } from './install/HostInstaller';
import { HostProvisioner, queryRunningWork } from './install/HostProvisioner';
import { createAliasDescriber } from './aliasDescriber';
import { createProcessTransport } from './processTransport';
import { listSshHosts } from './sshConfig';
import { describeSshHost, requireSshAlias, sshScriptSpec, sshSpec } from './sshCommand';
import { SshHostDirectory } from './SshHostDirectory';
import { SSH_HOSTS_FILE_NAME, sshHostsFile } from './sshHostsFile';

export type SshHostsOptions = {
  /** userData; `hosts.json` lives here. */
  dataDirectory: string;
  /** This Desktop's version: the host program version it installs and connects to. */
  version: string;
  /** Where this Desktop's copy of the host program comes from. */
  artifactSource: HostArtifactSource;
  /** Installs and updates for the local host, when the local daemon serves it (main/host/local). */
  localProvisioner?: Pick<HostProvisioner, 'install' | 'update'>;
  log(message: string): void;
};

const hostIdInput = z.string().min(1);
const updateOptionsInput = z.object({ force: z.boolean() }).strict();

/**
 * Each host's latest install or update step until it finishes. An install main starts on its own
 * can fail before any window listens, so a new listener is sent these first (installProgressReplay).
 */
const unfinishedProgress = new Map<string, HostInstallProgressEvent>();

/** Sends install progress for any host, the local one included, to every window. */
export function broadcastInstallProgress(event: HostInstallProgressEvent): void {
  if (event.progress.phase === 'done' || event.progress.phase === 'confirmationRequired') {
    unfinishedProgress.delete(event.hostId);
  } else unfinishedProgress.set(event.hostId, event);
  for (const window of appWindows()) {
    if (!window.webContents.isDestroyed()) window.webContents.send(IPC_CHANNELS.hostInstallProgress, event);
  }
}

/** Each host's status as forgetFailuresOnConnect last saw it. */
const lastStatus = new Map<string, HostConnectionState['status']>();

/**
 * Forgets a host's failed install when the host moves into `connected`: it connected since, so the
 * failure is stale. Only the move counts, as in useHostOperation: a failed update leaves the host
 * connected on the build it had, and that failure stays.
 */
export function forgetFailuresOnConnect(hosts: readonly HostEntry[]): void {
  const seen = new Set<string>();
  for (const host of hosts) {
    seen.add(host.hostId);
    const status = host.state.status;
    const connectedNow = status === 'connected' && lastStatus.get(host.hostId) !== 'connected';
    lastStatus.set(host.hostId, status);
    if (connectedNow && unfinishedProgress.get(host.hostId)?.progress.phase === 'failed') {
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
  const openTransport = async (alias: string) =>
    createProcessTransport(await sshSpec(alias), { onProtocolError: detail => log(`HOST: ${detail}`) });
  const client = { clientId: randomUUID(), clientName: 'Bike4Mind Desktop installer', clientVersion: version };
  const provisioner: HostProvisioner = new HostProvisioner({
    installer: new HostInstaller({ scriptSpec: sshScriptSpec }),
    artifact: hostArtifactProvider(options.artifactSource, version),
    version,
    hosts: {
      installTarget: hostId => directory.installTarget(hostId),
      setInstallConsent: (hostId, consent) => directory.setInstallConsent(hostId, consent),
    },
    reconnect: hostId => manager.connect(hostId),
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
    log,
  });
  const loaded = directory.load().catch((error: unknown) => {
    log(`HOST: could not load the saved SSH hosts: ${error instanceof Error ? error.message : String(error)}`);
  });

  ipcMain.handle(IPC_CHANNELS.hostSshAliases, async (): Promise<SshAliasEntry[]> => {
    await loaded;
    return directory.aliasEntries();
  });
  const describeAliases = createAliasDescriber({
    aliases: async () => {
      await loaded;
      return (await directory.aliasEntries()).map(entry => entry.alias);
    },
    describe: describeSshHost,
    log,
  });
  ipcMain.handle(IPC_CHANNELS.hostSshDescribeAll, (): Promise<SshAliasDescription[]> => describeAliases());
  ipcMain.handle(IPC_CHANNELS.hostSshAdd, async (_event, alias: unknown): Promise<string> => {
    const valid = requireSshAlias(alias);
    await loaded;
    return (await directory.add(valid)).id;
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
  return directory;
}
