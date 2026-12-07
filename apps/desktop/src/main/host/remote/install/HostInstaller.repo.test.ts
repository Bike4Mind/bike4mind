import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { HOST_EXIT_CODES } from '../../../../host/headless/exitCodes';
import type { ProcessSpec } from '../processTransport';
import { relateHostBuild } from '@shared/hostBuild';
import type { HostRunningWork } from '@shared/hostConnection';
import {
  remoteRuntimeKeyOf,
  remoteRuntimePins,
  resolveRemoteRuntimeTarget,
  type RemoteRuntimeProvider,
} from '../runtime';
import type { HostArtifact } from './hostArtifact';
import { HostInstallError, HostInstaller, type HostInstallerTimeouts, type InstallStepProgress } from './HostInstaller';
import { HostProvisioner } from './HostProvisioner';
import { launcherScript } from './remoteScripts';
import { RUNTIME_LEFTOVER_SECONDS } from './runtimeInstallScript';

/*
 * Runs the real remote scripts with `sh -s` on this machine, standing in for `ssh <alias> -- sh -s`,
 * against a temporary HOME. PATH holds only the tools a remote machine is expected to have and no
 * Node.js at all: the scripts run on the pinned runtime the installer puts there. That runtime is a
 * stand-in archive laid out like the official one, whose `bin/node` reports the pinned version and
 * hands everything else to the Node.js running these tests.
 * A repo-lane test: it starts a few hundred processes and takes tens of seconds.
 */

const BASE_TOOLS = [
  'sh',
  'uname',
  'tar',
  'gzip',
  'mkdir',
  'chmod',
  'ln',
  'readlink',
  'date',
  'mv',
  'rm',
  'sleep',
  'cat',
  'head',
  'tail',
  'rmdir',
  'sed',
  'ps',
  'tr',
  'grep',
  'df',
];
const SHA_TOOLS = ['sha256sum', 'shasum', 'openssl'] as const;
const PINNED = remoteRuntimePins.nodeVersion;
/** The line a launcher written for the pinned runtime names its node with; a prune requires it. */
const PINNED_NODE_LINE = `node="$HOME/.b4m/host/runtime/${PINNED}/bin/node"`;

const which = (tool: string): string | null => {
  const found = spawnSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
  return found.startsWith('/') ? found : null;
};
const AVAILABLE_SHA_TOOLS = SHA_TOOLS.filter(tool => which(tool) !== null);
/** getconf answers glibc's version on glibc Linux; elsewhere it is not needed. */
const GETCONF = which('getconf');

let root: string;
let home: string;
let tools: string;
let runtimeArchive: { path: string; sha256: string; bytes: number };
let provider: { ensure: Mock<RemoteRuntimeProvider['ensure']> };

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

/** Links the tools a remote machine has into the fake PATH, with only `sha` of the SHA-256 tools. */
function linkTools(sha: readonly string[] = AVAILABLE_SHA_TOOLS.slice(0, 1)): void {
  rmSync(tools, { recursive: true, force: true });
  mkdirSync(tools);
  for (const tool of [...BASE_TOOLS, ...sha, ...(GETCONF ? ['getconf'] : [])]) {
    const found = which(tool);
    if (!found) throw new Error(`This machine has no ${tool}, which the script tests need`);
    symlinkSync(found, join(tools, tool));
  }
}

function scriptSpec(overrides: Partial<ProcessSpec> = {}): ProcessSpec {
  return {
    command: '/bin/sh',
    args: ['-s'],
    env: { HOME: home, PATH: tools },
    label: 'test-host',
    ...overrides,
  };
}

function installer(
  spec: ProcessSpec = scriptSpec(),
  lockWaitSeconds?: number,
  timeouts: Partial<HostInstallerTimeouts> = {}
): HostInstaller {
  return new HostInstaller({
    scriptSpec: async () => spec,
    runtime: provider,
    lockWaitSeconds,
    timeouts: { installMs: 60_000, runtimeMs: 60_000, ...timeouts },
  });
}

/**
 * A runtime archive laid out like nodejs.org's (`node-v<version>-<os>-<arch>/bin/node`) for this
 * machine. Its node reports `reports` and runs everything else on the Node.js running the tests.
 */
