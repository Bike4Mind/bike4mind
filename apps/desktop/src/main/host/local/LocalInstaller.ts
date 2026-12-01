import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, constants as fsConstants } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { HostInstallFailure } from '@shared/hostConnection';
import { daemonPaths, inspectDaemon } from '../../../host/headless/daemonFiles';
import { HOST_EXIT_CODES } from '../../../host/headless/exitCodes';
import { isHostVersion, type HostArtifact } from '../remote/install/hostArtifact';
import { HostInstallError } from '../remote/install/HostInstaller';
import type { HostInstallDriver, InstallStepProgress } from '../remote/install/hostInstallDriver';
import type { HostProbe } from '../remote/install/hostProbe';
import { readCurrentPointer, writeCurrentPointer } from './currentPointer';
import { HostTarballError, readHostTarball } from './hostTarball';
import { acquireInstallLock, INSTALL_LOCK_STALE_MS, InstallLockHeldError } from './installLock';
import {
  CURRENT_FILE,
  INSTALL_LOCK_FILE,
  localHostPaths,
  RUNTIME_LICENSE_FILE,
  runtimeBinaryName,
  STAGING_SUFFIX,
  type LocalHostPaths,
} from './localHostPaths';
import { runRuntime, type SpawnRuntime } from './runtimeProcess';

/**
 * A step of an install, for tests that stand in for a crash there: after the build and the
 * runtime are copied into `<version>.tmp`, after both are verified, right before that directory
 * is renamed into place, and right before `current.json` names it.
 */
export type LocalInstallStep = 'copied' | 'verified' | 'beforeRename' | 'beforePointerWrite';

export type LocalInstallerTimeouts = {
  /** Running an installed build's `version`, in ms. */
  versionMs: number;
  /** Running `stop`; the host program itself waits up to 15 s for the daemon, in ms. */
  stopMs: number;
};

export type LocalInstallerOptions = {
  /** localHostRoot(): `~/.b4m/host`, or `~/.b4m/host-dev` for a source run. */
  root: string;
  /** Where this Desktop's pinned Node runtime is: the app's `node-runtime` resource. */
  runtimeDirectory: string;
  platform?: NodeJS.Platform;
  arch?: string;
  /** How long an install waits for another one's lock, in ms. Default 120 s, as remote installs wait. */
  lockWaitMs?: number;
  timeouts?: Partial<LocalInstallerTimeouts>;
  spawnProcess?: SpawnRuntime;
  newToken?(): string;
  log?(message: string): void;
  /** Test seam: runs at each LocalInstallStep; a rejection there stands in for a crash. */
  atStep?(step: LocalInstallStep): Promise<void> | void;
};

const DEFAULT_TIMEOUTS: LocalInstallerTimeouts = { versionMs: 30_000, stopMs: 30_000 };
const DEFAULT_LOCK_WAIT_MS = 120_000;

/** The pinned runtime as the host manifest names it (scripts/node-runtime.cjs). */
const manifestSchema = z.object({
  version: z.string(),
  tarball: z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }),
  files: z.array(z.object({ path: z.string().min(1), size: z.number().int().nonnegative() })),
  node: z
    .object({
      version: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/),
      platform: z.string(),
      binarySha256: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .optional(),
});
type LocalManifest = z.infer<typeof manifestSchema>;

/** `uname -s` and `uname -m` names, which HostProbe carries. */
const SYSTEM_NAMES: Readonly<Record<string, string>> = { darwin: 'Darwin', linux: 'Linux', win32: 'Windows_NT' };
const MACHINE_NAMES: Readonly<Record<string, string>> = { x64: 'x86_64', arm64: 'arm64' };
const SUPPORTED_PLATFORMS: ReadonlySet<string> = new Set(['darwin', 'linux']);

const failure = (kind: HostInstallFailure['kind'], detail: string, stderrTail = ''): HostInstallError =>
  new HostInstallError({ kind, detail, stderrTail });

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null)?.code;

