import type { SpawnOptions } from 'node:child_process';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fakeDaemon,
  fakeRuntimeSpawn,
  localHostFixture,
  type LocalHostFixture,
  type RuntimeSpawn,
} from './__fixtures__/localHost';
import { writeCurrentPointer } from './currentPointer';
import { ensureLocalDaemon } from './localDaemon';
import { LocalInstaller } from './LocalInstaller';
import type { SpawnRuntime } from './runtimeProcess';

/*
 * The local host path starts exactly one kind of process: a version's pinned Node runtime, as an
 * executable path with an argument array and `shell: false`. These pin that for every process it
 * starts, and that no other way of starting one appears in its source.
 */

let fixture: LocalHostFixture;

beforeEach(async () => {
  fixture = await localHostFixture();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fixture.dispose();
});

const pinnedRuntime = (root: string) =>
  new RegExp(`^${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/versions/[0-9][0-9A-Za-z.+-]*(\\.tmp)?/runtime/node$`);

function expectPinned(call: RuntimeSpawn, root: string): void {
  expect(call.options.shell).toBe(false);
  expect(Array.isArray(call.args)).toBe(true);
  expect(call.command).toMatch(pinnedRuntime(root));
  // The entry the runtime runs is that same version's.
  expect(call.args[0]).toBe(join(call.command, '..', '..', 'b4m-host.cjs'));
}

describe('the local host spawn guard', () => {
  it('starts only the pinned runtime, without a shell, through install, update and stop', async () => {
    const calls: RuntimeSpawn[] = [];
    const installer = new LocalInstaller({
      root: fixture.root,
      runtimeDirectory: fixture.runtimeDirectory,
      spawnProcess: fakeRuntimeSpawn(calls),
    });
    for (const version of ['1.0.0', '1.1.0']) {
      await installer.install('This computer', await fixture.artifact(version), await installer.probe('This computer'));
    }
    const daemon = await fakeDaemon(fixture.root, '1.1.0');
    try {
      await installer.stopDaemon('This computer');
    } finally {
      await daemon.close();
    }
    for (const call of calls) expectPinned(call, fixture.root);
    const version = (name: string) => join(fixture.root, 'versions', name);
    expect(calls.map(call => [call.command, ...call.args])).toEqual([
      [join(version('1.0.0.tmp'), 'runtime', 'node'), join(version('1.0.0.tmp'), 'b4m-host.cjs'), 'version'],
      [join(version('1.1.0.tmp'), 'runtime', 'node'), join(version('1.1.0.tmp'), 'b4m-host.cjs'), 'version'],
      [
        join(version('1.1.0'), 'runtime', 'node'),
        join(version('1.1.0'), 'b4m-host.cjs'),
        'stop',
        '--data-dir',
        fixture.root,
      ],
    ]);
  });

  it('connects through the active version runtime, without a shell', async () => {
    await mkdir(fixture.root, { recursive: true });
    await writeCurrentPointer(join(fixture.root, 'current.json'), { schema: 1, version: '1.2.0', previous: null }, 't');
    vi.stubEnv('NODE_OPTIONS', '--require=./dev-loader.js');
    const calls: RuntimeSpawn[] = [];
    const spawnProcess = ((command: string, args: readonly string[], options: SpawnOptions) => {
      calls.push({ command, args, options });
      throw Object.assign(new Error('not started'), { code: 'ENOENT' });
    }) as unknown as SpawnRuntime;

    // A runtime that cannot start waits for the user (nodeMissing) rather than retrying as ssh would.
    await expect(ensureLocalDaemon(fixture.root, { spawnProcess })).rejects.toMatchObject({
      failure: { kind: 'nodeMissing', detail: expect.stringMatching(/reinstall Bike4Mind/) },
    });
    expect(calls).toHaveLength(1);
    expectPinned(calls[0], fixture.root);
    const active = join(fixture.root, 'versions', '1.2.0');
    expect([calls[0].command, ...calls[0].args]).toEqual([
      join(active, 'runtime', 'node'),
      join(active, 'b4m-host.cjs'),
      'connect',
      '--data-dir',
      fixture.root,
    ]);
    expect(calls[0].options.env?.NODE_OPTIONS).toBeUndefined();
  });

  it('has no other way to start a process in its source', async () => {
    const directory = __dirname;
    const sources = (await readdir(directory)).filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts'));
    expect(sources.length).toBeGreaterThan(0);
    for (const name of sources) {
      const source = await readFile(join(directory, name), 'utf8');
      if (name !== 'runtimeProcess.ts') expect(source, name).not.toMatch(/child_process/);
      expect(source, name).not.toMatch(/\bexec(File|Sync|FileSync)?\(|spawnSync|shell:\s*true/);
    }
  });
});
