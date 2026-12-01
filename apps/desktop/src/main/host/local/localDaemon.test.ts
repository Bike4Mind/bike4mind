import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { HostConnectionState, HostEntry, HostInstallProgressEvent, HostRunningWork } from '@shared/hostConnection';
import { HostConnectError } from '@shared/hostProtocol';
import { LOCAL_HOST_ID } from '../ConnectionManager';
import type { HostArtifact } from '../remote/install/hostArtifact';
import { fakeDaemon, fakeRuntimeSpawn, localHostFixture, type LocalHostFixture } from './__fixtures__/localHost';
import { readCurrentPointer } from './currentPointer';
import { createLocalDaemonHost, localConnectSpec, localRuntimeDirectory } from './localDaemon';

let fixture: LocalHostFixture;
let progress: HostInstallProgressEvent[];
let reconnect: Mock<() => void>;

beforeEach(async () => {
  fixture = await localHostFixture();
  progress = [];
  reconnect = vi.fn<() => void>();
});

afterEach(async () => {
  await fixture.dispose();
});

const IDLE: HostRunningWork = { kind: 'sessions', sessions: [] };
const BUSY: HostRunningWork = {
  kind: 'sessions',
  sessions: [{ sessionId: 's1', status: 'processing', backgroundJobs: 0 }],
};

function host(version: string, runningWork: () => Promise<HostRunningWork> = async () => IDLE) {
  const artifacts = new Map<string, Promise<HostArtifact>>();
  return createLocalDaemonHost({
    root: fixture.root,
    runtimeDirectory: fixture.runtimeDirectory,
    version,
    artifact: () => {
      const cached = artifacts.get(version) ?? fixture.artifact(version);
      artifacts.set(version, cached);
      return cached;
    },
    client: { clientId: 'test', clientName: 'test', clientVersion: version },
    reconnect: () => reconnect(),
    onProgress: event => progress.push(event),
    log: () => undefined,
    installer: { spawnProcess: fakeRuntimeSpawn() },
    runningWork,
  });
}

async function active(): Promise<string | null> {
  const read = await readCurrentPointer(join(fixture.root, 'current.json'));
  return read.state === 'present' ? read.pointer.version : null;
}

const connected = (hostVersion: string): HostEntry => ({
  hostId: LOCAL_HOST_ID,
  label: 'This computer',
  kind: 'local',
  state: {
    status: 'connected',
    info: { hostVersion } as Extract<HostConnectionState, { status: 'connected' }>['info'],
    latencyMs: 1,
  },
});