/** Out of space or quota: the user frees space and retries. */
const DISK_FULL_CODES: ReadonlySet<string> = new Set(['ENOSPC', 'EDQUOT']);

function sha256OfFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', chunk => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false
  );

/**
 * Probes, installs, activates and stops this computer's host program, entirely in Node: no shell,
 * no tar, no symlink. The only process it starts is a version's own pinned runtime running that
 * version's entry script (`version`, `stop`), always with an argument array.
 *
 * An install copies the build (unpacked from the shipped tarball, whose hash and file list are
 * checked against the shipped manifest) and the runtime (checked against the manifest's
 * `node.binarySha256`) into `versions/<v>.tmp`, checks that the copy reports `<v>`, then renames it
 * into place. Activation writes `current.json` atomically, then prunes every version except the
 * current one, the one before it, and the running daemon's. Every step runs under the `wx` install
 * lock, and each install first clears what an interrupted one left, so a crash at any point
 * leaves either the old version active or the new one complete.
 *
 * Like HostInstaller it holds no state between calls and decides nothing about running work:
 * HostProvisioner decides when a daemon may be stopped.
 */
export class LocalInstaller implements HostInstallDriver {
  private readonly paths: LocalHostPaths;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly timeouts: LocalInstallerTimeouts;
  private readonly newToken: () => string;
  private readonly log: (message: string) => void;

