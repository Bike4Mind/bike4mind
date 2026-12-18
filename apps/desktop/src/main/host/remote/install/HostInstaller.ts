import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { HostInstallFailure, RuntimeDownloadFailureReason } from '@shared/hostConnection';
import { failureForExit, type ProcessSpec } from '../processTransport';
import { remoteRuntimePins, type RemoteRuntimeFailure, type RemoteRuntimeProvider } from '../runtime';
import type { HostArtifact } from './hostArtifact';
import type { HostInstallDriver, InstallStepProgress } from './hostInstallDriver';
import { hasRuntime, installBlocker, parseHostProbe, type RemoteHostProbe } from './hostProbe';
import {
  activateScript,
  INSTALL_LOCK_WAIT_SECONDS,
  INSTALL_PREFIX,
  installScript,
  PROBE_SCRIPT,
  pruneScript,
  STOP_DAEMON_SCRIPT,
  UNINSTALL_KILL_WAIT_SECONDS,
  UNINSTALL_PREFIX,
  uninstallScript,
} from './remoteScripts';
import { runRemoteScript, type RemoteScriptOptions, type RemoteScriptResult } from './remoteShell';
import { RUNTIME_READY_LINE, runtimeInstallScript } from './runtimeInstallScript';

/** Thrown by HostInstaller; `failure` says what went wrong in terms the user can act on. */
export class HostInstallError extends Error {
  /** `machineUntouched`: the script refused before it changed anything on the machine. */
  constructor(
    readonly failure: HostInstallFailure,
    readonly machineUntouched = false
  ) {
    super(failure.detail);
    this.name = 'HostInstallError';
  }
}

export type HostInstallerTimeouts = {
  /** The probe, login shell included, in ms. */
  probeMs: number;
  /** One install, upload and lock wait included, in ms. */
  installMs: number;
  /** Copying the Node runtime to the machine and unpacking it there, in ms. */
  runtimeMs: number;
  /** How long the runtime copy may go without a byte sent or received before it counts as stalled, in ms. */
  runtimeStallMs: number;
  /** Stopping the daemon; the host program itself waits up to 15 s for it, in ms. */
  stopMs: number;
};

const DEFAULT_TIMEOUTS: HostInstallerTimeouts = {
  probeMs: 30_000,
  installMs: 10 * 60_000,
  runtimeMs: 10 * 60_000,
  runtimeStallMs: 60_000,
  stopMs: 30_000,
};

export type HostInstallerOptions = {
  /** The process that runs a script on stdin on `alias`: `ssh <alias> -- sh -s`, see sshScriptSpec. */
  scriptSpec(alias: string): Promise<ProcessSpec>;
  /** This computer's verified copy of the pinned Node runtime for a machine; createRemoteRuntimeProvider. */
  runtime: RemoteRuntimeProvider;
  /** The pinned runtime's version; the provider's pins must name the same one. Default node-runtime.json's. */
  nodeVersion?: string;
  newToken?(): string;
  timeouts?: Partial<HostInstallerTimeouts>;
  /** How long an install waits for another one's lock on the same machine, in seconds. */
  lockWaitSeconds?: number;
};

export type { InstallStepProgress } from './hostInstallDriver';

const BASE64_LINE = 76;
/** Covers `b4m-host sign-out`, which bounds itself at SIGN_OUT_TIMEOUT_MS (host/headless/signOut.ts), in ms. */
const SIGN_OUT_BUDGET_MS = 15_000;
/** Headroom for the uninstall's Node cold starts and ssh handshake beyond its own waits, in ms. */
const UNINSTALL_SLACK_MS = 30_000;

type InstallFailureKind = Exclude<HostInstallFailure['kind'], 'runtimeDownloadFailed'>;

/** The codes the install scripts (remoteScripts.ts, runtimeInstallScript.ts) report before failing for a reason of their own. */
const INSTALL_ERROR_KINDS: ReadonlyMap<string, InstallFailureKind> = new Map<string, InstallFailureKind>([
  ['busy', 'installBusy'],
  ['verify', 'installFailed'],
  ['diskFull', 'diskFull'],
  ['runtimeMissing', 'runtimeMissing'],
  ['runtimeWrite', 'installFailed'],
  ['runtimeTools', 'unsupportedPlatform'],
  ['runtimeHash', 'hashMismatch'],
  ['runtimeExtract', 'installFailed'],
  ['runtimeExec', 'runtimeMissing'],
]);

