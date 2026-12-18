import { describe, expect, it, vi } from 'vitest';
import type { HostInstallProgressEvent, HostRunningWork } from '@shared/hostConnection';
import { HostConnectError, type HostTransport } from '@shared/hostProtocol';
import { hostInfo } from '../../__fixtures__/fakeHost';
import { HostNeedsUserError } from '../../handshake';
import { HostArtifactRuntimeMissingError, type HostArtifact } from './hostArtifact';
import { HostInstallError } from './HostInstaller';
import { installBlocker, type HostProbe, type RemoteHostProbe } from './hostProbe';
import { HostProvisioner, queryRunningWork, type HostProvisionerOptions } from './HostProvisioner';

const VERSION = '2.0.0';
const ARTIFACT: HostArtifact = {
  version: VERSION,
  tarballPath: '/tmp/b4m-host.tar.gz',
  size: 10,
  sha256: 'a'.repeat(64),
};

const PINNED = '24.11.1';

const machine = (overrides: Partial<RemoteHostProbe> = {}): RemoteHostProbe => ({
  os: 'Linux',
  arch: 'x86_64',
  tools: { tar: true, gzip: true, sha: 'sha256sum' },
  libc: 'glibc',
  freeKb: 1024 * 1024,
  runtimes: [PINNED],
  launcherNode: { kind: 'pinned', nodeVersion: PINNED },
  installedVersions: ['1.0.0'],
  launcher: { state: 'works', version: '1.0.0' },
  daemon: { state: 'none' },
  ...overrides,
});

/** A machine without the pinned runtime and too little space to install it: any install is blocked. */
const CANNOT_INSTALL: Partial<RemoteHostProbe> = { runtimes: [], freeKb: 1024 };

const BUSY: HostRunningWork = {
  kind: 'sessions',
  sessions: [{ sessionId: 's1', status: 'processing', backgroundJobs: 0 }],
};

function setup(
  probe: RemoteHostProbe,
  options: { consent?: boolean; work?: HostRunningWork; version?: string; enabled?: boolean } = {}
) {
  const installer = {
    probe: vi.fn(async () => probe),
    install: vi.fn(async () => undefined),
    activate: vi.fn(async () => undefined),
    stopDaemon: vi.fn(async () => undefined),
    pruneVersions: vi.fn(async () => undefined),
    uninstall: vi.fn(async (): Promise<void> => undefined),
    installBlocker: (machine: RemoteHostProbe, alias: string) => installBlocker(machine, alias, PINNED),
    launcherUsesMachineNode: (machine: RemoteHostProbe) => machine.launcherNode.kind === 'system',
  };
  const consent = { value: options.consent ?? false };
  const progress: HostInstallProgressEvent[] = [];
  const reconnect = vi.fn();
  const disconnect = vi.fn();
  const forget = vi.fn(async (): Promise<void> => undefined);
  const runningWork = vi.fn(async () => options.work ?? { kind: 'sessions' as const, sessions: [] });
  const settings: HostProvisionerOptions<RemoteHostProbe> = {
    installer,
    artifact: async () => ARTIFACT,
    version: options.version ?? VERSION,
    hosts: {
      installTarget: hostId =>
        hostId === 'h1' ? { alias: 'box', installConsent: consent.value, enabled: options.enabled ?? true } : null,
      setInstallConsent: async (_hostId, value) => {
        consent.value = value;
      },
    },
    reconnect,
    disconnect,
    forget,
    runningWork,
    onProgress: event => progress.push(event),
    log: () => undefined,
  };
  const provisioner = new HostProvisioner(settings);
  const phases = () => progress.map(event => event.progress.phase);
  return { provisioner, installer, consent, reconnect, disconnect, forget, runningWork, progress, phases };
}