function standInRuntime(options: { reports?: string; executable?: boolean; padding?: number } = {}) {
  const target = resolveRemoteRuntimeTarget(process.platform, process.arch);
  if (!target) throw new Error(`No remote runtime target for ${process.platform} ${process.arch}`);
  const directory = `node-v${PINNED}-${remoteRuntimeKeyOf(target)}`;
  const source = join(root, `runtime-${randomBytes(4).toString('hex')}`);
  mkdirSync(join(source, directory, 'bin'), { recursive: true });
  const node = join(source, directory, 'bin', 'node');
  writeFileSync(
    node,
    `#!/bin/sh\nif [ "$1" = --version ]; then echo v${options.reports ?? PINNED}; exit 0; fi\nexec '${process.execPath}' "$@"\n`
  );
  chmodSync(node, options.executable === false ? 0o644 : 0o755);
  if (options.padding) writeFileSync(join(source, directory, 'padding.bin'), randomBytes(options.padding));
  const path = join(source, `${directory}.tar.gz`);
  execFileSync('tar', ['-czf', path, '-C', source, directory]);
  const bytes = readFileSync(path);
  return { path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

/** A provider that hands out `archive` as the verified pinned runtime, reporting one download step. */
function providing(archive = runtimeArchive, sha256 = archive.sha256) {
  return vi.fn<RemoteRuntimeProvider['ensure']>(async (_target, options) => {
    options?.onProgress?.({ receivedBytes: archive.bytes, totalBytes: archive.bytes });
    return { kind: 'ready', path: archive.path, sha256, bytes: archive.bytes, nodeVersion: PINNED, source: 'download' };
  });
}

/** A packed build whose `version` command prints `reports`; `padding` bytes of noise make the upload long. */
function artifact(version: string, options: { reports?: string; padding?: number } = {}): HostArtifact {
  const source = join(root, `build-${version}-${randomBytes(4).toString('hex')}`);
  mkdirSync(source);
  writeFileSync(
    join(source, 'b4m-host.cjs'),
    [
      `const command = process.argv[2];`,
      `if (command === 'version') { console.log(${JSON.stringify(options.reports ?? version)}); process.exit(0); }`,
      `if (command === 'stop') { require('fs').writeFileSync(require('path').join(process.env.HOME, 'stopped'), ${JSON.stringify(version)}); process.exit(0); }`,
      `if (command === 'daemon') { setInterval(() => {}, 1000); } else { process.exit(1); }`,
    ].join('\n')
  );
  if (options.padding) writeFileSync(join(source, 'padding.bin'), randomBytes(options.padding));
  const tarballPath = `${source}.tar.gz`;
  execFileSync('tar', ['-czf', tarballPath, '-C', source, '.']);
  const bytes = readFileSync(tarballPath);
  return { version, tarballPath, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

const hostDirectory = () => join(home, '.b4m', 'host');
const runtimeDirectory = () => join(hostDirectory(), 'runtime');
const installedVersions = () => readdirSync(join(hostDirectory(), 'versions')).sort();
const runtimeEntries = () => (existsSync(runtimeDirectory()) ? readdirSync(runtimeDirectory()).sort() : []);
const launcher = () => join(hostDirectory(), 'bin', 'b4m-host');
/** The lock is a symlink to a name that is not a file, so existsSync would always say no. */
const lockHeld = (): boolean => {
  try {
    lstatSync(join(hostDirectory(), 'install.lock'));
    return true;
  } catch {
    return false;
  }
};

/** Runs the launcher the way the remote `connect` would, with no node on PATH. */
function runLauncher(...args: string[]) {
  return spawnSync(launcher(), args, { env: { HOME: home, PATH: '/nonexistent' }, encoding: 'utf8' });
}

async function installFresh(
  target: HostInstaller,
  build: HostArtifact,
  onProgress?: (progress: InstallStepProgress) => void
) {
  const probe = await target.probe('test-host');
  await target.install('test-host', build, probe, onProgress);
}

async function failureOf(promise: Promise<unknown>): Promise<HostInstallError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  );
  if (!(error instanceof HostInstallError)) throw new Error(`Expected a HostInstallError, got ${String(error)}`);
  return error;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'b4m-install-'));
  home = join(root, 'home');
  tools = join(root, 'tools');
  mkdirSync(home);
  linkTools();
  runtimeArchive = standInRuntime();
  provider = { ensure: providing() };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('HostInstaller.probe', () => {
  it('reads a machine with nothing installed and no Node.js', async () => {
    const probe = await installer().probe('test-host');
    expect(['Darwin', 'Linux']).toContain(probe.os);
    expect(probe.tools).toEqual({ tar: true, gzip: true, sha: AVAILABLE_SHA_TOOLS[0] });
    expect(probe.libc).toBe(probe.os === 'Darwin' ? null : GETCONF ? 'glibc' : 'unknown');
    expect(probe.freeKb).toBeGreaterThan(0);
    expect(probe.runtimes).toEqual([]);
    expect(probe.installedVersions).toEqual([]);
    expect(probe.launcherNode).toEqual({ kind: 'absent' });
    expect(probe.launcher).toEqual({ state: 'absent' });
    expect(probe.daemon).toEqual({ state: 'none' });
  });

  it.each(AVAILABLE_SHA_TOOLS)('finds %s when it is the only SHA-256 tool', async tool => {
    linkTools([tool]);
    expect((await installer().probe('test-host')).tools.sha).toBe(tool);
  });

  it('reports no SHA-256 tool and no gzip, which the blocker names', async () => {
    linkTools([]);
    rmSync(join(tools, 'gzip'));
    const target = installer();
    const probe = await target.probe('test-host');
    expect(probe.tools).toEqual({ tar: true, gzip: false, sha: null });
    const error = await failureOf(target.install('test-host', artifact('1.0.0'), probe));
    expect(error.failure).toMatchObject({ kind: 'unsupportedPlatform', detail: expect.stringContaining('gzip') });
    expect(provider.ensure).not.toHaveBeenCalled();
    expect(existsSync(hostDirectory())).toBe(false);
  });

  it('reads the free space df reports, and refuses an install that would not fit', async () => {
    rmSync(join(tools, 'df'));
    writeExecutable(
      join(tools, 'df'),
      '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/disk1 1000000 900000 204800 90% /home"\n'
    );
    const target = installer();
    const probe = await target.probe('test-host');
    expect(probe.freeKb).toBe(204800);
    expect((await failureOf(target.install('test-host', artifact('1.0.0'), probe))).failure.kind).toBe('diskFull');
    expect(provider.ensure).not.toHaveBeenCalled();
  });

  it("reads a launcher an older Desktop wrote with the machine's Node.js, and its daemon's version", async () => {
    mkdirSync(join(hostDirectory(), 'bin'), { recursive: true });
    mkdirSync(join(hostDirectory(), 'versions', '1.0.0'), { recursive: true });
    const systemNode = join(root, 'system-node');
    writeExecutable(systemNode, `#!/bin/sh\nexec '${process.execPath}' "$@"\n`);
    writeExecutable(
      launcher(),
      `#!/bin/sh\nnode='${systemNode}'\nif [ ! -x "$node" ]; then exit ${HOST_EXIT_CODES.nodeMissing}; fi\necho 1.0.0\n`
    );
    writeFileSync(
      join(hostDirectory(), 'host.lock'),
      JSON.stringify({ pid: process.pid, version: '1.0.0', startedAt: 0 })
    );

    const probe = await installer().probe('test-host');

    expect(probe.launcherNode).toEqual({ kind: 'system' });
    expect(probe.launcher).toEqual({ state: 'works', version: '1.0.0' });
    expect(probe.daemon).toEqual({ state: 'running', version: '1.0.0' });
    expect(probe.runtimes).toEqual([]);
  });

  it('reports a daemon as unknown when no node is there to read its lock with', async () => {
    mkdirSync(hostDirectory(), { recursive: true });
    writeFileSync(
      join(hostDirectory(), 'host.lock'),
      JSON.stringify({ pid: process.pid, version: '1.0.0', startedAt: 0 })
    );
    expect((await installer().probe('test-host')).daemon).toEqual({ state: 'unknown' });
  });

  it('reports unreadable output as probeFailed with the stderr tail', async () => {
    const spec = scriptSpec({ command: '/bin/sh', args: ['-c', 'cat >/dev/null; echo "Welcome!"; echo oops >&2'] });
    const error = await failureOf(installer(spec).probe('test-host'));
    expect(error.failure.kind).toBe('probeFailed');
    expect(error.failure.stderrTail).toContain('oops');
  });

  it('reports a probe cut short as probeFailed', async () => {
    const spec = scriptSpec({ command: '/bin/sh', args: ['-c', 'head -c 120 | /bin/sh -s'] });
    expect((await failureOf(installer(spec).probe('test-host'))).failure.kind).toBe('probeFailed');
  });

  it("reports ssh's own exit as sshFailed", async () => {
    const spec = scriptSpec({
      command: '/bin/sh',
      args: ['-c', 'cat >/dev/null; echo "Could not resolve hostname" >&2; exit 255'],
    });
    const error = await failureOf(installer(spec).probe('test-host'));
    expect(error.failure).toMatchObject({ kind: 'sshFailed', detail: 'Could not resolve hostname' });
  });

  it('reports a spawn failure as sshFailed', async () => {
    const spec = scriptSpec({ command: join(root, 'no-such-ssh') });
    expect((await failureOf(installer(spec).probe('test-host'))).failure.kind).toBe('sshFailed');
  });
});

describe('HostInstaller.install, the Node runtime', () => {
  it('downloads it, copies it and installs on it on a machine with no Node.js', async () => {
    const progress: InstallStepProgress[] = [];
    await installFresh(installer(), artifact('1.0.0'), step => progress.push(step));

    expect(provider.ensure).toHaveBeenCalledTimes(1);
    expect(runtimeEntries()).toEqual([PINNED]);
    expect(runLauncher('version').stdout.trim()).toBe('1.0.0');
    const phases = [...new Set(progress.map(step => step.phase))];
    expect(phases).toEqual(['downloadingRuntime', 'uploadingRuntime', 'verifying', 'uploading', 'activating']);
    const copied = progress.filter(step => step.phase === 'uploadingRuntime').at(-1);
    expect(copied).toEqual({
      phase: 'uploadingRuntime',
      sentBytes: runtimeArchive.bytes,
      totalBytes: runtimeArchive.bytes,
    });

    const probe = await installer().probe('test-host');
    expect(probe.runtimes).toEqual([PINNED]);
    expect(probe.launcherNode).toEqual({ kind: 'pinned', nodeVersion: PINNED });
  });

  // dash reads stdin ahead of the line it runs, so archive bytes in the pipe while it parses the
  // script would be lost to the script's cat; the archive must wait for the script to ask for it.
  it.each(['/bin/dash', '/bin/bash'].filter(shell => existsSync(shell)))(
    "copies the runtime whole when the machine's sh is %s",
    async shell => {
      await installFresh(installer(scriptSpec({ command: shell })), artifact('1.0.0'), () => undefined);

      expect(runtimeEntries()).toEqual([PINNED]);
      expect(runLauncher('version').stdout.trim()).toBe('1.0.0');
    }
  );

  it('sends no runtime to a machine that has it', async () => {
    await installFresh(installer(), artifact('1.0.0'));
    const progress: InstallStepProgress[] = [];
    await installFresh(installer(), artifact('2.0.0'), step => progress.push(step));
    expect(provider.ensure).toHaveBeenCalledTimes(1);
    expect(progress.map(step => step.phase)).not.toContain('uploadingRuntime');
    expect(runLauncher('version').stdout.trim()).toBe('2.0.0');
  });

  it.each(AVAILABLE_SHA_TOOLS)('checks the copy with %s alone', async tool => {
    linkTools([tool]);
    await installFresh(installer(), artifact('1.0.0'));
    expect(runtimeEntries()).toEqual([PINNED]);
  });

  it('refuses a copy that does not match the pin and leaves nothing behind', async () => {
    provider.ensure = providing(runtimeArchive, '0'.repeat(64));
    const error = await failureOf(installFresh(installer(), artifact('1.0.0')));
    expect(error.failure.kind).toBe('hashMismatch');
    expect(error.failure.stderrTail).toContain('arrived damaged');
    expect(runtimeEntries()).toEqual([]);
    expect(existsSync(launcher())).toBe(false);
  });

  it('activates no half runtime when the copy is cut short, and the next attempt succeeds', async () => {
    runtimeArchive = standInRuntime({ padding: 256 * 1024 });
    provider.ensure = providing(runtimeArchive);
    // dd passes each byte on as it comes: head's buffered output would hold the script back.
    const truncating = installer(
      scriptSpec({ command: '/bin/sh', args: ['-c', '/bin/dd bs=1 count=64000 2>/dev/null | /bin/sh -s'] })
    );
    const error = await failureOf(installFresh(truncating, artifact('1.0.0')));
    expect(error.failure.kind).toBe('hashMismatch');
    expect(runtimeEntries()).toEqual([]);
    expect(existsSync(launcher())).toBe(false);

    await installFresh(installer(), artifact('1.0.0'));
    expect(runtimeEntries()).toEqual([PINNED]);
    expect(runLauncher('version').stdout.trim()).toBe('1.0.0');
  });

  it('says the runtime does not run when its node cannot be executed, as on a noexec home', async () => {
    provider.ensure = providing(standInRuntime({ executable: false }));
    const error = await failureOf(installFresh(installer(), artifact('1.0.0')));
    expect(error.failure.kind).toBe('runtimeMissing');
    expect(error.failure.stderrTail).toContain('noexec');
    expect(runtimeEntries()).toEqual([]);
  });

  it('refuses a runtime whose node reports another version', async () => {
    provider.ensure = providing(standInRuntime({ reports: '20.0.0' }));
    const error = await failureOf(installFresh(installer(), artifact('1.0.0')));
    expect(error.failure.kind).toBe('runtimeMissing');
    expect(error.failure.stderrTail).toContain("it reported 'v20.0.0'");
  });

  it('reports a disk that fills while receiving as diskFull', async () => {
    rmSync(join(tools, 'cat'));
    writeExecutable(join(tools, 'cat'), "#!/bin/sh\necho 'cat: write error: No space left on device' >&2\nexit 1\n");
    const error = await failureOf(installFresh(installer(), artifact('1.0.0')));
    expect(error.failure.kind).toBe('diskFull');
    expect(runtimeEntries()).toEqual([]);
  });

  it('replaces an installed runtime that no longer runs', async () => {
    mkdirSync(join(runtimeDirectory(), PINNED, 'bin'), { recursive: true });
    writeExecutable(join(runtimeDirectory(), PINNED, 'bin', 'node'), '#!/bin/sh\nexit 1\n');
    const target = installer();
    expect((await target.probe('test-host')).runtimes).toEqual([]);
    await installFresh(target, artifact('1.0.0'));
    expect(runtimeEntries()).toEqual([PINNED]);
    expect(runLauncher('version').stdout.trim()).toBe('1.0.0');
  });

  it("clears other runs' leftovers once a day old, and keeps a fresh one's", async () => {
    mkdirSync(runtimeDirectory(), { recursive: true });
    const now = Math.floor(Date.now() / 1000);
    const old = now - RUNTIME_LEFTOVER_SECONDS - 60;
    writeFileSync(join(runtimeDirectory(), `${PINNED}.${'ab'.repeat(8)}-${old}.upload`), 'partial');
    mkdirSync(join(runtimeDirectory(), `${PINNED}.${'ab'.repeat(8)}-${old}.tmp`));
    writeFileSync(join(runtimeDirectory(), `${PINNED}.${'cd'.repeat(8)}-${now}.upload`), 'in progress');

    await installFresh(installer(), artifact('1.0.0'));

    expect(runtimeEntries()).toEqual([PINNED, `${PINNED}.${'cd'.repeat(8)}-${now}.upload`].sort());
  });

  it('lets two installs to one machine put the runtime there at once', async () => {
    const first = installer();
    const second = installer();
    const [probeA, probeB] = await Promise.all([first.probe('test-host'), second.probe('test-host')]);
    await Promise.all([
      first.install('test-host', artifact('1.0.0'), probeA),
      second.install('test-host', artifact('2.0.0'), probeB),
    ]);
    expect(runtimeEntries()).toEqual([PINNED]);
    expect(readdirSync(join(runtimeDirectory(), PINNED)).sort()).toEqual(['bin']);
    expect(['1.0.0', '2.0.0']).toContain(runLauncher('version').stdout.trim());
  });

  it('turns a download failure into what the user can act on, and touches nothing on the machine', async () => {
    provider.ensure = vi.fn<RemoteRuntimeProvider['ensure']>(async () => ({
      kind: 'offline',
      message: 'getaddrinfo ENOTFOUND nodejs.org',
    }));
    const error = await failureOf(installFresh(installer(), artifact('1.0.0')));
    expect(error.failure).toMatchObject({ kind: 'runtimeDownloadFailed', reason: 'offline' });
    expect(existsSync(hostDirectory())).toBe(false);
  });

  it('stops a copy that stalls', async () => {
    const silent = installer(scriptSpec({ command: '/bin/sh', args: ['-c', 'sleep 30'] }), undefined, {
      runtimeStallMs: 300,
    });
    const error = await failureOf(silent.install('test-host', artifact('1.0.0'), await installer().probe('test-host')));
    expect(error.failure).toMatchObject({ kind: 'installFailed', detail: expect.stringContaining('stalled') });
  });
});

describe('HostInstaller.install', () => {
  it('installs a launcher that runs the build with no node on PATH', async () => {
    const progress: InstallStepProgress[] = [];
    await installFresh(installer(), artifact('1.0.0'), step => progress.push(step));

    expect(installedVersions()).toEqual(['1.0.0']);
    const run = runLauncher('version');
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe('1.0.0');
    expect(statSync(hostDirectory()).mode & 0o777).toBe(0o700);
    expect(lockHeld()).toBe(false);

    const phases = progress.map(step => step.phase).filter(phase => !phase.endsWith('Runtime'));
    expect(phases).toContain('uploading');
    expect(phases.slice(-2)).toEqual(['verifying', 'activating']);
    const last = progress.filter(step => step.phase === 'uploading').at(-1);
    expect(last).toMatchObject({ phase: 'uploading' });
    if (last?.phase === 'uploading') expect(last.sentBytes).toBe(last.totalBytes);

    const probe = await installer().probe('test-host');
    expect(probe.launcher).toEqual({ state: 'works', version: '1.0.0' });
    expect(probe.installedVersions).toEqual(['1.0.0']);
  });

  it('stages a version beside the active one and switches to it on activate', async () => {
    const target = installer();
    await installFresh(target, artifact('1.0.0'));
    const progress: InstallStepProgress[] = [];
    const probe = await target.probe('test-host');
    await target.install('test-host', artifact('2.0.0'), probe, step => progress.push(step), { activate: false });

    expect(installedVersions()).toEqual(['1.0.0', '2.0.0']);
    expect(runLauncher('version').stdout.trim()).toBe('1.0.0');
    expect(progress.map(step => step.phase)).not.toContain('activating');

    const activated: InstallStepProgress[] = [];
    await target.activate('test-host', '2.0.0', probe, step => activated.push(step));
    expect(runLauncher('version').stdout.trim()).toBe('2.0.0');
    expect(installedVersions()).toEqual(['2.0.0']);
    expect(activated.map(step => step.phase)).toEqual(['activating']);
    expect(lockHeld()).toBe(false);
  });

  it('refuses to activate a version that is not installed', async () => {
    const target = installer();
    await installFresh(target, artifact('1.0.0'));
    const probe = await target.probe('test-host');
    expect((await failureOf(target.activate('test-host', '3.0.0', probe))).failure.kind).toBe('installFailed');
    expect(runLauncher('version').stdout.trim()).toBe('1.0.0');
  });

  it('is idempotent and clears what an earlier interrupted install left', async () => {
    const build = artifact('1.0.0');
    await installFresh(installer(), build);
    mkdirSync(join(hostDirectory(), 'versions', '2.0.0.tmp'));
    writeFileSync(join(hostDirectory(), 'versions', '2.0.0.tmp.tar'), 'partial');
    writeFileSync(join(hostDirectory(), 'bin', 'b4m-host.0123456789abcdef.tmp'), 'partial');

    await installFresh(installer(), build);

    expect(installedVersions()).toEqual(['1.0.0']);
    expect(readdirSync(join(hostDirectory(), 'bin'))).toEqual(['b4m-host']);
    expect(runLauncher('version').stdout.trim()).toBe('1.0.0');
  });

  it('leaves no half install and keeps the active version when the upload is cut short', async () => {
    await installFresh(installer(), artifact('1.0.0'));
    const next = artifact('2.0.0', { padding: 64 * 1024 });
    const truncating = installer(scriptSpec({ command: '/bin/sh', args: ['-c', 'head -c 20000 | /bin/sh -s'] }));

    const error = await failureOf(truncating.install('test-host', next, await truncating.probe('test-host')));

    expect(error.failure.kind).toBe('installFailed');
    expect(installedVersions()).toEqual(['1.0.0']);
    expect(lockHeld()).toBe(false);
    expect(runLauncher('version').stdout.trim()).toBe('1.0.0');

    await installFresh(installer(), next);
    expect(installedVersions()).toEqual(['2.0.0']);
  });

  it('refuses an upload that does not match its sha256', async () => {
    const build = { ...artifact('1.0.0'), sha256: '0'.repeat(64) };
    const error = await failureOf(installFresh(installer(), build));
    expect(error.failure.kind).toBe('installFailed');
    expect(error.failure.stderrTail).toContain('damaged');
    expect(installedVersions()).toEqual([]);
    expect(existsSync(launcher())).toBe(false);
  });

  it('refuses a build that reports another version', async () => {
    const error = await failureOf(installFresh(installer(), artifact('1.0.0', { reports: '0.9.0' })));
    expect(error.failure.kind).toBe('installFailed');
    expect(error.failure.stderrTail).toContain("reports version '0.9.0'");
    expect(installedVersions()).toEqual([]);
    expect(existsSync(launcher())).toBe(false);
  });

  it("prunes old versions but keeps the running daemon's", async () => {
    await installFresh(installer(), artifact('1.0.0'));
    writeFileSync(
      join(hostDirectory(), 'host.lock'),
      JSON.stringify({ pid: process.pid, version: '1.0.0', startedAt: 0 })
    );

    await installFresh(installer(), artifact('2.0.0'));
    expect(installedVersions()).toEqual(['1.0.0', '2.0.0']);
    expect((await installer().probe('test-host')).daemon).toEqual({ state: 'running', version: '1.0.0' });

    await installFresh(installer(), artifact('3.0.0'));
    expect(installedVersions()).toEqual(['1.0.0', '3.0.0']);
    expect(runLauncher('version').stdout.trim()).toBe('3.0.0');
  });

  it('prunes a version whose daemon has exited', async () => {
    await installFresh(installer(), artifact('1.0.0'));
    const exited = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
    const pid = Number(exited.stdout.trim());
    writeFileSync(join(hostDirectory(), 'host.lock'), JSON.stringify({ pid, version: '1.0.0', startedAt: 0 }));

    await installFresh(installer(), artifact('2.0.0'));
    expect(installedVersions()).toEqual(['2.0.0']);
  });

  it('leaves only the new version once an update has restarted the daemon and pruned', async () => {
    const target = installer();
    await installFresh(target, artifact('1.0.0'));
    const hostLock = join(hostDirectory(), 'host.lock');
    writeFileSync(hostLock, JSON.stringify({ pid: process.pid, version: '1.0.0', startedAt: 0 }));

    let previous = '1.0.0';
    for (const version of ['2.0.0', '3.0.0']) {
      const probe = await target.probe('test-host');
      await target.install('test-host', artifact(version), probe, undefined, { activate: false });
      await target.activate('test-host', version, probe);
      expect(installedVersions()).toEqual([previous, version]);
      // What stopDaemon leaves behind: the daemon gone, its lock with it.
      rmSync(hostLock, { force: true });
      await target.pruneVersions('test-host', version, probe);
      expect(installedVersions()).toEqual([version]);
      writeFileSync(hostLock, JSON.stringify({ pid: process.pid, version, startedAt: 0 }));
      previous = version;
    }
    expect(runLauncher('version').stdout.trim()).toBe('3.0.0');
    expect(lockHeld()).toBe(false);
  });

  it('pruneVersions keeps a version a live daemon still runs', async () => {
    const target = installer();
    await installFresh(target, artifact('1.0.0'));
    writeFileSync(
      join(hostDirectory(), 'host.lock'),
      JSON.stringify({ pid: process.pid, version: '1.0.0', startedAt: 0 })
    );
    const probe = await target.probe('test-host');
    await target.install('test-host', artifact('2.0.0'), probe);

    await target.pruneVersions('test-host', '2.0.0', probe);

    expect(installedVersions()).toEqual(['1.0.0', '2.0.0']);
  });

  it('keeps a newer active build when an older cleanup resumes after the old daemon stopped', async () => {
    const delayedPruner = installer();
    const newerInstaller = installer();
    await installFresh(delayedPruner, artifact('1.0.0'));
    const hostLock = join(hostDirectory(), 'host.lock');
    writeFileSync(hostLock, JSON.stringify({ pid: process.pid, version: '1.0.0', startedAt: 0 }));
    const olderProbe = await delayedPruner.probe('test-host');

    await newerInstaller.install('test-host', artifact('2.0.0'), olderProbe, undefined, { activate: false });
    await newerInstaller.activate('test-host', '2.0.0', olderProbe);
    expect(installedVersions()).toEqual(['1.0.0', '2.0.0']);
    expect(runLauncher('version')).toMatchObject({ status: 0, stdout: '2.0.0\n' });
    // The daemon stop has completed; the newer reconnect has not started its replacement yet.
    rmSync(hostLock, { force: true });

    await delayedPruner.pruneVersions('test-host', '1.0.0', olderProbe);

    expect(installedVersions()).toEqual(['1.0.0', '2.0.0']);
    expect(runLauncher('version')).toMatchObject({ status: 0, stdout: '2.0.0\n' });
    expect(lockHeld()).toBe(false);
    // The same current-version cleanup still removes the old build once it is safe.
    await newerInstaller.pruneVersions('test-host', '2.0.0', olderProbe);
    expect(installedVersions()).toEqual(['2.0.0']);
    expect(runLauncher('version')).toMatchObject({ status: 0, stdout: '2.0.0\n' });
  });

  it.each(['missing', 'failed-with-matching-output', 'unexpected-version'] as const)(
    'prunes nothing when the current launcher is %s',
    async mode => {
      const target = installer();
      await installFresh(target, artifact('1.0.0'));
      const hostLock = join(hostDirectory(), 'host.lock');
      writeFileSync(hostLock, JSON.stringify({ pid: process.pid, version: '1.0.0', startedAt: 0 }));
      const probe = await target.probe('test-host');
      await target.install('test-host', artifact('2.0.0'), probe);
      rmSync(hostLock, { force: true });
      if (mode === 'missing') rmSync(launcher());
      else
        writeExecutable(
          launcher(),
          mode === 'failed-with-matching-output'
            ? `#!/bin/sh\n${PINNED_NODE_LINE}\nprintf "2.0.0\\n"\nexit 1\n`
            : `#!/bin/sh\n${PINNED_NODE_LINE}\nprintf "unknown\\n"\n`
        );

      await target.pruneVersions('test-host', '2.0.0', probe);

      expect(installedVersions()).toEqual(['1.0.0', '2.0.0']);
      expect(lockHeld()).toBe(false);
    }
  );

  it('pruneVersions removes nothing when the version to keep is not installed', async () => {
    const target = installer();
    await installFresh(target, artifact('1.0.0'));

    await target.pruneVersions('test-host', '2.0.0', await target.probe('test-host'));

    expect(installedVersions()).toEqual(['1.0.0']);
    expect(runLauncher('version').stdout.trim()).toBe('1.0.0');
  });

  it('serializes concurrent installs to one machine through the remote lock', async () => {
    const first = installer();
    const second = installer();
    const [probeA, probeB] = await Promise.all([first.probe('test-host'), second.probe('test-host')]);
    const one = artifact('1.0.0', { padding: 256 * 1024 });
    const two = artifact('2.0.0', { padding: 256 * 1024 });

    await Promise.all([first.install('test-host', one, probeA), second.install('test-host', two, probeB)]);

    const active = runLauncher('version').stdout.trim();
    expect(['1.0.0', '2.0.0']).toContain(active);
    expect(installedVersions()).toEqual([active]);
    expect(readdirSync(join(hostDirectory(), 'bin'))).toEqual(['b4m-host']);
    expect(lockHeld()).toBe(false);
  });

  it('gives up with installBusy while another install holds a fresh lock', async () => {
    mkdirSync(hostDirectory(), { recursive: true });
    const now = Math.floor(Date.now() / 1000);
    symlinkSync(`${'ab'.repeat(16)}-${now}`, join(hostDirectory(), 'install.lock'));

    const error = await failureOf(installFresh(installer(scriptSpec(), 1), artifact('1.0.0')));

    expect(error.failure.kind).toBe('installBusy');
    // The other install's lock is its own to release.
    expect(lockHeld()).toBe(true);
  });

  it('takes over a lock abandoned long ago', async () => {
    mkdirSync(hostDirectory(), { recursive: true });
    symlinkSync(`${'ab'.repeat(16)}-1000`, join(hostDirectory(), 'install.lock'));

    await installFresh(installer(scriptSpec(), 1), artifact('1.0.0'));

    expect(runLauncher('version').stdout.trim()).toBe('1.0.0');
    expect(lockHeld()).toBe(false);
  });

  it('sweeps abandoned locks another install left aside, once they are older than the stale age', async () => {
    mkdirSync(hostDirectory(), { recursive: true });
    const now = Math.floor(Date.now() / 1000);
    const old = join(hostDirectory(), `install.lock.${'cd'.repeat(8)}`);
    const recent = join(hostDirectory(), `install.lock.${'ef'.repeat(8)}`);
    symlinkSync(`${'ab'.repeat(16)}-1000`, old);
    symlinkSync(`${'ab'.repeat(16)}-${now}`, recent);

    await installFresh(installer(), artifact('1.0.0'));

    const names = readdirSync(hostDirectory()).filter(name => name.startsWith('install.lock'));
    expect(names).toEqual([`install.lock.${'ef'.repeat(8)}`]);
  });
});

describe('HostProvisioner over the real scripts, on a different build of this release', () => {
  const SOURCE_RUN = '0.309.0-dev.g1a2b3c4.dirty';
  const CANARY = '0.309.0-canary.20261202093015.1a2b3c4d5e6f';

  /** A source run's host installed and its daemon running (this test process stands in for it). */
  async function sourceRunInstalled(): Promise<void> {
    await installFresh(installer(), artifact(SOURCE_RUN));
    writeFileSync(
      join(hostDirectory(), 'host.lock'),
      JSON.stringify({ pid: process.pid, version: SOURCE_RUN, startedAt: 0 })
    );
  }

  /** A packaged canary Desktop reaching the machine through `sh -s`, with the user's consent to installs. */
  function canaryDesktop(work: HostRunningWork = { kind: 'sessions', sessions: [] }) {
    const build = artifact(CANARY);
    const reconnect = vi.fn();
    const provisioner = new HostProvisioner({
      installer: installer(),
      artifact: async () => build,
      version: CANARY,
      hosts: {
        installTarget: () => ({ alias: 'test-host', installConsent: true }),
        setInstallConsent: async () => undefined,
      },
      reconnect,
      runningWork: async () => work,
      onProgress: () => undefined,
      log: () => undefined,
    });
    return { provisioner, reconnect };
  }

  const active = () => runLauncher('version').stdout.trim();

  it('connects to it as it is and never replaces it on its own', async () => {
    await sourceRunInstalled();
    const { provisioner } = canaryDesktop();
    await provisioner.beforeConnect('h1', 'test-host');
    await expect(provisioner.update('h1', { force: false, startedBy: 'app' })).resolves.toEqual({
      status: 'upToDate',
      version: SOURCE_RUN,
    });
    expect(active()).toBe(SOURCE_RUN);
    expect(installedVersions()).toEqual([SOURCE_RUN]);
  });

  it("waits while a session runs, then installs this Desktop's build when the user asks, ending the same build", async () => {
    await sourceRunInstalled();
    const busy = canaryDesktop({
      kind: 'sessions',
      sessions: [{ sessionId: 's1', status: 'processing', backgroundJobs: 0 }],
    });
    await expect(busy.provisioner.update('h1', { force: false })).resolves.toMatchObject({
      status: 'confirmationRequired',
    });
    expect(active()).toBe(SOURCE_RUN);
    expect(existsSync(join(home, 'stopped'))).toBe(false);

    const { provisioner, reconnect } = canaryDesktop();
    await expect(provisioner.update('h1', { force: false })).resolves.toEqual({
      status: 'installed',
      version: CANARY,
      restarted: true,
    });
    // Both builds sit side by side under their full version strings; the running one is kept.
    expect(installedVersions()).toEqual([CANARY, SOURCE_RUN].sort());
    expect(active()).toBe(CANARY);
    expect(readFileSync(join(home, 'stopped'), 'utf8')).toBe(CANARY);
    expect(reconnect).toHaveBeenCalledWith('h1');
    const probe = await installer().probe('test-host');
    expect(probe.launcher.state === 'works' && relateHostBuild(probe.launcher.version, CANARY)).toEqual({
      kind: 'same',
    });
  });
});

describe('HostProvisioner over the real scripts, on a host an older Desktop installed', () => {
  /** An older Desktop's install: this build, its launcher on the machine's own Node.js, its daemon running. */
  function olderDesktopInstall(version: string): string {
    const build = artifact(version);
    mkdirSync(join(hostDirectory(), 'bin'), { recursive: true });
    mkdirSync(join(hostDirectory(), 'versions', version), { recursive: true });
    execFileSync('tar', ['-xzf', build.tarballPath, '-C', join(hostDirectory(), 'versions', version)]);
    const systemNode = join(root, 'system-node');
    writeExecutable(systemNode, `#!/bin/sh\nexec '${process.execPath}' "$@"\n`);
    writeExecutable(
      launcher(),
      `#!/bin/sh\nnode='${systemNode}'\nexec "$node" "$HOME/.b4m/host/versions/${version}/b4m-host.cjs" "$@"\n`
    );
    return systemNode;
  }

  function desktop(version: string, consent: boolean) {
    const build = artifact(version);
    const reconnect = vi.fn();
    const provisioner = new HostProvisioner({
      installer: installer(),
      artifact: async () => build,
      version,
      hosts: {
        installTarget: () => ({ alias: 'test-host', installConsent: consent }),
        setInstallConsent: async () => undefined,
      },
      reconnect,
      runningWork: async () => ({
        kind: 'sessions',
        sessions: [{ sessionId: 's', status: 'processing', backgroundJobs: 0 }],
      }),
      onProgress: () => undefined,
      log: () => undefined,
    });
    return { provisioner, reconnect };
  }

  it('moves its launcher onto the pinned runtime quietly when no daemon runs', async () => {
    olderDesktopInstall('1.0.0');
    const { provisioner } = desktop('1.0.0', true);
    await provisioner.beforeConnect('h1', 'test-host');
    const probe = await installer().probe('test-host');
    expect(probe.launcherNode).toEqual({ kind: 'pinned', nodeVersion: PINNED });
    expect(probe.runtimes).toEqual([PINNED]);
    expect(runLauncher('version').stdout.trim()).toBe('1.0.0');
  });

  it('interrupts nothing while a daemon with work runs, even when the user asks for the update', async () => {
    olderDesktopInstall('1.0.0');
    writeFileSync(
      join(hostDirectory(), 'host.lock'),
      JSON.stringify({ pid: process.pid, version: '1.0.0', startedAt: 0 })
    );
    const { provisioner } = desktop('1.0.0', true);
    await provisioner.beforeConnect('h1', 'test-host');
    expect((await installer().probe('test-host')).launcherNode).toEqual({ kind: 'system' });

    await expect(provisioner.update('h1', { force: false })).resolves.toEqual({
      status: 'installed',
      version: '1.0.0',
      restarted: false,
    });
    const probe = await installer().probe('test-host');
    expect(probe.launcherNode).toEqual({ kind: 'pinned', nodeVersion: PINNED });
    expect(probe.daemon).toEqual({ state: 'running', version: '1.0.0' });
    expect(existsSync(join(home, 'stopped'))).toBe(false);
  });
});

describe('HostInstaller refuses machines it cannot install on', () => {
  it('names an unsupported system', async () => {
    rmSync(join(tools, 'uname'));
    writeExecutable(join(tools, 'uname'), '#!/bin/sh\nif [ "$1" = -s ]; then echo FreeBSD; else echo x86_64; fi\n');
    const target = installer();
    const probe = await target.probe('test-host');
    const error = await failureOf(target.install('test-host', artifact('1.0.0'), probe));
    expect(error.failure.kind).toBe('unsupportedPlatform');
    expect(existsSync(hostDirectory())).toBe(false);
  });

  it('names musl', async () => {
    rmSync(join(tools, 'uname'));
    writeExecutable(join(tools, 'uname'), '#!/bin/sh\nif [ "$1" = -s ]; then echo Linux; else echo x86_64; fi\n');
    rmSync(join(tools, 'getconf'), { force: true });
    writeExecutable(join(tools, 'getconf'), '#!/bin/sh\nexit 1\n');
    const target = installer();
    const probe = await target.probe('test-host');
    // Only a real musl machine has /lib/ld-musl-*; here the answer is glibc's absence.
    expect(probe.libc).toBe(existsSync('/lib/ld-musl-x86_64.so.1') ? 'musl' : 'unknown');
    expect(target.installBlocker({ ...probe, libc: 'musl' }, 'test-host')?.kind).toBe('unsupportedLibc');
  });
});

describe('lock wait', () => {
  it('starts over when an uninstall removes the host directory while an install waits', async () => {
    const target = installer(scriptSpec(), 20);
    const probe = await target.probe('test-host');
    mkdirSync(hostDirectory(), { recursive: true });
    symlinkSync(`${'ab'.repeat(16)}-${Math.floor(Date.now() / 1000)}`, join(hostDirectory(), 'install.lock'));

    const install = target.install('test-host', artifact('1.0.0'), probe);
    while (!existsSync(join(hostDirectory(), 'versions'))) await new Promise(resolve => setTimeout(resolve, 50));
    rmSync(join(home, '.b4m'), { recursive: true, force: true });
    await install;

    expect(installedVersions()).toEqual(['1.0.0']);
    // The uninstall took the runtime too; the install put it back before going on.
    expect(runtimeEntries()).toEqual([PINNED]);
    expect(provider.ensure).toHaveBeenCalledTimes(2);
    expect(runLauncher('version')).toMatchObject({ status: 0, stdout: '1.0.0\n' });
    expect(lockHeld()).toBe(false);
  });
});

describe('lock wait after a partial uninstall', () => {
  it('recreates versions and bin when the lock is released with them already removed', async () => {
    const target = installer(scriptSpec(), 20);
    const probe = await target.probe('test-host');
    mkdirSync(hostDirectory(), { recursive: true });
    const lock = join(hostDirectory(), 'install.lock');
    symlinkSync(`${'ab'.repeat(16)}-${Math.floor(Date.now() / 1000)}`, lock);

    const install = target.install('test-host', artifact('1.0.0'), probe);
    while (!existsSync(join(hostDirectory(), 'versions'))) await new Promise(resolve => setTimeout(resolve, 50));
    rmSync(join(hostDirectory(), 'versions'), { recursive: true, force: true });
    rmSync(join(hostDirectory(), 'bin'), { recursive: true, force: true });
    rmSync(lock);
    await install;

    expect(installedVersions()).toEqual(['1.0.0']);
    expect(lockHeld()).toBe(false);
  });
});

describe('prune after an uninstall', () => {
  it('is a no-op that does not recreate the host directories', async () => {
    const target = installer();
    await installFresh(target, artifact('1.0.0'));
    const probe = await target.probe('test-host');
    rmSync(hostDirectory(), { recursive: true, force: true });
    mkdirSync(hostDirectory(), { recursive: true });

    await expect(target.pruneVersions('test-host', '1.0.0', probe)).resolves.toBeUndefined();

    expect(existsSync(join(hostDirectory(), 'versions'))).toBe(false);
    expect(existsSync(join(hostDirectory(), 'bin'))).toBe(false);
    expect(lockHeld()).toBe(false);
  });

  it('is a no-op when the host directory itself is gone', async () => {
    const target = installer();
    await installFresh(target, artifact('1.0.0'));
    const probe = await target.probe('test-host');
    rmSync(join(home, '.b4m'), { recursive: true, force: true });

    await expect(target.pruneVersions('test-host', '1.0.0', probe)).resolves.toBeUndefined();

    expect(existsSync(join(home, '.b4m'))).toBe(false);
  });
});

describe('pruning Node runtimes', () => {
  const OLD_RUNTIME = '20.0.0';

  /** Another runtime beside the pinned one, as an earlier Desktop's install left it. */
  function placeOldRuntime(): void {
    const bin = join(runtimeDirectory(), OLD_RUNTIME, 'bin');
    mkdirSync(bin, { recursive: true });
    writeExecutable(
      join(bin, 'node'),
      `#!/bin/sh\nif [ "$1" = --version ]; then echo v${OLD_RUNTIME}; exit 0; fi\nexec '${process.execPath}' "$@"\n`
    );
  }

  it("removes runtimes other than the pinned one, but not another run's copy in progress", async () => {
    const target = installer();
    await installFresh(target, artifact('1.0.0'));
    placeOldRuntime();
    const inProgress = `${PINNED}.${'cd'.repeat(8)}-${Math.floor(Date.now() / 1000)}.tmp`;
    mkdirSync(join(runtimeDirectory(), inProgress));

    await target.pruneVersions('test-host', '1.0.0', await target.probe('test-host'));

    expect(runtimeEntries()).toEqual([PINNED, inProgress].sort());
    expect(runLauncher('version')).toMatchObject({ status: 0, stdout: '1.0.0\n' });
  });

  it('removes them on an install that activates, too', async () => {
    await installFresh(installer(), artifact('1.0.0'));
    placeOldRuntime();

    await installFresh(installer(), artifact('2.0.0'));

    expect(runtimeEntries()).toEqual([PINNED]);
  });

  it('keeps the runtime a live daemon runs on', async () => {
    const target = installer();
    await installFresh(target, artifact('1.0.0'));
    placeOldRuntime();
    const daemon = spawn(process.execPath, [join(hostDirectory(), 'versions', '1.0.0', 'b4m-host.cjs'), 'daemon'], {
      argv0: join(runtimeDirectory(), OLD_RUNTIME, 'bin', 'node'),
      stdio: 'ignore',
    });
    try {
      const pid = daemon.pid ?? 0;
      writeFileSync(join(hostDirectory(), 'host.lock'), JSON.stringify({ pid, version: '1.0.0', startedAt: 0 }));

      await target.pruneVersions('test-host', '1.0.0', await target.probe('test-host'));

      expect(runtimeEntries()).toEqual([OLD_RUNTIME, PINNED].sort());
    } finally {
      daemon.kill();
    }
  });

  it('keeps the runtime a live daemon runs on through a symlinked home', async () => {
    const realHome = join(root, 'real-home');
    mkdirSync(realHome);
    const linkedHome = join(root, 'linked-home');
    symlinkSync(realHome, linkedHome);
    home = linkedHome;
    const target = installer();
    await installFresh(target, artifact('1.0.0'));
    placeOldRuntime();
    const daemon = spawn(process.execPath, [join(hostDirectory(), 'versions', '1.0.0', 'b4m-host.cjs'), 'daemon'], {
      argv0: join(realpathSync(realHome), '.b4m', 'host', 'runtime', OLD_RUNTIME, 'bin', 'node'),
      stdio: 'ignore',
    });
    try {
      const pid = daemon.pid ?? 0;
      writeFileSync(join(hostDirectory(), 'host.lock'), JSON.stringify({ pid, version: '1.0.0', startedAt: 0 }));

      await target.pruneVersions('test-host', '1.0.0', await target.probe('test-host'));

      expect(runtimeEntries()).toEqual([OLD_RUNTIME, PINNED].sort());
    } finally {
      daemon.kill();
    }
  });

  it('prunes nothing while the launcher runs on another runtime', async () => {
    const target = installer();
    await installFresh(target, artifact('1.0.0'));
    const probe = await target.probe('test-host');
    await target.install('test-host', artifact('2.0.0'), probe, undefined, { activate: false });
    placeOldRuntime();
    // Another Desktop, pinned to another runtime, activated the same version since.
    writeExecutable(launcher(), launcherScript('2.0.0', OLD_RUNTIME));
    expect(runLauncher('version')).toMatchObject({ status: 0, stdout: '2.0.0\n' });

    await target.pruneVersions('test-host', '2.0.0', probe);

    expect(runtimeEntries()).toEqual([OLD_RUNTIME, PINNED].sort());
    expect(installedVersions()).toEqual(['1.0.0', '2.0.0']);
    expect(lockHeld()).toBe(false);
  });

  it('is a no-op when the pinned runtime is gone', async () => {
    const target = installer();
    await installFresh(target, artifact('1.0.0'));
    const probe = await target.probe('test-host');
    await target.install('test-host', artifact('2.0.0'), probe, undefined, { activate: false });
    rmSync(join(runtimeDirectory(), PINNED), { recursive: true, force: true });

    await expect(target.pruneVersions('test-host', '2.0.0', probe)).resolves.toBeUndefined();

    expect(installedVersions()).toEqual(['1.0.0', '2.0.0']);
    expect(lockHeld()).toBe(false);
  });
});

describe('HostInstaller.stopDaemon', () => {
  it('stops through the active launcher', async () => {
    await installFresh(installer(), artifact('1.0.0'));
    await installer().stopDaemon('test-host');
    expect(readFileSync(join(home, 'stopped'), 'utf8')).toBe('1.0.0');
  });

  it('does nothing where nothing is installed', async () => {
    await expect(installer().stopDaemon('test-host')).resolves.toBeUndefined();
  });
});

describe('HostInstaller.uninstall', () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('stops the daemon through the launcher and removes the host directory', async () => {
    await installFresh(installer(), artifact('1.0.0'));
    writeFileSync(join(hostDirectory(), 'host.log'), 'log');
    expect(runtimeEntries()).toEqual([PINNED]);

    await installer().uninstall('test-host');

    expect(readFileSync(join(home, 'stopped'), 'utf8')).toBe('1.0.0');
    expect(existsSync(hostDirectory())).toBe(false);
    expect(existsSync(join(home, '.b4m'))).toBe(false);
  });

  it('signals a daemon the launcher did not stop, then removes everything', async () => {
    await installFresh(installer(), artifact('1.0.0'));
    const daemon = spawn(process.execPath, [join(hostDirectory(), 'versions', '1.0.0', 'b4m-host.cjs'), 'daemon'], {
      stdio: 'ignore',
    });
    const exited = new Promise(resolve => daemon.once('exit', resolve));
    const pid = daemon.pid ?? 0;
    writeFileSync(join(hostDirectory(), 'host.lock'), JSON.stringify({ pid, version: '1.0.0', startedAt: 0 }));

    await installer().uninstall('test-host');
    await exited;

    expect(alive(pid)).toBe(false);
    expect(existsSync(hostDirectory())).toBe(false);
  });

  it('signals a daemon run by a versioned node binary', async () => {
    await installFresh(installer(), artifact('1.0.0'));
    const versionedNode = join(home, 'bin', 'node-22');
    mkdirSync(dirname(versionedNode), { recursive: true });
    symlinkSync(process.execPath, versionedNode);
    const daemon = spawn(versionedNode, [join(hostDirectory(), 'versions', '1.0.0', 'b4m-host.cjs'), 'daemon'], {
      stdio: 'ignore',
    });
    const exited = new Promise(resolve => daemon.once('exit', resolve));
    const pid = daemon.pid ?? 0;
    writeFileSync(join(hostDirectory(), 'host.lock'), JSON.stringify({ pid, version: '1.0.0', startedAt: 0 }));

    await installer().uninstall('test-host');
    await exited;

    expect(alive(pid)).toBe(false);
    expect(existsSync(hostDirectory())).toBe(false);
  });

  it('leaves an unrelated process with host-like arguments alive', async () => {
    await installFresh(installer(), artifact('1.0.0'));
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'b4m-host-log-reader'], {
      stdio: 'ignore',
    });
    const exited = new Promise(resolve => unrelated.once('exit', resolve));
    const pid = unrelated.pid ?? 0;
    expect(pid).toBeGreaterThan(0);
    try {
      writeFileSync(join(hostDirectory(), 'host.lock'), JSON.stringify({ pid, version: '1.0.0', startedAt: 0 }));
      await installer().uninstall('test-host');
      expect(alive(pid)).toBe(true);
    } finally {
      unrelated.kill();
      await exited;
    }
  });

  it('leaves a live process that is not the host daemon alone', async () => {
    await installFresh(installer(), artifact('1.0.0'));
    writeFileSync(
      join(hostDirectory(), 'host.lock'),
      JSON.stringify({ pid: process.pid, version: '1.0.0', startedAt: 0 })
    );

    await installer().uninstall('test-host');

    expect(alive(process.pid)).toBe(true);
    expect(existsSync(hostDirectory())).toBe(false);
  });

  it('succeeds where nothing is installed', async () => {
    await expect(installer().uninstall('test-host')).resolves.toBeUndefined();
    expect(existsSync(hostDirectory())).toBe(false);
  });

  it("refuses a directory holding this machine's local Desktop layout", async () => {
    mkdirSync(hostDirectory(), { recursive: true });
    writeFileSync(join(hostDirectory(), 'current.json'), '{}');

    const error = await failureOf(installer().uninstall('test-host'));

    expect(error.failure.kind).toBe('installFailed');
    expect(error.failure.detail).toContain('uninstall it there');
    expect(error.machineUntouched).toBe(true);
    expect(existsSync(join(hostDirectory(), 'current.json'))).toBe(true);
  });

  it("waits on Desktop's own lock file instead of clearing it, removing nothing", async () => {
    await installFresh(installer(), artifact('1.0.0'));
    const lock = join(hostDirectory(), 'install.lock');
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'local', startedAt: Date.now() }));

    const error = await failureOf(installer(scriptSpec(), 1).uninstall('test-host'));

    expect(error.failure.kind).toBe('installBusy');
    expect(error.machineUntouched).toBe(true);
    expect(readFileSync(lock, 'utf8')).toContain('"local"');
    expect(installedVersions()).toEqual(['1.0.0']);
  });

  it("refuses once Desktop's first install, which held the lock, has written its pointer", async () => {
    mkdirSync(hostDirectory(), { recursive: true });
    const lock = join(hostDirectory(), 'install.lock');
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'local', startedAt: Date.now() }));
    const finishLocalInstall = setTimeout(() => {
      writeFileSync(join(hostDirectory(), 'current.json'), '{}');
      rmSync(lock);
    }, 1500);

    const error = await failureOf(installer(scriptSpec(), 20).uninstall('test-host'));
    clearTimeout(finishLocalInstall);

    expect(error.failure.detail).toContain('uninstall it there');
    expect(existsSync(join(hostDirectory(), 'current.json'))).toBe(true);
  });

  it('kills the daemon by /proc where ps has no -p, and refuses when it cannot tell', async () => {
    await installFresh(installer(), artifact('1.0.0'));
    const noPs = join(root, 'no-ps');
    mkdirSync(noPs);
    writeExecutable(join(noPs, 'ps'), '#!/bin/sh\nexit 1\n');
    const daemon = spawn(process.execPath, [join(hostDirectory(), 'versions', '1.0.0', 'b4m-host.cjs'), 'daemon'], {
      stdio: 'ignore',
    });
    const pid = daemon.pid ?? 0;
    writeFileSync(join(hostDirectory(), 'host.lock'), JSON.stringify({ pid, version: '1.0.0', startedAt: 0 }));

    const run = installer(scriptSpec({ env: { HOME: home, PATH: `${noPs}:${tools}` } })).uninstall('test-host');

    if (existsSync('/proc/self/cmdline')) {
      await run;
      expect(existsSync(hostDirectory())).toBe(false);
    } else {
      const error = await failureOf(run);
      daemon.kill();
      expect(error.failure.detail).toContain('files were left in place');
      expect(error.failure.detail).toContain('rm -rf ~/.b4m/host');
      expect(error.failure.stderrTail).toBe('');
      expect(installedVersions()).toEqual(['1.0.0']);
    }
  });

  it('gives up with installBusy while an install holds a fresh lock, removing nothing', async () => {
    await installFresh(installer(), artifact('1.0.0'));
    const now = Math.floor(Date.now() / 1000);
    symlinkSync(`${'ab'.repeat(16)}-${now}`, join(hostDirectory(), 'install.lock'));

    const error = await failureOf(installer(scriptSpec(), 1).uninstall('test-host'));

    expect(error.failure.kind).toBe('installBusy');
    expect(installedVersions()).toEqual(['1.0.0']);
    expect(lockHeld()).toBe(true);
  });
});

describe('launcherScript', () => {
  it('exits with nodeMissing once the pinned runtime is gone', () => {
    const path = join(root, 'launcher');
    writeExecutable(path, launcherScript('1.0.0', PINNED));
    const run = spawnSync(path, ['version'], { env: { HOME: home, PATH: '/nonexistent' }, encoding: 'utf8' });
    expect(run.status).toBe(HOST_EXIT_CODES.nodeMissing);
    expect(run.stderr).toContain('the Node runtime is missing');
  });
});
