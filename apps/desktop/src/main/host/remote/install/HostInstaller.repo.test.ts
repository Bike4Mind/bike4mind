import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_EXIT_CODES } from '../../../../host/headless/exitCodes';
import type { ProcessSpec } from '../processTransport';
import { relateHostBuild } from '@shared/hostBuild';
import type { HostRunningWork } from '@shared/hostConnection';
import type { HostArtifact } from './hostArtifact';
import { HostInstallError, HostInstaller, type InstallStepProgress } from './HostInstaller';
import { HostProvisioner } from './HostProvisioner';
import { launcherScript } from './remoteScripts';

/*
 * Runs the real remote scripts with `sh -s` on this machine, standing in for `ssh <alias> -- sh -s`,
 * against a temporary HOME. PATH holds only the tools a remote machine is expected to have; Node.js
 * is found only through the login shell, the way a non-interactive ssh session often finds it.
 * A repo-lane test: it starts a few hundred processes and takes tens of seconds.
 */

const TOOLS = [
  'sh',
  'uname',
  'tar',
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
];
const NODE_DIRECTORY = dirname(process.execPath);

let root: string;
let home: string;
let tools: string;
let loginShell: string;

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

/** A login shell that adds `pathDirectory` to PATH and runs `-lc <command>`. */
function writeLoginShell(path: string, pathDirectory: string): void {
  writeExecutable(path, `#!/bin/sh\nPATH='${pathDirectory}':"$PATH"\nexport PATH\nexec /bin/sh -c "$2"\n`);
}

function scriptSpec(overrides: Partial<ProcessSpec> = {}): ProcessSpec {
  return {
    command: '/bin/sh',
    args: ['-s'],
    env: { HOME: home, PATH: tools, SHELL: loginShell },
    label: 'test-host',
    ...overrides,
  };
}

function installer(spec: ProcessSpec = scriptSpec(), lockWaitSeconds?: number): HostInstaller {
  return new HostInstaller({ scriptSpec: async () => spec, lockWaitSeconds, timeouts: { installMs: 60_000 } });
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
const installedVersions = () => readdirSync(join(hostDirectory(), 'versions')).sort();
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
  mkdirSync(tools);
  for (const tool of TOOLS) {
    const found = execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
    symlinkSync(found, join(tools, tool));
  }
  loginShell = join(root, 'login-shell');
  writeLoginShell(loginShell, NODE_DIRECTORY);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('HostInstaller.probe', () => {
  it('finds Node.js through the login shell on a machine with nothing installed', async () => {
    const probe = await installer().probe('test-host');
    expect(['Darwin', 'Linux']).toContain(probe.os);
    expect(probe.hasTar).toBe(true);
    expect(probe.node?.path).toBe(process.execPath);
    expect(probe.node?.major).toBeGreaterThanOrEqual(24);
    expect(probe.installedVersions).toEqual([]);
    expect(probe.launcher).toEqual({ state: 'absent' });
    expect(probe.daemon).toEqual({ state: 'none' });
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

    const phases = progress.map(step => step.phase);
    expect(phases[0]).toBe('uploading');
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
            ? '#!/bin/sh\nprintf "2.0.0\\n"\nexit 1\n'
            : '#!/bin/sh\nprintf "unknown\\n"\n'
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

  it('names a missing Node.js', async () => {
    writeLoginShell(loginShell, join(root, 'empty'));
    const target = installer();
    const probe = await target.probe('test-host');
    expect(probe.node).toBeNull();
    expect((await failureOf(target.install('test-host', artifact('1.0.0'), probe))).failure.kind).toBe('nodeMissing');
  });

  it('names a Node.js older than the host program needs', async () => {
    const oldNode = join(root, 'old-node');
    mkdirSync(oldNode);
    writeExecutable(join(oldNode, 'node'), '#!/bin/sh\nif [ "$1" = -p ]; then echo "$0"; else echo v20.11.1; fi\n');
    writeLoginShell(loginShell, oldNode);
    const target = installer();
    const probe = await target.probe('test-host');
    expect(probe.node).toMatchObject({ version: 'v20.11.1', major: 20 });
    expect((await failureOf(target.install('test-host', artifact('1.0.0'), probe))).failure.kind).toBe('nodeTooOld');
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

    const run = installer(scriptSpec({ env: { HOME: home, PATH: `${noPs}:${tools}`, SHELL: loginShell } })).uninstall(
      'test-host'
    );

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
  it('exits with nodeMissing once Node.js is gone from the path it was written with', () => {
    const path = join(root, 'launcher');
    writeExecutable(path, launcherScript('1.0.0', join(root, 'gone', 'node')));
    const run = spawnSync(path, ['version'], { env: { HOME: home, PATH: '/nonexistent' }, encoding: 'utf8' });
    expect(run.status).toBe(HOST_EXIT_CODES.nodeMissing);
    expect(run.stderr).toContain('no longer at');
  });
});