describe('HostProvisioner.beforeConnect', () => {
  it('lets a host at this version connect, and probes it once', async () => {
    const { provisioner, installer } = setup(machine({ launcher: { state: 'works', version: VERSION } }));
    await provisioner.beforeConnect('h1', 'box');
    await provisioner.beforeConnect('h1', 'box');
    expect(installer.probe).toHaveBeenCalledTimes(1);
    expect(installer.install).not.toHaveBeenCalled();
  });

  it('waits for the user on a machine without the host program', async () => {
    const { provisioner, installer } = setup(machine({ launcher: { state: 'absent' }, installedVersions: [] }), {
      consent: true,
    });
    const error = await provisioner.beforeConnect('h1', 'box').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HostNeedsUserError);
    expect((error as HostNeedsUserError).state).toEqual({ status: 'needsInstall' });
    expect(installer.install).not.toHaveBeenCalled();
  });

  it('updates quietly when no daemon runs and the user agreed to installs', async () => {
    const { provisioner, installer, phases } = setup(machine(), { consent: true });
    await provisioner.beforeConnect('h1', 'box');
    expect(installer.install).toHaveBeenCalledWith('box', ARTIFACT, expect.anything(), expect.any(Function));
    expect(installer.activate).not.toHaveBeenCalled();
    expect(phases()).toEqual(['preparing', 'done']);
    await provisioner.beforeConnect('h1', 'box');
    expect(installer.probe).toHaveBeenCalledTimes(1);
  });

  it('waits for the user on another version without consent', async () => {
    const { provisioner, installer } = setup(machine());
    await expect(provisioner.beforeConnect('h1', 'box')).rejects.toMatchObject({
      state: { status: 'needsUpdate', required: false },
    });
    expect(installer.install).not.toHaveBeenCalled();
  });

  it.each([
    ['of another version', { state: 'running', version: '1.0.0' }],
    ['whose version cannot be read', { state: 'unknown' }],
  ] as const)('connects to a running daemon %s as it is, consent or not', async (_name, daemon) => {
    const { provisioner, installer } = setup(machine({ daemon }), { consent: true });
    await expect(provisioner.beforeConnect('h1', 'box')).resolves.toBeUndefined();
    await provisioner.beforeConnect('h1', 'box');
    expect(installer.probe).toHaveBeenCalledTimes(1);
    expect(installer.install).not.toHaveBeenCalled();
    expect(installer.stopDaemon).not.toHaveBeenCalled();
  });

  it('marks the update required when the active build cannot run', async () => {
    const { provisioner } = setup(machine({ launcher: { state: 'fails', exitCode: 9 } }));
    await expect(provisioner.beforeConnect('h1', 'box')).rejects.toMatchObject({
      state: { status: 'needsUpdate', required: true },
    });
  });

  it('waits for the user when a quiet update fails', async () => {
    const { provisioner, installer, phases } = setup(machine(), { consent: true });
    installer.install.mockRejectedValueOnce(
      new HostInstallError({ kind: 'installFailed', detail: 'disk full', stderrTail: '' })
    );
    await expect(provisioner.beforeConnect('h1', 'box')).rejects.toBeInstanceOf(HostNeedsUserError);
    expect(phases()).toEqual(['preparing', 'failed']);
  });

  it('retries a quiet update that failed on ssh', async () => {
    const { provisioner, installer } = setup(machine(), { consent: true });
    installer.install.mockRejectedValueOnce(
      new HostInstallError({ kind: 'sshFailed', detail: 'reset', stderrTail: '' })
    );
    const error = await provisioner.beforeConnect('h1', 'box').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HostConnectError);
    expect((error as HostConnectError).failure.kind).toBe('sshFailed');
  });

  it('fails a machine without the host program that cannot install it', async () => {
    const { provisioner } = setup(
      machine({ os: 'FreeBSD', launcher: { state: 'absent' }, installedVersions: [], runtimes: [] })
    );
    const error = await provisioner.beforeConnect('h1', 'box').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HostConnectError);
    expect((error as HostConnectError).failure.kind).toBe('unsupportedPlatform');
  });

  it('waits for the user on a machine without the host program whose install is blocked by an install-only rule', async () => {
    const { provisioner } = setup(
      machine({ ...CANNOT_INSTALL, libc: 'musl', launcher: { state: 'absent' }, installedVersions: [] })
    );
    // musl is no connection failure: the install the user starts says what is wrong.
    await expect(provisioner.beforeConnect('h1', 'box')).rejects.toBeInstanceOf(HostNeedsUserError);
  });

  it('connects to a running daemon of another version where an install is blocked', async () => {
    const { provisioner, installer } = setup(
      machine({ ...CANNOT_INSTALL, daemon: { state: 'running', version: '1.0.0' } }),
      { consent: true }
    );
    await expect(provisioner.beforeConnect('h1', 'box')).resolves.toBeUndefined();
    expect(installer.install).not.toHaveBeenCalled();
  });

  it('connects to an installed build that still runs where an install is blocked', async () => {
    const { provisioner, installer } = setup(machine(CANNOT_INSTALL), { consent: true });
    await expect(provisioner.beforeConnect('h1', 'box')).resolves.toBeUndefined();
    expect(installer.install).not.toHaveBeenCalled();
  });

  it('fails a broken installed build on a machine that cannot install', async () => {
    const { provisioner } = setup(
      machine({
        tools: { tar: false, gzip: true, sha: 'shasum' },
        launcher: { state: 'fails', exitCode: 9 },
      }),
      { consent: true }
    );
    const error = await provisioner.beforeConnect('h1', 'box').catch((caught: unknown) => caught);
    expect((error as HostConnectError).failure.kind).toBe('unsupportedPlatform');
  });

  it('retries when ssh fails, and connects anyway when the probe answer is unreadable', async () => {
    const { provisioner, installer } = setup(machine());
    installer.probe.mockRejectedValueOnce(
      new HostInstallError({ kind: 'sshFailed', detail: 'timeout', stderrTail: '' })
    );
    const error = await provisioner.beforeConnect('h1', 'box').catch((caught: unknown) => caught);
    expect((error as HostConnectError).failure.kind).toBe('sshFailed');

    installer.probe.mockRejectedValueOnce(
      new HostInstallError({ kind: 'probeFailed', detail: 'garbled', stderrTail: '' })
    );
    await expect(provisioner.beforeConnect('h1', 'box')).resolves.toBeUndefined();
    await provisioner.beforeConnect('h1', 'box');
    expect(installer.probe).toHaveBeenCalledTimes(2);
  });
});