  constructor(private readonly options: LocalInstallerOptions) {
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.paths = localHostPaths(options.root, this.platform);
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts };
    this.newToken = options.newToken ?? (() => randomBytes(16).toString('hex'));
    this.log = options.log ?? (() => undefined);
  }

  private get shippedRuntime(): string {
    return join(this.options.runtimeDirectory, runtimeBinaryName(this.platform));
  }

  /**
   * What this computer has. `node` is the runtime this Desktop ships, which an install copies (its
   * version is checked at install time against the manifest, so it is not reported here); the
   * launcher is `current.json` and the version it names; tar is never needed.
   */
  async probe(target: string): Promise<HostProbe> {
    try {
      return {
        os: SYSTEM_NAMES[this.platform] ?? this.platform,
        arch: MACHINE_NAMES[this.arch] ?? this.arch,
        hasTar: true,
        node: (await exists(this.shippedRuntime)) ? { path: this.shippedRuntime, version: '', major: null } : null,
        installedVersions: await this.installedVersions(),
        launcher: await this.launcherState(),
        daemon: await this.daemonState(),
      };
    } catch (error) {
      throw failure('probeFailed', `Could not read what ${target} has installed: ${messageOf(error)}`);
    }
  }

  installBlocker(probe: HostProbe, target: string): HostInstallFailure | null {
    if (!SUPPORTED_PLATFORMS.has(this.platform)) {
      return {
        kind: 'unsupportedPlatform',
        detail: `${target} runs ${probe.os}; the local host program runs on macOS and Linux`,
        stderrTail: '',
      };
    }
    if (!probe.node) {
      return {
        kind: 'runtimeMissing',
        detail: `This copy of Bike4Mind has no Node runtime for its local host (looked in ${this.options.runtimeDirectory}). Reinstall Bike4Mind.`,
        stderrTail: '',
      };
    }
    return null;
  }

  async install(
    target: string,
    artifact: HostArtifact,
    _probe: HostProbe,
    onProgress: (progress: InstallStepProgress) => void = () => undefined,
    options: { activate?: boolean } = {}
  ): Promise<void> {
    await this.locked(target, async token => {
      const directory = this.paths.version(artifact.version);
      if (await this.versionRuns(directory, artifact.version)) onProgress({ phase: 'verifying' });
      else await this.stage(artifact, onProgress);
      if (options.activate !== false) await this.activateLocked(artifact.version, onProgress, token);
    });
  }

  async activate(
    target: string,
    version: string,
    _probe: HostProbe,
    onProgress: (progress: InstallStepProgress) => void = () => undefined
  ): Promise<void> {
    await this.locked(target, async token => {
      if (!(await this.versionRuns(this.paths.version(version), version))) {
        throw failure('installFailed', `Version ${version} of the host program is not installed on ${target}`);
      }
      await this.activateLocked(version, onProgress, token);
    });
  }

  /** Stops the daemon through the active build (or, with none, the running daemon's own build). */
  async stopDaemon(target: string): Promise<void> {
    const pointer = await readCurrentPointer(this.paths.current).catch(() => ({ state: 'unreadable' as const }));
    const daemon = await this.daemonState().catch(() => ({ state: 'unknown' as const }));
    const candidates = [
      pointer.state === 'present' ? pointer.pointer.version : null,
      daemon.state === 'running' ? daemon.version : null,
    ];
    let version: string | null = null;
    for (const candidate of candidates) {
      if (candidate && (await this.versionComplete(this.paths.version(candidate)))) {
        version = candidate;
        break;
      }
    }
    if (!version) {
      if (daemon.state === 'none') return;
      throw failure('installFailed', `Could not stop the host on ${target}: no installed build can reach its daemon`);
    }
    const directory = this.paths.version(version);
    const run = await this.run(directory, ['stop', '--data-dir', this.paths.root], this.timeouts.stopMs, target);
    if (run.code === HOST_EXIT_CODES.ok && !run.timedOut) return;
    throw failure(
      'installFailed',
      `Could not stop the host on ${target} (it ${run.timedOut ? 'timed out' : `exited with ${run.code ?? run.signal}`})`,
      run.stderrTail
    );
  }

  /** Runs `task` under the install lock, after clearing what an interrupted install left; maps every failure to a HostInstallError. */
  private async locked(target: string, task: (token: string) => Promise<void>): Promise<void> {
    const token = this.newToken();
    try {
      await mkdir(this.paths.versions, { recursive: true, mode: 0o700 });
      await chmod(this.paths.root, 0o700);
      const lock = await acquireInstallLock(this.paths.installLock, {
        token,
        waitMs: this.options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS,
      });
      try {
        await this.sweep();
        await task(token);
      } finally {
        // What a failed step left goes now; what a crash leaves, the next install's sweep clears.
        await this.sweep().catch(() => undefined);
        await lock.release();
      }
    } catch (error) {
      throw this.asInstallError(error, target);
    }
  }

  private asInstallError(error: unknown, target: string): HostInstallError {
    if (error instanceof HostInstallError) return error;
    if (error instanceof InstallLockHeldError) {
      return failure(
        'installBusy',
        `Another Bike4Mind is installing the host program on ${target}. Try again once it finishes.`
      );
    }
    if (error instanceof HostTarballError) return failure('hashMismatch', error.message);
    const code = errorCode(error);
    if (code !== undefined && DISK_FULL_CODES.has(code)) {
      return failure('diskFull', `The disk ran out of space while installing the host program on ${target}`);
    }
    return failure('installFailed', `Installing the host program on ${target} failed: ${messageOf(error)}`);
  }

  /** Removes unfinished installs, pointer writes and abandoned lock leftovers. Runs under the lock. */
  private async sweep(): Promise<void> {
    for (const name of await readdir(this.paths.versions)) {
      if (name.endsWith(STAGING_SUFFIX)) await rm(join(this.paths.versions, name), { recursive: true, force: true });
    }
    for (const name of await readdir(this.paths.root)) {
      const path = join(this.paths.root, name);
      if (name.startsWith(`${CURRENT_FILE}.`) && name.endsWith(STAGING_SUFFIX)) await rm(path, { force: true });
      // A lock another installer is clearing right now is young; only an old one was left by a crash.
      if (name.startsWith(`${INSTALL_LOCK_FILE}.`)) {
        const modified = await stat(path).then(
          found => found.mtimeMs,
          () => Date.now()
        );
        if (Date.now() - modified > INSTALL_LOCK_STALE_MS) await rm(path, { force: true });
      }
    }
  }

  /** Unpacks, copies and verifies `artifact` in `<v>.tmp`, then renames it into place. */
  private async stage(artifact: HostArtifact, onProgress: (progress: InstallStepProgress) => void): Promise<void> {
    const { version } = artifact;
    const manifest = await this.readManifest(artifact);
    const node = this.requireRuntimeEntry(manifest);
    const staging = this.paths.version(version, true);
    const directory = this.paths.version(version);
    await mkdir(staging, { mode: 0o700 });

    const tarball = await readFile(artifact.tarballPath);
    if (createHash('sha256').update(tarball).digest('hex') !== manifest.tarball.sha256) {
      throw failure(
        'hashMismatch',
        `The host program in this Desktop (${artifact.tarballPath}) does not match its manifest`
      );
    }
    const entries = readHostTarball(tarball);
    const expected = new Map(manifest.files.map(file => [file.path, file.size]));
    if (entries.length !== expected.size || entries.some(entry => expected.get(entry.path) !== entry.data.length)) {
      throw failure('hashMismatch', 'The host program tarball does not hold the files its manifest lists');
    }
    for (const entry of entries) {
      const path = join(staging, entry.path);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, entry.data, { mode: 0o644 });
    }
    const runtime = this.paths.runtime(staging);
    await mkdir(dirname(runtime), { mode: 0o700 });
    try {
      await copyFile(this.shippedRuntime, runtime, fsConstants.COPYFILE_FICLONE);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') throw this.runtimeMissing();
      throw error;
    }
    const license = join(this.options.runtimeDirectory, RUNTIME_LICENSE_FILE);
    if (await exists(license)) await copyFile(license, join(dirname(runtime), RUNTIME_LICENSE_FILE));
    await chmod(runtime, 0o755);
    await this.options.atStep?.('copied');

    onProgress({ phase: 'verifying' });
    if ((await sha256OfFile(runtime)) !== node.binarySha256) {
      throw failure(
        'hashMismatch',
        `The Node runtime in this Desktop (${this.shippedRuntime}) does not match its manifest`
      );
    }
    const run = await this.run(staging, ['version'], this.timeouts.versionMs, 'the copied build');
    const reported = run.stdout.split('\n')[0]?.trim() ?? '';
    if (run.code !== HOST_EXIT_CODES.ok || reported !== version) {
      throw failure(
        'installFailed',
        `The copied host program did not report version ${version} (it ${run.timedOut ? 'timed out' : `exited with ${run.code ?? run.signal} and printed ${JSON.stringify(reported)}`})`,
        run.stderrTail
      );
    }
    await this.options.atStep?.('verified');

    await this.options.atStep?.('beforeRename');
    await rm(directory, { recursive: true, force: true });
    await rename(staging, directory);
  }

  /** Points `current.json` at `version`, then prunes. Runs under the lock. */
  private async activateLocked(
    version: string,
    onProgress: (progress: InstallStepProgress) => void,
    token: string
  ): Promise<void> {
    onProgress({ phase: 'activating' });
    const before = await readCurrentPointer(this.paths.current);
    const previous =
      before.state !== 'present'
        ? null
        : before.pointer.version === version
          ? before.pointer.previous
          : before.pointer.version;
    await this.options.atStep?.('beforePointerWrite');
    await writeCurrentPointer(this.paths.current, { schema: 1, version, previous }, token);
    await this.prune([version, previous]);
  }

  /**
   * The prune rule: keep the current version and the one before it (a rollback target, and what
   * an older daemon still runs on right after an update), plus the running daemon's, whatever it
   * is. Only ever called after a pointer write succeeded; a version it cannot remove stays.
   */
  private async prune(keep: ReadonlyArray<string | null>): Promise<void> {
    const daemon = await this.daemonState().catch(() => ({ state: 'unknown' as const }));
    if (daemon.state === 'unknown') return;
    const kept = new Set([...keep, daemon.state === 'running' ? daemon.version : null]);
    for (const name of await this.installedVersions()) {
      if (kept.has(name)) continue;
      await rm(this.paths.version(name), { recursive: true, force: true }).catch((error: unknown) =>
        this.log(`HOST local: could not remove version ${name}: ${messageOf(error)}`)
      );
    }
  }

  private async readManifest(artifact: HostArtifact): Promise<LocalManifest> {
    const path = join(dirname(artifact.tarballPath), 'manifest.json');
    let parsed: ReturnType<typeof manifestSchema.safeParse>;
    try {
      parsed = manifestSchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
    } catch (error) {
      throw failure('artifactUnavailable', `Could not read the host program manifest ${path}: ${messageOf(error)}`);
    }
    if (!parsed.success || parsed.data.version !== artifact.version) {
      throw failure('artifactUnavailable', `${path} does not describe host program ${artifact.version}`);
    }
    return parsed.data;
  }

  /** The manifest's runtime entry, which must be this platform's. */
  private requireRuntimeEntry(manifest: LocalManifest): NonNullable<LocalManifest['node']> {
    const key = `${this.platform}-${this.arch}`;
    if (!manifest.node || manifest.node.platform !== key) throw this.runtimeMissing();
    return manifest.node;
  }

  private runtimeMissing(): HostInstallError {
    return failure(
      'runtimeMissing',
      `This copy of Bike4Mind has no Node runtime for its local host on ${this.platform}-${this.arch} (looked in ${this.options.runtimeDirectory}). Reinstall Bike4Mind.`
    );
  }

  /** Runs the runtime in `directory` on that directory's entry script. */
  private async run(directory: string, args: readonly string[], timeoutMs: number, label: string) {
    try {
      return await runRuntime(this.paths.runtime(directory), [this.paths.entry(directory), ...args], {
        cwd: this.paths.root,
        timeoutMs,
        spawnProcess: this.options.spawnProcess,
      });
    } catch (error) {
      throw failure('installFailed', `Could not start the Node runtime for ${label}: ${messageOf(error)}`);
    }
  }

  /** Both halves of a version are on disk: what a rename into place guarantees. */
  private async versionComplete(directory: string): Promise<boolean> {
    return (await exists(this.paths.entry(directory))) && (await exists(this.paths.runtime(directory)));
  }

  /** The version in `directory` is complete and reports `version`. */
  private async versionRuns(directory: string, version: string): Promise<boolean> {
    if (!(await this.versionComplete(directory))) return false;
    const run = await runRuntime(this.paths.runtime(directory), [this.paths.entry(directory), 'version'], {
      cwd: this.paths.root,
      timeoutMs: this.timeouts.versionMs,
      spawnProcess: this.options.spawnProcess,
    }).catch(() => null);
    return run !== null && run.code === HOST_EXIT_CODES.ok && run.stdout.split('\n')[0]?.trim() === version;
  }

  private async installedVersions(): Promise<string[]> {
    const names = await readdir(this.paths.versions).catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') return [];
      throw error;
    });
    return names.filter(name => isHostVersion(name)).sort();
  }

  private async launcherState(): Promise<HostProbe['launcher']> {
    const read = await readCurrentPointer(this.paths.current);
    if (read.state === 'absent') return { state: 'absent' };
    if (read.state === 'unreadable') return { state: 'fails', exitCode: HOST_EXIT_CODES.failure };
    const { version } = read.pointer;
    if (!(await this.versionComplete(this.paths.version(version)))) {
      return { state: 'fails', exitCode: HOST_EXIT_CODES.nodeMissing };
    }
    return { state: 'works', version };
  }

  private async daemonState(): Promise<HostProbe['daemon']> {
    const inspected = await inspectDaemon(daemonPaths(this.paths.root));
    if (inspected.state === 'stopped' || inspected.state === 'stale') return { state: 'none' };
    const version = inspected.record?.version;
    return version && isHostVersion(version) ? { state: 'running', version } : { state: 'unknown' };
  }
}