const failure = (kind: InstallFailureKind, detail: string, stderrTail = ''): HostInstallFailure => ({
  kind,
  detail,
  stderrTail,
});

const lastLine = (stderrTail: string): string => {
  const line = stderrTail.trim().split('\n').pop()?.trim() ?? '';
  return line === '' ? '' : `: ${line}`;
};

const megabytes = (bytes: number): string => `${Math.round(bytes / 1_000_000)} MB`;

/** A runtime the provider could not supply, in terms the user can act on. */
export function runtimeFailure(result: RemoteRuntimeFailure): HostInstallFailure {
  const download = (reason: RuntimeDownloadFailureReason, detail: string): HostInstallFailure => ({
    kind: 'runtimeDownloadFailed',
    reason,
    detail,
    stderrTail: '',
  });
  switch (result.kind) {
    case 'unsupportedTarget':
      return failure('unsupportedPlatform', `No Node runtime is published for ${result.os} on ${result.arch}`);
    case 'offline':
      return download('offline', `Could not download the Node runtime from nodejs.org: ${result.message}`);
    case 'httpStatus':
      return download('http', `nodejs.org answered HTTP ${result.status} for ${result.url}`);
    case 'redirectRefused':
      return download(
        'http',
        `nodejs.org sent the download to ${result.location}, which Desktop does not download from`
      );
    case 'tooLarge':
      return download(
        'tooLarge',
        `The Node runtime download grew past ${megabytes(result.limitBytes)}, so Desktop stopped it`
      );
    case 'hashMismatch':
      return failure(
        'hashMismatch',
        `The downloaded Node runtime did not match its pinned SHA-256 (it was ${result.actual}), so nothing was installed`
      );
    case 'io':
      return /ENOSPC/.test(result.message)
        ? download(
            'localDiskFull',
            `This computer ran out of disk space while saving the Node runtime: ${result.message}`
          )
        : failure('installFailed', `Could not save the Node runtime on this computer: ${result.message}`);
    case 'aborted':
      return failure('installFailed', 'The Node runtime download was cancelled');
  }
}

const describeEnd = (result: RemoteScriptResult): string =>
  result.stalled
    ? 'stalled'
    : result.timedOut
      ? 'timed out'
      : result.code === null
        ? `ended by signal ${result.signal ?? 'unknown'}`
        : `exited with code ${result.code}`;

/** What Desktop says about a failed step; the script's own words, in the stderr tail, are shown first when there are any. */
function stepFailureDetail(
  kind: InstallFailureKind,
  alias: string,
  result: RemoteScriptResult,
  upload: 'uploading' | 'uploadingRuntime' | undefined
): string {
  switch (kind) {
    case 'installBusy':
      return `Another install to ${alias} is still running. Try again in a few minutes.`;
    case 'diskFull':
      return `${alias} ran out of disk space during the install`;
    case 'hashMismatch':
      return `The Node runtime copied to ${alias} did not match its pinned SHA-256, so nothing was installed`;
    case 'runtimeMissing':
      return `The Node runtime does not run on ${alias}`;
    default:
      return upload === 'uploadingRuntime'
        ? `Copying the Node runtime to ${alias} failed (the copy ${describeEnd(result)})`
        : `Installing the host program on ${alias} failed (the install ${describeEnd(result)})`;
  }
}

/** ssh's own failures (exit 255), as the connection reports them; null for anything else. */
function sshFailure(result: RemoteScriptResult, label: string): HostInstallFailure | null {
  if (result.timedOut || result.code !== 255) return null;
  return failureForExit(result.code, result.signal, result.stderrTail, label);
}

/** The commands that remove an install by hand, for a failure the user may finish themselves. */
const manualUninstall = (alias: string): string =>
  `To remove it by hand, run: ssh ${alias} '~/.b4m/host/bin/b4m-host stop; rm -rf ~/.b4m/host'`;