describe('HostProvisioner.install and update', () => {
  it('records consent on install, installs, and reconnects', async () => {
    const { provisioner, installer, consent, reconnect, phases } = setup(
      machine({ launcher: { state: 'absent' }, installedVersions: [] })
    );
    await expect(provisioner.install('h1')).resolves.toEqual({
      status: 'installed',
      version: VERSION,
      restarted: false,
    });
    expect(consent.value).toBe(true);
    expect(installer.install).toHaveBeenCalledWith('box', ARTIFACT, expect.anything(), expect.any(Function), {
      activate: true,
    });
    expect(installer.activate).not.toHaveBeenCalled();
    expect(installer.stopDaemon).not.toHaveBeenCalled();
    expect(reconnect).toHaveBeenCalledWith('h1');
    expect(phases()).toEqual(['preparing', 'probing', 'done']);
  });

  it('reports a host already at this version as up to date', async () => {
    const { provisioner, installer, reconnect } = setup(machine({ launcher: { state: 'works', version: VERSION } }));
    await expect(provisioner.update('h1', { force: false })).resolves.toEqual({ status: 'upToDate', version: VERSION });
    expect(installer.install).not.toHaveBeenCalled();
    expect(reconnect).toHaveBeenCalledWith('h1');
  });

  it('never installs this older build over a newer host program', async () => {
    const { provisioner, installer, runningWork } = setup(
      machine({ launcher: { state: 'works', version: '3.0.0' }, daemon: { state: 'running', version: '3.0.0' } })
    );
    await expect(provisioner.update('h1', { force: true })).resolves.toEqual({ status: 'upToDate', version: '3.0.0' });
    expect(installer.install).not.toHaveBeenCalled();
    expect(installer.stopDaemon).not.toHaveBeenCalled();
    expect(runningWork).not.toHaveBeenCalled();
  });

  it('restarts an older daemon under a newer launcher instead of reporting up to date', async () => {
    const { provisioner, installer } = setup(
      machine({ launcher: { state: 'works', version: '3.0.0' }, daemon: { state: 'running', version: '1.0.0' } })
    );
    await expect(provisioner.update('h1', { force: false })).resolves.toEqual({
      status: 'installed',
      version: '3.0.0',
      restarted: true,
    });
    expect(installer.install).not.toHaveBeenCalled();
    expect(installer.activate).not.toHaveBeenCalled();
    expect(installer.stopDaemon).toHaveBeenCalledWith('box');
  });

  it('installs this build under a newer daemon without stopping it', async () => {
    const { provisioner, installer } = setup(
      machine({ launcher: { state: 'works', version: '1.0.0' }, daemon: { state: 'running', version: '3.0.0' } })
    );
    await expect(provisioner.update('h1', { force: false })).resolves.toEqual({
      status: 'installed',
      version: VERSION,
      restarted: false,
    });
    expect(installer.install).toHaveBeenCalledWith('box', ARTIFACT, expect.anything(), expect.any(Function), {
      activate: true,
    });
    expect(installer.stopDaemon).not.toHaveBeenCalled();
  });

  it('compares release cores, so a local build does not see its own release as newer', async () => {
    const { provisioner, installer } = setup(
      machine({ launcher: { state: 'works', version: '1.0.0' }, daemon: { state: 'running', version: '1.0.0' } }),
      { version: '1.0.0-local.abc1234' }
    );
    await expect(provisioner.update('h1', { force: true })).resolves.toMatchObject({ status: 'installed' });
    expect(installer.install).toHaveBeenCalled();
  });

  it('connects to a newer host program without a quiet downgrade', async () => {
    const { provisioner, installer } = setup(machine({ launcher: { state: 'works', version: '3.0.0' } }), {
      consent: true,
    });
    await provisioner.beforeConnect('h1', 'box');
    expect(installer.install).not.toHaveBeenCalled();
  });

  it('returns the running work and changes nothing without confirmation', async () => {
    const { provisioner, installer, reconnect, phases } = setup(
      machine({ daemon: { state: 'running', version: '1.0.0' } }),
      {
        work: BUSY,
      }
    );
    await expect(provisioner.update('h1', { force: false })).resolves.toEqual({
      status: 'confirmationRequired',
      work: BUSY,
    });
    expect(phases().at(-1)).toBe('confirmationRequired');
    expect(installer.install).not.toHaveBeenCalled();
    expect(installer.stopDaemon).not.toHaveBeenCalled();
    expect(reconnect).not.toHaveBeenCalled();
  });

  it('keeps a version staged when work starts during the upload, and the host connectable', async () => {
    const daemon = { state: 'running', version: '1.0.0' } as const;
    const { provisioner, installer, runningWork, phases } = setup(machine({ daemon }));
    await provisioner.beforeConnect('h1', 'box');
    runningWork.mockResolvedValueOnce({ kind: 'sessions', sessions: [] }).mockResolvedValueOnce(BUSY);
    await expect(provisioner.update('h1', { force: false })).resolves.toEqual({
      status: 'confirmationRequired',
      work: BUSY,
    });
    expect(phases().at(-1)).toBe('confirmationRequired');
    expect(installer.install).toHaveBeenCalledWith('box', ARTIFACT, expect.anything(), expect.any(Function), {
      activate: false,
    });
    expect(installer.activate).not.toHaveBeenCalled();
    expect(installer.stopDaemon).not.toHaveBeenCalled();
    await provisioner.beforeConnect('h1', 'box');
    expect(installer.probe).toHaveBeenCalledTimes(2);
  });

  it('asks for confirmation when the running work cannot be listed', async () => {
    const { provisioner, installer } = setup(machine({ daemon: { state: 'running', version: '1.0.0' } }), {
      work: { kind: 'unknown' },
    });
    await expect(provisioner.update('h1', { force: false })).resolves.toMatchObject({ status: 'confirmationRequired' });
    expect(installer.install).not.toHaveBeenCalled();
  });

  it('restarts an idle daemon without asking', async () => {
    const { provisioner, installer, runningWork, phases } = setup(
      machine({ daemon: { state: 'running', version: '1.0.0' } })
    );
    await expect(provisioner.update('h1', { force: false })).resolves.toEqual({
      status: 'installed',
      version: VERSION,
      restarted: true,
    });
    expect(installer.stopDaemon).toHaveBeenCalledWith('box');
    // Staged, the work asked for again right before the switch, then activated and stopped.
    expect(installer.install).toHaveBeenCalledWith('box', ARTIFACT, expect.anything(), expect.any(Function), {
      activate: false,
    });
    const order = (mock: { mock: { invocationCallOrder: number[] } }) => mock.mock.invocationCallOrder;
    const [, secondQuery] = order(runningWork);
    expect(order(installer.install)[0]).toBeLessThan(secondQuery);
    expect(secondQuery).toBeLessThan(order(installer.activate)[0]);
    expect(order(installer.activate)[0]).toBeLessThan(order(installer.stopDaemon)[0]);
    expect(installer.activate).toHaveBeenCalledWith('box', VERSION, expect.anything(), expect.any(Function));
    expect(phases()).toEqual(['preparing', 'probing', 'restarting', 'done']);
  });

  it("prunes the old daemon's version after the restart, without holding up reconnect or done", async () => {
    const { provisioner, installer, reconnect, phases } = setup(
      machine({ daemon: { state: 'running', version: '1.0.0' } })
    );
    let release: (value?: undefined) => void = () => undefined;
    installer.pruneVersions.mockReturnValueOnce(new Promise<undefined>(resolve => (release = resolve)));
    await expect(provisioner.update('h1', { force: false })).resolves.toMatchObject({ status: 'installed' });
    expect(phases()).toEqual(['preparing', 'probing', 'restarting', 'done']);
    expect(installer.pruneVersions).toHaveBeenCalledWith('box', VERSION, expect.anything());
    const order = (mock: { mock: { invocationCallOrder: number[] } }) => mock.mock.invocationCallOrder[0];
    expect(order(installer.stopDaemon)).toBeLessThan(order(reconnect));
    expect(order(reconnect)).toBeLessThan(order(installer.pruneVersions));
    release();
  });

  it('still reports the update installed when pruning fails', async () => {
    const { provisioner, installer, reconnect, phases } = setup(
      machine({ daemon: { state: 'running', version: '1.0.0' } })
    );
    installer.pruneVersions.mockRejectedValueOnce(new Error('ssh dropped'));
    await expect(provisioner.update('h1', { force: false })).resolves.toEqual({
      status: 'installed',
      version: VERSION,
      restarted: true,
    });
    expect(phases()).toEqual(['preparing', 'probing', 'restarting', 'done']);
    expect(reconnect).toHaveBeenCalledWith('h1');
  });

  it('does not prune separately when no restart was needed', async () => {
    const { provisioner, installer } = setup(machine(), { consent: true });
    await provisioner.install('h1');
    expect(installer.install).toHaveBeenCalled();
    expect(installer.pruneVersions).not.toHaveBeenCalled();
  });

  it('interrupts running work only with force, without asking again', async () => {
    const { provisioner, installer, runningWork } = setup(machine({ daemon: { state: 'running', version: '1.0.0' } }), {
      work: BUSY,
    });
    await expect(provisioner.update('h1', { force: true })).resolves.toMatchObject({
      status: 'installed',
      restarted: true,
    });
    expect(runningWork).not.toHaveBeenCalled();
    expect(installer.install.mock.invocationCallOrder[0]).toBeLessThan(installer.activate.mock.invocationCallOrder[0]);
    expect(installer.activate.mock.invocationCallOrder[0]).toBeLessThan(
      installer.stopDaemon.mock.invocationCallOrder[0]
    );
  });

  it('only restarts when this version is already active behind an older daemon', async () => {
    const { provisioner, installer } = setup(
      machine({ launcher: { state: 'works', version: VERSION }, daemon: { state: 'running', version: '1.0.0' } })
    );
    await expect(provisioner.update('h1', { force: false })).resolves.toMatchObject({
      status: 'installed',
      restarted: true,
    });
    expect(installer.install).not.toHaveBeenCalled();
    expect(installer.activate).not.toHaveBeenCalled();
    expect(installer.stopDaemon).toHaveBeenCalled();
  });

  it('ends in failed with the reason when the old daemon will not stop after the switch', async () => {
    const old = machine({ daemon: { state: 'running', version: '1.0.0' } });
    const { provisioner, installer, reconnect, phases } = setup(old);
    await provisioner.beforeConnect('h1', 'box');
    const refusal = {
      kind: 'installFailed' as const,
      detail: 'Could not stop the host on box (it timed out)',
      stderrTail: 'busy',
    };
    installer.stopDaemon.mockRejectedValueOnce(new HostInstallError(refusal));

    await expect(provisioner.update('h1', { force: false })).resolves.toEqual({ status: 'failed', failure: refusal });
    expect(phases().slice(-2)).toEqual(['restarting', 'failed']);
    expect(reconnect).not.toHaveBeenCalled();

    // The next connection probes again: this version is active behind the old daemon, so it goes
    // ahead and the launcher's version check answers it (daemonVersionMismatch: needsUpdate).
    installer.probe.mockResolvedValue({ ...old, launcher: { state: 'works', version: VERSION } });
    await expect(provisioner.beforeConnect('h1', 'box')).resolves.toBeUndefined();
    expect(installer.probe).toHaveBeenCalledTimes(3);
    expect(installer.install).toHaveBeenCalledTimes(1);

    // A second update only restarts.
    await expect(provisioner.update('h1', { force: false })).resolves.toMatchObject({
      status: 'installed',
      restarted: true,
    });
    expect(installer.install).toHaveBeenCalledTimes(1);
    expect(installer.stopDaemon).toHaveBeenCalledTimes(2);
  });

  it('reports a blocker on update and leaves the host usable on its build', async () => {
    const old = machine({ ...CANNOT_INSTALL, daemon: { state: 'running', version: '1.0.0' } });
    const { provisioner, installer, runningWork, reconnect } = setup(old);
    await provisioner.beforeConnect('h1', 'box');
    await expect(provisioner.update('h1', { force: false })).resolves.toMatchObject({
      status: 'failed',
      failure: { kind: 'diskFull', detail: expect.stringContaining('1 MB free') },
    });
    expect(runningWork).not.toHaveBeenCalled();
    expect(installer.install).not.toHaveBeenCalled();
    expect(installer.stopDaemon).not.toHaveBeenCalled();
    expect(reconnect).not.toHaveBeenCalled();
    await provisioner.beforeConnect('h1', 'box');
    expect(installer.probe).toHaveBeenCalledTimes(2);
  });

  it('restarts behind an active build even where an install would be blocked', async () => {
    const { provisioner, installer } = setup(
      machine({
        ...CANNOT_INSTALL,
        launcher: { state: 'works', version: VERSION },
        daemon: { state: 'running', version: '1.0.0' },
      })
    );
    await expect(provisioner.update('h1', { force: false })).resolves.toMatchObject({
      status: 'installed',
      restarted: true,
    });
    expect(installer.stopDaemon).toHaveBeenCalled();
  });

  it('reports failures as a result and as progress', async () => {
    const { provisioner, installer, phases } = setup(machine({ tools: { tar: false, gzip: true, sha: 'shasum' } }));
    await expect(provisioner.update('h1', { force: false })).resolves.toMatchObject({
      status: 'failed',
      failure: { kind: 'unsupportedPlatform' },
    });
    expect(installer.install).not.toHaveBeenCalled();
    expect(phases().at(-1)).toBe('failed');
  });

  it('reports a missing artifact as artifactUnavailable', async () => {
    const { installer } = setup(machine());
    const provisioner = new HostProvisioner({
      installer,
      artifact: async () => {
        throw new Error('The host program is missing from this Desktop');
      },
      version: VERSION,
      hosts: {
        installTarget: () => ({ alias: 'box', installConsent: true }),
        setInstallConsent: async () => undefined,
      },
      reconnect: () => undefined,
      runningWork: async () => ({ kind: 'unknown' }),
      onProgress: () => undefined,
      log: () => undefined,
    });
    await expect(provisioner.update('h1', { force: false })).resolves.toMatchObject({
      status: 'failed',
      failure: { kind: 'artifactUnavailable', detail: 'The host program is missing from this Desktop' },
    });
  });

  it('reports a source build that could not prepare the local runtime as runtimeMissing', async () => {
    const { installer } = setup(machine());
    const provisioner = new HostProvisioner({
      installer,
      artifact: async () => {
        throw new HostArtifactRuntimeMissingError('No Node runtime for the local host');
      },
      version: VERSION,
      hosts: {
        installTarget: () => ({ alias: 'box', installConsent: true }),
        setInstallConsent: async () => undefined,
      },
      reconnect: () => undefined,
      runningWork: async () => ({ kind: 'unknown' }),
      onProgress: () => undefined,
      log: () => undefined,
    });
    await expect(provisioner.update('h1', { force: false })).resolves.toMatchObject({
      status: 'failed',
      failure: { kind: 'runtimeMissing', detail: 'No Node runtime for the local host' },
    });
  });

  it('rejects for a host it has no alias for, recording no consent', async () => {
    const { provisioner, consent } = setup(machine());
    await expect(provisioner.update('other', { force: false })).rejects.toThrow('no SSH alias');
    await expect(provisioner.install('other')).rejects.toThrow('no SSH alias');
    expect(consent.value).toBe(false);
  });

  it('runs one call per host at a time; a connection waits for an install in flight', async () => {
    const { provisioner, installer } = setup(machine({ launcher: { state: 'absent' }, installedVersions: [] }));
    let finish: () => void = () => undefined;
    installer.install.mockImplementationOnce(
      () => new Promise<undefined>(resolve => (finish = () => resolve(undefined)))
    );

    const install = provisioner.install('h1');
    await vi.waitFor(() => expect(installer.install).toHaveBeenCalledTimes(1));
    const connect = provisioner.beforeConnect('h1', 'box');
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(installer.probe).toHaveBeenCalledTimes(1);

    finish();
    await install;
    await expect(connect).resolves.toBeUndefined();
    // The install left the host ready, so the connection needed no probe of its own.
    expect(installer.probe).toHaveBeenCalledTimes(1);
  });
});

