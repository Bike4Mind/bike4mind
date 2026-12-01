import { spawnSync } from 'node:child_process';
import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostInstallFailure } from '@shared/hostConnection';
import { HostInstallError } from '../remote/install/HostInstaller';
import type { InstallStepProgress } from '../remote/install/hostInstallDriver';
import { fakeDaemon, fakeRuntimeSpawn, localHostFixture, type LocalHostFixture } from './__fixtures__/localHost';
import { readCurrentPointer } from './currentPointer';
import { LocalInstaller, type LocalInstallerOptions, type LocalInstallStep } from './LocalInstaller';

const describePosix = process.platform === 'win32' ? describe.skip : describe;
const TARGET = 'This computer';

let fixture: LocalHostFixture;

const installer = (options: Partial<LocalInstallerOptions> = {}) =>
  new LocalInstaller({
    root: fixture.root,
    runtimeDirectory: fixture.runtimeDirectory,
    spawnProcess: fakeRuntimeSpawn(),
    ...options,
  });

async function install(target: LocalInstaller, version: string, onProgress?: (p: InstallStepProgress) => void) {
  const artifact = await fixture.artifact(version);
  await target.install(TARGET, artifact, await target.probe(TARGET), onProgress);
}

async function failureOf(promise: Promise<unknown>): Promise<HostInstallFailure> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  );
  if (!(error instanceof HostInstallError)) throw new Error(`Expected a HostInstallError, got ${String(error)}`);
  return error.failure;
}

const versions = () => readdir(join(fixture.root, 'versions')).then(names => names.sort());
const rootEntries = () => readdir(fixture.root).then(names => names.sort());
async function current(): Promise<{ version: string; previous: string | null } | null> {
  const read = await readCurrentPointer(join(fixture.root, 'current.json'));
  return read.state === 'present' ? { version: read.pointer.version, previous: read.pointer.previous } : null;
}

beforeEach(async () => {
  fixture = await localHostFixture();
});

afterEach(async () => {
  await fixture.dispose();
});