describe('the local daemon host', () => {
  it('installs this Desktop version before the first connection, without asking', async () => {
    await host('1.0.0').connector.prepare?.();
    expect(await active()).toBe('1.0.0');
    expect(progress.map(event => event.progress.phase)).toEqual(['preparing', 'verifying', 'activating', 'done']);
    expect(progress.every(event => event.hostId === LOCAL_HOST_ID)).toBe(true);
    // One attempt, started by the app, so the renderer shows it although nobody clicked.
    expect(
      new Set(progress.map(({ attempt, startedBy, kind }) => JSON.stringify({ attempt, startedBy, kind })))
    ).toEqual(new Set([JSON.stringify({ attempt: 1, startedBy: 'app', kind: 'install' })]));
  });

  it('tags each update with who started it, each a newer attempt', async () => {
    const updated = host('1.1.0');
    await host('1.0.0').connector.prepare?.();
    progress = [];
    await updated.provisioner.update(LOCAL_HOST_ID, { force: false });
    await updated.provisioner.update(LOCAL_HOST_ID, { force: false, startedBy: 'app' });
    const [first, second] = [progress.filter(e => e.attempt === 1), progress.filter(e => e.attempt === 2)];
    expect(first.every(e => e.startedBy === 'user' && e.kind === 'update')).toBe(true);
    expect(second.length).toBeGreaterThan(0);
    expect(second.every(e => e.startedBy === 'app' && e.kind === 'update')).toBe(true);
  });

  it('connects to an install at this version as it is', async () => {
    await host('1.0.0').connector.prepare?.();
    progress = [];
    await host('1.0.0').connector.prepare?.();
    expect(progress).toEqual([]);
  });

  it('fails without retrying when this Desktop has no runtime', async () => {
    await rm(fixture.runtime);
    const error = await Promise.resolve(host('1.0.0').connector.prepare?.()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HostConnectError);
    expect((error as HostConnectError).failure.kind).toBe('nodeMissing');
    expect(await active()).toBeNull();
  });

  it('replaces an older install quietly when no daemon runs', async () => {
    await host('1.0.0').connector.prepare?.();
    await host('1.1.0').connector.prepare?.();
    expect(await active()).toBe('1.1.0');
  });

  describe('an update while the older daemon runs', () => {
    it('connects to the older daemon first, and needs consent while it has work', async () => {
      await host('1.0.0').connector.prepare?.();
      const daemon = await fakeDaemon(fixture.root, '1.0.0');
      try {
        const updated = host('1.1.0', async () => BUSY);
        await updated.connector.prepare?.();
        expect(await active()).toBe('1.0.0');

        const result = await updated.provisioner.update(LOCAL_HOST_ID, { force: false });
        expect(result).toEqual({ status: 'confirmationRequired', work: BUSY });
        expect(await active()).toBe('1.0.0');
        await expect(readFile(join(fixture.root, 'stopped-by'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
        expect(reconnect).not.toHaveBeenCalled();

        // The user's consent, through the existing update path.
        expect(await updated.provisioner.update(LOCAL_HOST_ID, { force: true })).toEqual({
          status: 'installed',
          version: '1.1.0',
          restarted: true,
        });
        expect(await active()).toBe('1.1.0');
        expect(await readFile(join(fixture.root, 'stopped-by'), 'utf8')).toBe('1.1.0');
        expect(reconnect).toHaveBeenCalledOnce();
      } finally {
        await daemon.close();
      }
    });

    it('activates without asking when the daemon is idle', async () => {
      await host('1.0.0').connector.prepare?.();
      const daemon = await fakeDaemon(fixture.root, '1.0.0');
      try {
        const result = await host('1.1.0').provisioner.update(LOCAL_HOST_ID, { force: false });
        expect(result).toEqual({ status: 'installed', version: '1.1.0', restarted: true });
        expect(await active()).toBe('1.1.0');
        expect(reconnect).toHaveBeenCalledOnce();
      } finally {
        await daemon.close();
      }
    });

    it('tries the update once per older daemon version it connects to', async () => {
      await host('1.0.0').connector.prepare?.();
      const daemon = await fakeDaemon(fixture.root, '1.0.0');
      try {
        const runningWork = vi.fn(async () => BUSY);
        const updated = host('1.1.0', runningWork);
        updated.observe([connected('1.1.0')]);
        updated.observe([connected('1.0.0')]);
        updated.observe([connected('1.0.0')]);
        await vi.waitFor(() => expect(runningWork).toHaveBeenCalled());
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(runningWork).toHaveBeenCalledTimes(1);
        expect(await active()).toBe('1.0.0');
      } finally {
        await daemon.close();
      }
    });
  });

  it('connects through the active version', async () => {
    await expect(localConnectSpec(fixture.root)).rejects.toMatchObject({ failure: { kind: 'notInstalled' } });
    await host('1.0.0').connector.prepare?.();
    const spec = await localConnectSpec(fixture.root);
    expect(spec.command).toBe(join(fixture.root, 'versions', '1.0.0', 'runtime', 'node'));
    expect(spec.args).toEqual([
      join(fixture.root, 'versions', '1.0.0', 'b4m-host.cjs'),
      'connect',
      '--data-dir',
      fixture.root,
    ]);
  });

  it('finds the packaged runtime resource, or what packaging prepared in a source checkout', () => {
    expect(localRuntimeDirectory({ packaged: true, resourcesPath: '/app/Resources' })).toBe(
      '/app/Resources/node-runtime'
    );
    expect(localRuntimeDirectory({ packaged: false, appPath: '/src/apps/desktop' }, 'darwin', 'arm64')).toBe(
      '/src/apps/desktop/out/node-runtime/mac-arm64'
    );
    expect(localRuntimeDirectory({ packaged: false, appPath: '/src/apps/desktop' }, 'linux', 'x64')).toBe(
      '/src/apps/desktop/out/node-runtime/linux-x64'
    );
  });
});