/** A host an older Desktop installed: this build's launcher, on the machine's own Node.js. */
const ON_MACHINE_NODE: Partial<RemoteHostProbe> = {
  launcher: { state: 'works', version: VERSION },
  launcherNode: { kind: 'system' },
  runtimes: [],
};

describe('HostProvisioner moves a launcher off the Node.js of the machine', () => {
  it('moves it quietly with the next install when no daemon runs and the user agreed to installs', async () => {
    const { provisioner, installer, phases } = setup(machine(ON_MACHINE_NODE), { consent: true });
    await provisioner.beforeConnect('h1', 'box');
    expect(installer.install).toHaveBeenCalledTimes(1);
    expect(phases()).toEqual(['preparing', 'done']);
  });

  it('connects as it is without consent, so a host that works is never stranded by a move that cannot succeed', async () => {
    const { provisioner, installer } = setup(machine(ON_MACHINE_NODE));
    await expect(provisioner.beforeConnect('h1', 'box')).resolves.toBeUndefined();
    expect(installer.install).not.toHaveBeenCalled();
  });

  it('keeps a host connectable after the user asked for the move and it failed', async () => {
    const { provisioner, installer } = setup(machine(ON_MACHINE_NODE));
    installer.install.mockRejectedValueOnce(
      new HostInstallError({ kind: 'runtimeMissing', detail: 'noexec', stderrTail: '' })
    );
    await expect(provisioner.update('h1', { force: false })).resolves.toMatchObject({ status: 'failed' });
    await expect(provisioner.beforeConnect('h1', 'box')).resolves.toBeUndefined();
  });

  it('requires the update when that Node.js is gone and the launcher fails', async () => {
    const { provisioner } = setup(machine({ ...ON_MACHINE_NODE, launcher: { state: 'fails', exitCode: 127 } }));
    await expect(provisioner.beforeConnect('h1', 'box')).rejects.toMatchObject({
      state: { status: 'needsUpdate', required: true },
    });
  });

  it('leaves a running daemon alone, consent or not', async () => {
    const { provisioner, installer } = setup(
      machine({ ...ON_MACHINE_NODE, daemon: { state: 'running', version: VERSION } }),
      {
        consent: true,
      }
    );
    await expect(provisioner.beforeConnect('h1', 'box')).resolves.toBeUndefined();
    expect(installer.install).not.toHaveBeenCalled();
    expect(installer.stopDaemon).not.toHaveBeenCalled();
  });

  it('connects as it is when the quiet move fails, and tries again on the next run', async () => {
    const { provisioner, installer, phases } = setup(machine(ON_MACHINE_NODE), { consent: true });
    installer.install.mockRejectedValueOnce(
      new HostInstallError({ kind: 'runtimeDownloadFailed', reason: 'offline', detail: 'offline', stderrTail: '' })
    );
    await expect(provisioner.beforeConnect('h1', 'box')).resolves.toBeUndefined();
    expect(phases()).toEqual(['preparing', 'failed']);
    await provisioner.beforeConnect('h1', 'box');
    expect(installer.probe).toHaveBeenCalledTimes(1);
  });

  it('leaves the launcher where an install cannot run, as an update of this build would', async () => {
    const { provisioner, installer } = setup(machine({ ...ON_MACHINE_NODE, libc: 'musl' }), { consent: true });
    await expect(provisioner.beforeConnect('h1', 'box')).resolves.toBeUndefined();
    expect(installer.install).not.toHaveBeenCalled();
    const result = await provisioner.update('h1', { force: false });
    expect(result).toEqual({ status: 'upToDate', version: VERSION });
    expect(installer.install).not.toHaveBeenCalled();
  });

  it('moves it when the user asks for the update, and activates without stopping a daemon of this build', async () => {
    const { provisioner, installer } = setup(
      machine({ ...ON_MACHINE_NODE, daemon: { state: 'running', version: VERSION } })
    );
    const result = await provisioner.update('h1', { force: false });
    expect(result).toEqual({ status: 'installed', version: VERSION, restarted: false });
    expect(installer.install).toHaveBeenCalledWith('box', ARTIFACT, expect.anything(), expect.any(Function), {
      activate: true,
    });
    expect(installer.stopDaemon).not.toHaveBeenCalled();
  });

  it('never moves a newer build for this alone', async () => {
    const { provisioner, installer } = setup(
      machine({ ...ON_MACHINE_NODE, launcher: { state: 'works', version: '3.0.0' } }),
      { consent: true }
    );
    await expect(provisioner.beforeConnect('h1', 'box')).resolves.toBeUndefined();
    expect(installer.install).not.toHaveBeenCalled();
  });

  it('keeps a launcher on the pinned runtime as it is', async () => {
    const { provisioner, installer } = setup(machine({ launcher: { state: 'works', version: VERSION } }), {
      consent: true,
    });
    await provisioner.beforeConnect('h1', 'box');
    expect(installer.install).not.toHaveBeenCalled();
  });
});

