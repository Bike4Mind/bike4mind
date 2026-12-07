import type { HostInstallFailure, HostInstallProgress } from '@shared/hostConnection';
import type { HostArtifact } from './hostArtifact';
import type { HostProbe } from './hostProbe';

/** Phases install() and activate() report; the caller reports preparing, probing, restarting and the outcome. */
export type InstallStepProgress = Extract<
  HostInstallProgress,
  { phase: 'downloadingRuntime' | 'uploadingRuntime' | 'uploading' | 'verifying' | 'activating' }
>;

/**
 * How the host program is probed, installed, activated and stopped on one kind of machine. HostProvisioner
 * decides when each step may run; a driver only carries them out. `target` names the machine the
 * way the driver reaches it: an SSH alias for HostInstaller (remote scripts over ssh), a label for
 * LocalInstaller (this machine, in Node). Every method rejects with HostInstallError.
 *
 * - probe: what the machine has: HostProbe, and whatever more the driver's own `Probe` type adds
 *   for its install and installBlocker to read.
 * - install: puts `artifact` beside the active version and, unless `activate` is false, makes it
 *   the active one. Whatever an interrupted run leaves behind, the next one clears.
 * - activate: makes a version `install` left in place the active one.
 * - stopDaemon: stops the machine's daemon, if one runs, and waits for it to exit.
 * - pruneVersions: removes every installed version but `keep` and the running daemon's. Omitted where
 *   activation alone keeps versions from accumulating.
 * - uninstall: stops the daemon and removes the host program with its data and sign-in. Omitted
 *   where the machine's host program is not Desktop's to remove.
 * - installBlocker: why `probe` shows the machine cannot take an install, or null.
 * - launcherUsesMachineNode: whether the active launcher runs on the machine's own Node.js, as an
 *   older Desktop wrote it, rather than on the runtime Desktop installs; such a launcher works but
 *   an install moves it.
 */
export type HostInstallDriver<Probe extends HostProbe = HostProbe> = {
  probe(target: string): Promise<Probe>;
  install(
    target: string,
    artifact: HostArtifact,
    probe: Probe,
    onProgress?: (progress: InstallStepProgress) => void,
    options?: { activate?: boolean }
  ): Promise<void>;
  activate(
    target: string,
    version: string,
    probe: Probe,
    onProgress?: (progress: InstallStepProgress) => void
  ): Promise<void>;
  stopDaemon(target: string): Promise<void>;
  pruneVersions?(target: string, keep: string, probe: Probe): Promise<void>;
  uninstall?(target: string): Promise<void>;
  installBlocker(probe: Probe, target: string): HostInstallFailure | null;
  launcherUsesMachineNode(probe: Probe): boolean;
};