/**
 * Probes, installs and stops the host program on a remote machine, each step one fixed script
 * over ssh (see remoteScripts.ts). The host program runs on the pinned Node runtime, which an
 * install first puts on a machine that lacks it: downloaded to this computer and verified by the
 * runtime provider, then streamed to the machine and verified again there (runtimeInstallScript.ts).
 * Holds no state between calls and decides nothing about running work: callers (HostProvisioner)
 * serialize calls per host and choose when a daemon may be stopped. A second Desktop installing to
 * the same machine is kept out by the remote lock, and its runtime copy by names of its own.
 */
export class HostInstaller implements HostInstallDriver<RemoteHostProbe> {
  private readonly timeouts: HostInstallerTimeouts;
  private readonly newToken: () => string;
  private readonly nodeVersion: string;

  constructor(private readonly options: HostInstallerOptions) {
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts };
    this.newToken = options.newToken ?? (() => randomBytes(16).toString('hex'));
    this.nodeVersion = options.nodeVersion ?? remoteRuntimePins.nodeVersion;
  }

  /** What the machine has; rejects with HostInstallError when ssh fails or the answer cannot be read. */
  async probe(alias: string, options: { signal?: AbortSignal } = {}): Promise<RemoteHostProbe> {
    options.signal?.throwIfAborted();
    const result = await this.run(alias, PROBE_SCRIPT, { timeoutMs: this.timeouts.probeMs, signal: options.signal });
    // A cancelled probe ends like a failed one; the caller asked to stop, so that is what it hears.
    options.signal?.throwIfAborted();
    const ssh = sshFailure(result, alias);
    if (ssh) throw new HostInstallError(ssh);
    const probe = result.code === 0 && !result.timedOut ? parseHostProbe(result.lines) : null;
    if (!probe) {
      throw new HostInstallError(
        failure(
          'probeFailed',
          `Could not read what ${alias} reported about itself (the probe ${describeEnd(result)})`,
          result.stderrTail
        )
      );
    }
    return probe;
  }

  /**
   * Installs `artifact` on the machine `probe` describes and, unless `activate` is false, makes it
   * the active version; with false it is left beside the active one for `activate`. Installs the
   * pinned Node runtime first when the probe found none. Rejects with HostInstallError for a
   * machine the probe shows cannot run it, and for any step that fails; whatever an interrupted run
   * leaves behind, the next one clears.
   */
  async install(
    alias: string,
    artifact: HostArtifact,
    probe: RemoteHostProbe,
    onProgress: (progress: InstallStepProgress) => void = () => undefined,
    options: { activate?: boolean } = {}
  ): Promise<void> {
    const blocker = this.installBlocker(probe, alias);
    if (blocker) throw new HostInstallError(blocker);
    if (!hasRuntime(probe, this.nodeVersion)) await this.installRuntime(alias, probe, onProgress);
    const tarball = await readFile(artifact.tarballPath);
    const encoded = tarball.toString('base64');
    const payloadLines: string[] = [];
    for (let offset = 0; offset < encoded.length; offset += BASE64_LINE) {
      payloadLines.push(encoded.slice(offset, offset + BASE64_LINE));
    }
    const run = () =>
      this.runInstallStep(
        alias,
        installScript({
          version: artifact.version,
          sha256: artifact.sha256,
          nodeVersion: this.nodeVersion,
          token: this.newToken(),
          payloadLines,
          lockWaitSeconds: this.options.lockWaitSeconds,
          activate: options.activate,
        }),
        onProgress,
        { upload: 'uploading', timeoutMs: this.timeouts.installMs }
      );
    try {
      await run();
    } catch (error) {
      // An uninstall, or another Desktop's prune, can remove the runtime while this run waits for the lock.
      if (!(error instanceof HostInstallError) || error.failure.kind !== 'runtimeMissing') throw error;
      await this.installRuntime(alias, probe, onProgress);
      await run();
    }
  }

  /**
   * Makes `version`, already installed by `install` with `activate: false`, the active version.
   * The runtime that install put on the machine is checked by the script itself.
   */
  async activate(
    alias: string,
    version: string,
    _probe: RemoteHostProbe,
    onProgress: (progress: InstallStepProgress) => void = () => undefined
  ): Promise<void> {
    const script = activateScript({
      version,
      nodeVersion: this.nodeVersion,
      token: this.newToken(),
      lockWaitSeconds: this.options.lockWaitSeconds,
    });
    await this.runInstallStep(alias, script, onProgress, { timeoutMs: this.timeouts.installMs });
  }

  /**
   * Removes every version but `keep` and the running daemon's, and every Node runtime but the
   * pinned one and the running daemon's. Does nothing on a machine an install would refuse.
   */
  async pruneVersions(alias: string, keep: string, probe: RemoteHostProbe): Promise<void> {
    if (this.installBlocker(probe, alias)) return;
    const script = pruneScript({
      version: keep,
      nodeVersion: this.nodeVersion,
      token: this.newToken(),
      lockWaitSeconds: this.options.lockWaitSeconds,
    });
    await this.runInstallStep(alias, script, () => undefined, { timeoutMs: this.timeouts.installMs });
  }

  /** The remote rule (hostProbe.ts installBlocker), against this installer's pinned runtime. */
  installBlocker(probe: RemoteHostProbe, alias: string): HostInstallFailure | null {
    return installBlocker(probe, alias, this.nodeVersion);
  }

  /** Whether the launcher is one an older Desktop wrote, running on the machine's own Node.js. */
  launcherUsesMachineNode(probe: RemoteHostProbe): boolean {
    return probe.launcherNode.kind === 'system';
  }

  /** Gets the pinned runtime from the provider and copies it to the machine, reporting both steps. */
  private async installRuntime(
    alias: string,
    probe: RemoteHostProbe,
    onProgress: (progress: InstallStepProgress) => void
  ): Promise<void> {
    const runtime = await this.options.runtime.ensure(
      { os: probe.os, arch: probe.arch },
      {
        onProgress: ({ receivedBytes, totalBytes }) =>
          onProgress({ phase: 'downloadingRuntime', receivedBytes, totalBytes }),
      }
    );
    if (runtime.kind !== 'ready') throw new HostInstallError(runtimeFailure(runtime));
    if (runtime.nodeVersion !== this.nodeVersion) {
      throw new HostInstallError(
        failure(
          'installFailed',
          `The runtime provider supplied Node.js ${runtime.nodeVersion}, not the pinned ${this.nodeVersion}`
        )
      );
    }
    const script = runtimeInstallScript({
      nodeVersion: runtime.nodeVersion,
      // The cache keeps each archive under its official name, whose stem is the archive's top directory.
      archiveDirectory: basename(runtime.path).replace(/\.tar\.gz$/, ''),
      sha256: runtime.sha256,
      token: this.newToken(),
    });
    await this.runInstallStep(alias, script, onProgress, {
      upload: 'uploadingRuntime',
      payload: { path: runtime.path, bytes: runtime.bytes, readyLine: RUNTIME_READY_LINE },
      timeoutMs: this.timeouts.runtimeMs,
      stallMs: this.timeouts.runtimeStallMs,
    });
  }

  private async runInstallStep(
    alias: string,
    script: string,
    onProgress: (progress: InstallStepProgress) => void,
    step: {
      /** The phase the bytes sent report as; none for a step with nothing to upload. */
      upload?: 'uploading' | 'uploadingRuntime';
      payload?: RemoteScriptOptions['payload'];
      timeoutMs: number;
      stallMs?: number;
    }
  ): Promise<void> {
    const reported: { errorCode: string | null; finished: boolean } = { errorCode: null, finished: false };
    const phasePrefix = `${INSTALL_PREFIX} phase `;
    const errorPrefix = `${INSTALL_PREFIX} error `;
    const { upload } = step;
    const result = await this.run(alias, script, {
      timeoutMs: step.timeoutMs,
      stallMs: step.stallMs,
      payload: step.payload,
      onSent: upload ? (sentBytes, totalBytes) => onProgress({ phase: upload, sentBytes, totalBytes }) : undefined,
      onLine: line => {
        if (line.startsWith(errorPrefix)) reported.errorCode = line.slice(errorPrefix.length);
        if (!line.startsWith(phasePrefix)) return;
        const phase = line.slice(phasePrefix.length);
        if (phase === 'verifying' || phase === 'activating') onProgress({ phase });
        if (phase === 'installed') reported.finished = true;
      },
    });
    if (result.code === 0 && reported.finished) return;
    const ssh = sshFailure(result, alias);
    if (ssh) throw new HostInstallError(ssh);
    const kind =
      (reported.errorCode === null ? undefined : INSTALL_ERROR_KINDS.get(reported.errorCode)) ?? 'installFailed';
    throw new HostInstallError(failure(kind, stepFailureDetail(kind, alias, result, upload), result.stderrTail));
  }

  /** Stops the machine's daemon, if one runs, and waits for it to exit. */
  async stopDaemon(alias: string): Promise<void> {
    const result = await this.run(alias, STOP_DAEMON_SCRIPT, { timeoutMs: this.timeouts.stopMs });
    if (result.code === 0 && !result.timedOut) return;
    const ssh = sshFailure(result, alias);
    throw new HostInstallError(
      ssh ??
        failure('installFailed', `Could not stop the host on ${alias} (it ${describeEnd(result)})`, result.stderrTail)
    );
  }

  /**
   * Stops the daemon and removes ~/.b4m/host, sign-in included; succeeds where nothing is
   * installed. Waits for another install's lock like an install does.
   */
  async uninstall(alias: string): Promise<void> {
    const lockWaitSeconds = this.options.lockWaitSeconds ?? INSTALL_LOCK_WAIT_SECONDS;
    const script = uninstallScript({ token: this.newToken(), lockWaitSeconds });
    const reported: { errorCode: string | null; removed: boolean } = { errorCode: null, removed: false };
    const result = await this.run(alias, script, {
      timeoutMs:
        this.timeouts.stopMs +
        (lockWaitSeconds + UNINSTALL_KILL_WAIT_SECONDS) * 1000 +
        SIGN_OUT_BUDGET_MS +
        UNINSTALL_SLACK_MS,
      onLine: line => {
        if (line.startsWith(`${UNINSTALL_PREFIX} error `)) {
          reported.errorCode = line.slice(`${UNINSTALL_PREFIX} error `.length);
        }
        if (line === `${UNINSTALL_PREFIX} phase removed`) reported.removed = true;
      },
    });
    if (result.code === 0 && reported.removed) return;
    const ssh = sshFailure(result, alias);
    if (ssh) throw new HostInstallError(ssh);
    const detail =
      reported.errorCode === 'busy'
        ? `An install to ${alias} is still running. Try again in a few minutes.`
        : reported.errorCode === 'shared'
          ? `${alias} reaches the host program a Bike4Mind Desktop on that machine runs; uninstall it there instead.`
          : reported.errorCode === 'running'
            ? `Could not stop the host on ${alias}, so its files were left in place (its stored sign-in may already be cleared). ${manualUninstall(alias)}`
            : `Uninstalling the host program from ${alias} failed (the uninstall ${describeEnd(result)}${lastLine(result.stderrTail)}). ${manualUninstall(alias)}`;
    // No stderrTail: the renderer shows stderr in place of the detail, which carries the manual command.
    throw new HostInstallError(
      failure(reported.errorCode === 'busy' ? 'installBusy' : 'installFailed', detail),
      reported.errorCode === 'busy' || reported.errorCode === 'shared'
    );
  }

  private async run(
    alias: string,
    script: string,
    options: Parameters<typeof runRemoteScript>[2]
  ): Promise<RemoteScriptResult> {
    const spec = await this.options.scriptSpec(alias);
    try {
      return await runRemoteScript(spec, script, options);
    } catch (error) {
      throw new HostInstallError(
        failure(
          'sshFailed',
          `Could not start ${spec.command} to reach ${alias}: ${error instanceof Error ? error.message : String(error)}`
        )
      );
    }
  }
}