describe('HostProvisioner.uninstall', () => {
  const running = machine({ daemon: { state: 'running', version: '1.0.0' } });

  it('disconnects, removes the install, then forgets the host, in that order', async () => {
    const { provisioner, installer, disconnect, forget, progress, phases } = setup(running);
    await expect(provisioner.uninstall('h1', { force: false })).resolves.toEqual({ status: 'uninstalled' });
    expect(installer.uninstall).toHaveBeenCalledWith('box');
    const order = (mock: { mock: { invocationCallOrder: number[] } }) => mock.mock.invocationCallOrder[0];
    expect(order(disconnect)).toBeLessThan(order(installer.uninstall));
    expect(order(installer.uninstall)).toBeLessThan(order(forget));
    expect(forget).toHaveBeenCalledTimes(1);
    expect(forget).toHaveBeenCalledWith('h1');
    expect(phases()).toEqual(['probing', 'stopping', 'removed']);
    expect(progress.every(event => event.kind === 'uninstall' && event.startedBy === 'user')).toBe(true);
  });

  it('asks before stopping a daemon with work running, and force skips the question', async () => {
    const { provisioner, installer, disconnect, forget, runningWork } = setup(running, { work: BUSY });
    await expect(provisioner.uninstall('h1', { force: false })).resolves.toEqual({
      status: 'confirmationRequired',
      work: BUSY,
    });
    expect(disconnect).not.toHaveBeenCalled();
    expect(installer.uninstall).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();

    runningWork.mockClear();
    await expect(provisioner.uninstall('h1', { force: true })).resolves.toEqual({ status: 'uninstalled' });
    expect(runningWork).not.toHaveBeenCalled();
  });

  it('asks when the daemon cannot list its work', async () => {
    const { provisioner, installer } = setup(machine({ daemon: { state: 'unknown' } }), { work: { kind: 'unknown' } });
    await expect(provisioner.uninstall('h1', { force: false })).resolves.toMatchObject({
      status: 'confirmationRequired',
    });
    expect(installer.uninstall).not.toHaveBeenCalled();
  });

  it('does not ask when no daemon runs', async () => {
    const { provisioner, runningWork } = setup(machine(), { work: BUSY });
    await expect(provisioner.uninstall('h1', { force: false })).resolves.toEqual({ status: 'uninstalled' });
    expect(runningWork).not.toHaveBeenCalled();
  });

  it('keeps the host when the machine cannot be reached', async () => {
    const { provisioner, installer, disconnect, forget, phases } = setup(running);
    const failure = { kind: 'sshFailed' as const, detail: 'ssh: connect to host box: refused', stderrTail: '' };
    installer.probe.mockRejectedValueOnce(new HostInstallError(failure));
    await expect(provisioner.uninstall('h1', { force: false })).resolves.toEqual({ status: 'failed', failure });
    expect(disconnect).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    expect(phases()).toEqual(['probing', 'failed']);
  });

  it('never forgets the host when removing the install fails', async () => {
    const { provisioner, installer, disconnect, forget } = setup(running);
    const failure = { kind: 'installFailed' as const, detail: 'could not stop', stderrTail: '' };
    installer.uninstall.mockRejectedValueOnce(new HostInstallError(failure));
    await expect(provisioner.uninstall('h1', { force: false })).resolves.toEqual({ status: 'failed', failure });
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(forget).not.toHaveBeenCalled();
  });

  it('reconnects the host when the uninstall refused before touching the machine', async () => {
    const { provisioner, installer, disconnect, reconnect, forget } = setup(running);
    const failure = { kind: 'installBusy' as const, detail: 'An install is still running', stderrTail: '' };
    installer.uninstall.mockRejectedValueOnce(new HostInstallError(failure, true));
    await expect(provisioner.uninstall('h1', { force: false })).resolves.toEqual({ status: 'failed', failure });
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(reconnect).toHaveBeenCalledWith('h1');
    expect(forget).not.toHaveBeenCalled();
  });

  it.each([
    ['installBusy', 'An install is still running'],
    ['installFailed', 'Another host shares this install'],
  ] as const)(
    'leaves a disconnected host disconnected when the uninstall refused untouched (%s)',
    async (kind, detail) => {
      const { provisioner, installer, reconnect, forget } = setup(running, { enabled: false });
      const failure = { kind, detail, stderrTail: '' };
      installer.uninstall.mockRejectedValueOnce(new HostInstallError(failure, true));
      await expect(provisioner.uninstall('h1', { force: false })).resolves.toEqual({ status: 'failed', failure });
      expect(reconnect).not.toHaveBeenCalled();
      expect(forget).not.toHaveBeenCalled();
    }
  );

  it('leaves the host disconnected when the uninstall may have stopped its daemon', async () => {
    const { provisioner, installer, reconnect } = setup(running);
    const failure = { kind: 'installFailed' as const, detail: 'could not stop', stderrTail: '' };
    installer.uninstall.mockRejectedValueOnce(new HostInstallError(failure));
    await provisioner.uninstall('h1', { force: false });
    expect(reconnect).not.toHaveBeenCalled();
  });

  it('runs after a connection check in flight for the same host', async () => {
    const { provisioner, installer } = setup(machine({ launcher: { state: 'works', version: VERSION } }));
    let release: (value?: undefined) => void = () => undefined;
    installer.probe.mockImplementationOnce(
      () => new Promise<RemoteHostProbe>(resolve => (release = () => resolve(machine())))
    );
    const connect = provisioner.beforeConnect('h1', 'box');
    await vi.waitFor(() => expect(installer.probe).toHaveBeenCalledTimes(1));
    const uninstall = provisioner.uninstall('h1', { force: false });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(installer.uninstall).not.toHaveBeenCalled();

    release();
    await connect.catch(() => undefined);
    await expect(uninstall).resolves.toEqual({ status: 'uninstalled' });
  });

  it('rejects for a host it has no alias for', async () => {
    const { provisioner, installer } = setup(machine());
    await expect(provisioner.uninstall('nope', { force: false })).rejects.toThrow(/no SSH alias/);
    expect(installer.probe).not.toHaveBeenCalled();
  });
});

