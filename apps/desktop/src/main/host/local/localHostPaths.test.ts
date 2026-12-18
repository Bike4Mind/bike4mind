import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeRuntimeSpawn, localHostFixture, type LocalHostFixture } from './__fixtures__/localHost';
import { LocalInstaller } from './LocalInstaller';
import { localHostPaths, localHostRoot } from './localHostPaths';

describe('localHostRoot', () => {
  it('keeps a source run and a packaged Desktop in separate directories', () => {
    expect(localHostRoot(true, '/home/rider')).toBe('/home/rider/.b4m/host');
    expect(localHostRoot(false, '/home/rider')).toBe('/home/rider/.b4m/host-dev');
  });

  describe('installs', () => {
    let fixture: LocalHostFixture | null = null;
    afterEach(async () => {
      await fixture?.dispose();
    });

    it('into one root leave the other untouched', async () => {
      fixture = await localHostFixture();
      // Under the fixture's short base: the daemon socket path has a length cap.
      const home = join(fixture.base, 'home');
      await mkdir(home);
      const dev = new LocalInstaller({
        root: localHostRoot(false, home),
        runtimeDirectory: fixture.runtimeDirectory,
        spawnProcess: fakeRuntimeSpawn(),
      });
      await dev.install('This computer', await fixture.artifact('1.0.0'), await dev.probe('This computer'));
      expect(await readdir(join(home, '.b4m'))).toEqual(['host-dev']);
      const packaged = new LocalInstaller({
        root: localHostRoot(true, home),
        runtimeDirectory: fixture.runtimeDirectory,
        spawnProcess: fakeRuntimeSpawn(),
      });
      expect((await packaged.probe('This computer')).launcher).toEqual({ state: 'absent' });
    });
  });
});

describe('localHostPaths', () => {
  it('lays a version out with its own entry and runtime', () => {
    const paths = localHostPaths('/r', 'darwin');
    expect(paths.version('1.0.0')).toBe('/r/versions/1.0.0');
    expect(paths.version('1.0.0', true)).toBe('/r/versions/1.0.0.tmp');
    expect(paths.entry(paths.version('1.0.0'))).toBe('/r/versions/1.0.0/b4m-host.cjs');
    expect(paths.runtime(paths.version('1.0.0'))).toBe('/r/versions/1.0.0/runtime/node');
    expect(paths.current).toBe('/r/current.json');
    expect(paths.installLock).toBe('/r/install.lock');
  });
});