describePosix('LocalInstaller', () => {
  it('installs offline from the shipped resources and activates through current.json', async () => {
    const target = installer();
    const probe = await target.probe(TARGET);
    expect(probe).toMatchObject({ launcher: { state: 'absent' }, daemon: { state: 'none' }, installedVersions: [] });
    expect(probe.node?.path).toBe(fixture.runtime);
    expect(target.installBlocker(probe, TARGET)).toBeNull();

    const phases: string[] = [];
    await target.install(TARGET, await fixture.artifact('1.0.0'), probe, progress => phases.push(progress.phase));

    expect(phases).toEqual(['verifying', 'activating']);
    expect(await current()).toEqual({ version: '1.0.0', previous: null });
    const directory = join(fixture.root, 'versions', '1.0.0');
    expect((await readdir(directory)).sort()).toEqual(['b4m-host.cjs', 'lib', 'runtime']);
    expect((await readdir(join(directory, 'runtime'))).sort()).toEqual(['LICENSE', 'node']);
    expect((await stat(join(directory, 'runtime', 'node'))).mode & 0o777).toBe(0o755);
    expect((await stat(fixture.root)).mode & 0o777).toBe(0o700);
    expect(await rootEntries()).toEqual(['current.json', 'versions']);

    expect(await target.probe(TARGET)).toMatchObject({
      launcher: { state: 'works', version: '1.0.0' },
      installedVersions: ['1.0.0'],
    });
  });

  it('reinstalls an installed version by activating it, without copying again', async () => {
    const target = installer();
    await install(target, '1.0.0');
    const phases: string[] = [];
    await install(target, '1.0.0', progress => phases.push(progress.phase));
    expect(phases).toEqual(['verifying', 'activating']);
    expect(await current()).toEqual({ version: '1.0.0', previous: null });
  });

  describe('an install interrupted at each step recovers on the next run', () => {
    const steps: LocalInstallStep[] = ['copied', 'verified', 'beforeRename', 'beforePointerWrite'];
    it.each(steps)('%s', async step => {
      await install(installer(), '1.0.0');
      const crashing = installer({
        atStep: reached => {
          if (reached === step) throw new Error(`crashed at ${step}`);
        },
      });
      expect(await failureOf(install(crashing, '1.1.0'))).toMatchObject({ kind: 'installFailed' });
      expect(await current()).toEqual({ version: '1.0.0', previous: null });
      expect((await versions()).filter(name => name.endsWith('.tmp'))).toEqual([]);

      await install(installer(), '1.1.0');
      expect(await current()).toEqual({ version: '1.1.0', previous: '1.0.0' });
      expect(await versions()).toEqual(['1.0.0', '1.1.0']);
      expect(await rootEntries()).toEqual(['current.json', 'versions']);
    });

    it('clears what a killed installer left: a half copy, a pointer temp and its dead lock', async () => {
      await install(installer(), '1.0.0');
      await mkdir(join(fixture.root, 'versions', '1.1.0.tmp', 'runtime'), { recursive: true });
      await writeFile(join(fixture.root, 'versions', '1.1.0.tmp', 'b4m-host.cjs'), 'half');
      await writeFile(join(fixture.root, 'current.json.dead.tmp'), '{');
      const dead = spawnSync(process.execPath, ['-e', '0']).pid;
      await writeFile(
        join(fixture.root, 'install.lock'),
        JSON.stringify({ pid: dead, token: 'dead', startedAt: Date.now() })
      );

      await install(installer({ lockWaitMs: 0 }), '1.1.0');
      expect(await current()).toEqual({ version: '1.1.0', previous: '1.0.0' });
      expect(await versions()).toEqual(['1.0.0', '1.1.0']);
      expect(await rootEntries()).toEqual(['current.json', 'versions']);
    });
  });

  describe('the runtime', () => {
    it('reports runtimeMissing before an install when the app has no runtime', async () => {
      await rm(fixture.runtime);
      const target = installer();
      const probe = await target.probe(TARGET);
      expect(probe.node).toBeNull();
      expect(target.installBlocker(probe, TARGET)).toMatchObject({ kind: 'runtimeMissing' });
      expect(await failureOf(target.install(TARGET, await fixture.artifact('1.0.0'), probe))).toMatchObject({
        kind: 'runtimeMissing',
      });
      expect(await current()).toBeNull();
    });

    it('reports runtimeMissing when the manifest names no runtime for this platform', async () => {
      const target = installer();
      const probe = await target.probe(TARGET);
      const none = await fixture.artifact('1.0.0', { node: null });
      expect(await failureOf(target.install(TARGET, none, probe))).toMatchObject({ kind: 'runtimeMissing' });
      const other = await fixture.artifact('1.0.0', { node: { platform: 'plan9-mips' } });
      expect(await failureOf(target.install(TARGET, other, probe))).toMatchObject({ kind: 'runtimeMissing' });
      expect(await current()).toBeNull();
    });

    it('refuses a corrupted runtime and keeps the current version', async () => {
      await install(installer(), '1.0.0');
      const artifact = await fixture.artifact('1.1.0');
      await appendFile(fixture.runtime, '# corrupted\n');
      const target = installer();
      expect(await failureOf(target.install(TARGET, artifact, await target.probe(TARGET)))).toMatchObject({
        kind: 'hashMismatch',
      });
      expect(await current()).toEqual({ version: '1.0.0', previous: null });
      expect(await versions()).toEqual(['1.0.0']);
    });
  });

  it('refuses a tarball that does not match its manifest and keeps the current version', async () => {
    await install(installer(), '1.0.0');
    const artifact = await fixture.artifact('1.1.0');
    await appendFile(artifact.tarballPath, Buffer.from([0]));
    const target = installer();
    expect(await failureOf(target.install(TARGET, artifact, await target.probe(TARGET)))).toMatchObject({
      kind: 'hashMismatch',
    });
    expect(await current()).toEqual({ version: '1.0.0', previous: null });
    expect(await versions()).toEqual(['1.0.0']);
  });

  it('refuses a build that does not report its version', async () => {
    const artifact = await fixture.artifact('1.0.0');
    const manifestPath = join(artifact.tarballPath, '..', 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { version: string };
    await writeFile(manifestPath, JSON.stringify({ ...manifest, version: '9.9.9' }));
    const target = installer();
    const failure = await failureOf(
      target.install(TARGET, { ...artifact, version: '9.9.9' }, await target.probe(TARGET))
    );
    expect(failure).toMatchObject({ kind: 'installFailed' });
    expect(failure.detail).toContain('did not report version 9.9.9');
    expect(await current()).toBeNull();
  });

  it('lets one of two concurrent installers win; the other reports the lock held, then sees the install', async () => {
    let release = () => undefined as void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let copied = () => undefined as void;
    const reachedCopy = new Promise<void>(resolve => {
      copied = resolve;
    });
    const winner = installer({
      atStep: async step => {
        if (step !== 'copied') return;
        copied();
        await gate;
      },
    });
    const winning = install(winner, '1.0.0');
    await reachedCopy;

    const loser = installer({ lockWaitMs: 0 });
    const failure = await failureOf(install(loser, '1.0.0'));
    expect(failure).toMatchObject({ kind: 'installBusy' });

    release();
    await winning;
    expect(await loser.probe(TARGET)).toMatchObject({ launcher: { state: 'works', version: '1.0.0' } });
  });

  it('lets a waiting installer finish on the version the other installed', async () => {
    let release = () => undefined as void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let verified = () => undefined as void;
    const reachedVerify = new Promise<void>(resolve => {
      verified = resolve;
    });
    const first = install(
      installer({
        atStep: async step => {
          if (step !== 'verified') return;
          verified();
          await gate;
        },
      }),
      '1.0.0'
    );
    await reachedVerify;
    const phases: string[] = [];
    const second = install(installer(), '1.0.0', progress => phases.push(progress.phase));
    setTimeout(release, 150);
    await Promise.all([first, second]);
    expect(phases).toEqual(['verifying', 'activating']);
    expect(await current()).toEqual({ version: '1.0.0', previous: null });
  });

  describe('prune', () => {
    it('keeps the current and the previous version once an activation succeeds', async () => {
      const target = installer();
      await install(target, '1.0.0');
      await install(target, '1.1.0');
      await install(target, '1.2.0');
      expect(await current()).toEqual({ version: '1.2.0', previous: '1.1.0' });
      expect(await versions()).toEqual(['1.1.0', '1.2.0']);
    });

    it('keeps the version the running daemon runs on', async () => {
      const target = installer();
      await install(target, '1.0.0');
      const daemon = await fakeDaemon(fixture.root, '1.0.0');
      try {
        await install(target, '1.1.0');
        await install(target, '1.2.0');
        expect(await versions()).toEqual(['1.0.0', '1.1.0', '1.2.0']);
      } finally {
        await daemon.close();
      }
    });

    it('removes nothing when an install fails', async () => {
      const target = installer();
      await install(target, '1.0.0');
      await install(target, '1.1.0');
      const artifact = await fixture.artifact('1.2.0');
      await appendFile(artifact.tarballPath, Buffer.from([0]));
      await failureOf(target.install(TARGET, artifact, await target.probe(TARGET)));
      expect(await versions()).toEqual(['1.0.0', '1.1.0']);
    });
  });

  describe('staged installs', () => {
    it('installs without activating, then activates on its own', async () => {
      const target = installer();
      await install(target, '1.0.0');
      const artifact = await fixture.artifact('1.1.0');
      await target.install(TARGET, artifact, await target.probe(TARGET), undefined, { activate: false });
      expect(await current()).toEqual({ version: '1.0.0', previous: null });
      expect(await versions()).toEqual(['1.0.0', '1.1.0']);

      await target.activate(TARGET, '1.1.0', await target.probe(TARGET));
      expect(await current()).toEqual({ version: '1.1.0', previous: '1.0.0' });
    });

    it('refuses to activate a version that is not installed', async () => {
      const target = installer();
      expect(await failureOf(target.activate(TARGET, '1.1.0', await target.probe(TARGET)))).toMatchObject({
        kind: 'installFailed',
      });
    });
  });

  describe('stopDaemon', () => {
    it('stops the running daemon through the active build', async () => {
      const target = installer();
      await install(target, '1.0.0');
      const daemon = await fakeDaemon(fixture.root, '1.0.0');
      try {
        await target.stopDaemon(TARGET);
        expect(await readFile(join(fixture.root, 'stopped-by'), 'utf8')).toBe('1.0.0');
        expect((await target.probe(TARGET)).daemon).toEqual({ state: 'none' });
      } finally {
        await daemon.close();
      }
    });

    it('does nothing when no daemon runs', async () => {
      await installer().stopDaemon(TARGET);
      await expect(stat(join(fixture.root, 'stopped-by'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('reports a current.json naming a missing version as a launcher that fails', async () => {
    const target = installer();
    await install(target, '1.0.0');
    await rm(join(fixture.root, 'versions', '1.0.0', 'runtime'), { recursive: true });
    expect((await target.probe(TARGET)).launcher).toMatchObject({ state: 'fails' });
  });

  it('refuses platforms the daemon does not run on', async () => {
    const target = installer({ platform: 'win32' });
    expect(target.installBlocker(await target.probe(TARGET), TARGET)).toMatchObject({ kind: 'unsupportedPlatform' });
  });
});