describe('HostProvisioner relates builds as relateHostBuild does', () => {
  const DESKTOP = '0.309.0-canary.20261202093015.1a2b3c4d5e6f';
  const DEV = '0.309.0-dev.g1a2b3c4.dirty';
  const at = (installed: string, daemon: HostProbe['daemon'] = { state: 'none' }) =>
    machine({ installedVersions: [installed], launcher: { state: 'works', version: installed }, daemon });

  it.each([
    ['the same build', DESKTOP, DESKTOP],
    ['a later canary', '0.309.0-canary.20261203000000.0f9e8d7c6b5a', DESKTOP],
    ['a higher core of any channel', '0.310.0-dev.g1a2b3c4.dirty', DESKTOP],
    ['a source run, from a canary Desktop', DEV, DESKTOP],
    ['a release of this core, from a canary Desktop', '0.309.0', DESKTOP],
    // The directions the core-only and SemVer orderings used to replace quietly.
    ['a canary, from a source run', DESKTOP, DEV],
    ['a canary, from a release Desktop', DESKTOP, '0.309.0'],
    ['a release, from a local package', '0.309.0', '0.309.0-local.1a2b3c4'],
  ])('connects to %s as it is, never replacing it quietly', async (_name, installed, desktop) => {
    const { provisioner, installer } = setup(at(installed), { consent: true, version: desktop });
    await provisioner.beforeConnect('h1', 'box');
    expect(installer.install).not.toHaveBeenCalled();
    expect(installer.stopDaemon).not.toHaveBeenCalled();
  });

  it.each([
    ['an earlier canary', '0.309.0-canary.20261201000000.0f9e8d7c6b5a'],
    ['a lower core of any channel', '0.308.9-dev.g1a2b3c4.dirty'],
  ])('updates %s quietly with consent', async (_name, installed) => {
    const { provisioner, installer } = setup(at(installed), { consent: true, version: DESKTOP });
    await provisioner.beforeConnect('h1', 'box');
    expect(installer.install).toHaveBeenCalledWith('box', ARTIFACT, expect.anything(), expect.any(Function));
  });

  it('installs this build over a different build of its release when the user asks, restarting the daemon', async () => {
    const { provisioner, installer, reconnect } = setup(at(DEV, { state: 'running', version: DEV }), {
      version: DESKTOP,
    });
    await expect(provisioner.update('h1', { force: false })).resolves.toEqual({
      status: 'installed',
      version: DESKTOP,
      restarted: true,
    });
    expect(installer.install).toHaveBeenCalledWith('box', ARTIFACT, expect.anything(), expect.any(Function), {
      activate: false,
    });
    expect(installer.activate).toHaveBeenCalledWith('box', DESKTOP, expect.anything(), expect.any(Function));
    expect(installer.stopDaemon).toHaveBeenCalledWith('box');
    expect(reconnect).toHaveBeenCalledWith('h1');
  });

  it('waits for running work before replacing a different build, as an update does', async () => {
    const { provisioner, installer } = setup(at(DEV, { state: 'running', version: DEV }), {
      version: DESKTOP,
      work: BUSY,
    });
    await expect(provisioner.update('h1', { force: false })).resolves.toEqual({
      status: 'confirmationRequired',
      work: BUSY,
    });
    expect(installer.install).not.toHaveBeenCalled();
    expect(installer.stopDaemon).not.toHaveBeenCalled();
  });

  it('restarts a different-build daemon behind a launcher already at this build when the user asks', async () => {
    const { provisioner, installer } = setup(at(DESKTOP, { state: 'running', version: DEV }), { version: DESKTOP });
    await expect(provisioner.update('h1', { force: false })).resolves.toEqual({
      status: 'installed',
      version: DESKTOP,
      restarted: true,
    });
    expect(installer.install).not.toHaveBeenCalled();
    expect(installer.stopDaemon).toHaveBeenCalledWith('box');
  });

  it.each([
    ['a source run, from a canary Desktop', DEV, DESKTOP],
    ['a canary, from a source run', DESKTOP, DEV],
  ])('never replaces %s on an update the app started', async (_name, installed, desktop) => {
    const { provisioner, installer, runningWork } = setup(at(installed, { state: 'running', version: installed }), {
      version: desktop,
    });
    await expect(provisioner.update('h1', { force: false, startedBy: 'app' })).resolves.toEqual({
      status: 'upToDate',
      version: installed,
    });
    expect(installer.install).not.toHaveBeenCalled();
    expect(installer.stopDaemon).not.toHaveBeenCalled();
    expect(runningWork).not.toHaveBeenCalled();
  });

  it('still never installs over a host whose core is higher, even when the user asks', async () => {
    const newer = '0.310.0-dev.g1a2b3c4.dirty';
    const { provisioner, installer } = setup(at(newer, { state: 'running', version: newer }), { version: DESKTOP });
    await expect(provisioner.update('h1', { force: true })).resolves.toEqual({ status: 'upToDate', version: newer });
    expect(installer.install).not.toHaveBeenCalled();
    expect(installer.stopDaemon).not.toHaveBeenCalled();
  });
});

describe('queryRunningWork', () => {
  const CLIENT = { clientId: 'c', clientName: 'Desktop', clientVersion: VERSION };
  const log = () => undefined;

  function transport(answers: Record<string, () => unknown>) {
    const close = vi.fn();
    const link: HostTransport = {
      request: async method => {
        const answer = answers[method];
        if (!answer) throw new Error(`unexpected ${method}`);
        return answer();
      },
      onNotification: () => () => undefined,
      onRequest: () => () => undefined,
      onClose: () => () => undefined,
      close,
    };
    return { link, close };
  }

  const initialize = () => hostInfo();

  it('lists the sessions with work running and closes its connection', async () => {
    const { link, close } = transport({
      'host/initialize': initialize,
      'session/statuses': () => ({
        statuses: [
          { sessionId: 'a', status: 'processing' },
          { sessionId: 'b', status: 'done' },
          { sessionId: 'c', status: 'done', background: { running: 2, label: 'npm test' } },
          { sessionId: 'd', status: 'needs-action' },
        ],
      }),
    });
    const work = await queryRunningWork(async () => link, CLIENT, 1_000, log);
    expect(work).toEqual({
      kind: 'sessions',
      sessions: [
        { sessionId: 'a', status: 'processing', backgroundJobs: 0 },
        { sessionId: 'c', status: 'done', backgroundJobs: 2 },
        { sessionId: 'd', status: 'needs-action', backgroundJobs: 0 },
      ],
    });
    expect(close).toHaveBeenCalled();
  });

  it('is unknown when the daemon cannot be reached or will not list its sessions', async () => {
    await expect(
      queryRunningWork(async () => Promise.reject(new Error('ssh failed')), CLIENT, 1_000, log)
    ).resolves.toEqual({ kind: 'unknown' });
    const refusing = transport({
      'host/initialize': initialize,
      'session/statuses': () => {
        throw new Error('not signed in');
      },
    });
    await expect(queryRunningWork(async () => refusing.link, CLIENT, 1_000, log)).resolves.toEqual({ kind: 'unknown' });
    expect(refusing.close).toHaveBeenCalled();
  });
});
