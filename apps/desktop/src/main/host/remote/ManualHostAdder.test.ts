import { describe, expect, it, vi } from 'vitest';
import type { HostInstallFailure, ManualHostAddState, SshAliasDescription } from '@shared/hostConnection';
import { classifySshFailure, SSH_FAILURE_TITLE, type SshFailureReason } from '@shared/sshFailure';
import type { ManualSshTarget, SshHostRoute } from '@shared/sshTarget';
import { sha256Fingerprint, type CapturedHostKey, type HostKeyCapture } from './hostKeys/hostKeyCapture';
import { HostKeyUnavailableError } from './hostKeys/hostKeyInspector';
import { HostInstallError, HostInstaller } from './install/HostInstaller';
import { installBlocker, type RemoteHostProbe } from './install/hostProbe';
import { ManualHostAdder, ManualHostInputError, type ManualHostAdderOptions } from './ManualHostAdder';
import type { PrepareHost } from './SshHostDirectory';

const PROBE: RemoteHostProbe = {
  os: 'Linux',
  arch: 'x86_64',
  tools: { tar: true, gzip: true, sha: 'sha256sum' },
  libc: 'glibc',
  freeKb: 1024 * 1024,
  runtimes: [],
  launcherNode: { kind: 'absent' },
  installedVersions: [],
  launcher: { state: 'absent' },
  daemon: { state: 'none' },
};

/** Adding a host only probes it, so no runtime is ever asked for. */
const UNUSED_RUNTIME = {
  ensure: async () => {
    throw new Error('Adding a host installs nothing');
  },
};

const TARGET: ManualSshTarget = { host: 'example-host', user: 'dev', port: 2222 };
const MANUAL: SshHostRoute = { source: 'manual', target: TARGET };

type Saved = { id: string; routes: SshHostRoute[] };

function setUp(overrides: Partial<ManualHostAdderOptions> & { saved?: Saved[]; aliases?: string[] } = {}) {
  const saved: Saved[] = overrides.saved ?? [];
  const states: ManualHostAddState[] = [];
  let nextId = 1;
  const same = (a: SshHostRoute, b: SshHostRoute) => JSON.stringify(a) === JSON.stringify(b);
  const directory = {
    add: vi.fn(async (alias: string, prepare?: PrepareHost) => {
      const route: SshHostRoute = { source: 'sshConfigAlias', alias };
      const known = saved.find(record => record.routes.some(candidate => same(candidate, route)));
      if (known) {
        await prepare?.(known.id);
        return known;
      }
      const record = { id: `new-${nextId++}`, routes: [route] };
      await prepare?.(record.id);
      saved.push(record);
      return record;
    }),
    addManual: vi.fn(async (target: ManualSshTarget, prepare?: PrepareHost) => {
      const route: SshHostRoute = { source: 'manual', target };
      const known = saved.find(record => record.routes.some(candidate => same(candidate, route)));
      if (known) {
        await prepare?.(known.id);
        return known;
      }
      const record = { id: `new-${nextId++}`, routes: [route] };
      await prepare?.(record.id);
      saved.push(record);
      return record;
    }),
    hostWithRoute: (route: SshHostRoute) =>
      saved.find(record => record.routes.some(candidate => same(candidate, route)))?.id ?? null,
    list: () => saved,
  };
  const probe = vi.fn(overrides.probe ?? (async () => PROBE));
  const fallbackCapture: HostKeyCapture = {
    capture: async () => {
      throw new HostKeyUnavailableError('notOffered', 'ssh did not report a host key to review.');
    },
  };
  const captureHostKey = vi.fn((destination: string, signal: AbortSignal) =>
    (overrides.hostKeyCapture ?? fallbackCapture).capture(destination, signal)
  );
  const probeWithKey = vi.fn(overrides.probeWithKey ?? (async () => PROBE));
  const recordHostKey = vi.fn(overrides.recordHostKey ?? (async () => undefined));
  const adder = new ManualHostAdder({
    directory,
    configAliases: async () => overrides.aliases ?? [],
    describe: overrides.describe ?? (async () => null),
    probe,
    blocker: overrides.blocker ?? installBlocker,
    hostKeyCapture: { capture: captureHostKey },
    probeWithKey,
    recordHostKey,
    onChange: state => states.push(state),
    log: () => undefined,
  });
  const settled = () => vi.waitFor(() => expect(adder.snapshot().status).not.toBe('testing'));
  return { adder, directory, probe, captureHostKey, probeWithKey, recordHostKey, states, saved, settled };
}

describe('ManualHostAdder', () => {
  it('parses the input again, tests the connection once, then saves the typed host', async () => {
    const { adder, directory, probe, captureHostKey, states, settled } = setUp();
    await adder.add('ssh://dev@Example-Host:2222/');
    expect(adder.snapshot()).toMatchObject({ status: 'testing', route: MANUAL });
    await settled();

    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe.mock.calls[0][0]).toBe('ssh://dev@example-host:2222');
    // A key ssh already accepts (the user's own known_hosts) never asks.
    expect(captureHostKey).not.toHaveBeenCalled();
    expect(directory.addManual).toHaveBeenCalledWith(TARGET, undefined);
    expect(states.map(state => state.status)).toEqual(['testing', 'added']);
    expect(adder.snapshot()).toEqual({
      revision: 2,
      status: 'added',
      input: 'ssh://dev@Example-Host:2222/',
      hostId: 'new-1',
      route: MANUAL,
      existing: false,
    });
  });

  it.each(['-oProxyCommand=touch /tmp/x', 'example-host;id', 'example host', 42, null])(
    'refuses %j before running anything',
    async input => {
      const { adder, probe, states } = setUp();
      await expect(adder.add(input)).rejects.toBeInstanceOf(ManualHostInputError);
      expect(probe).not.toHaveBeenCalled();
      expect(states).toEqual([]);
    }
  );

  it('refuses a second add while one is testing', async () => {
    const { adder } = setUp({ probe: () => new Promise<RemoteHostProbe>(() => undefined) });
    await adder.add('example-host');
    await expect(adder.add('other-host')).rejects.toThrow('Another machine is being added');
  });

  describe('identity', () => {
    it('a bare name equal to a config alias is that alias: tested and added through it', async () => {
      const { adder, directory, probe, settled } = setUp({ aliases: ['Devbox'] });
      await adder.add('devbox');
      await settled();
      expect(probe.mock.calls[0][0]).toBe('Devbox');
      expect(directory.add).toHaveBeenCalledWith('Devbox', undefined);
      expect(directory.addManual).not.toHaveBeenCalled();
      expect(adder.snapshot()).toMatchObject({ status: 'added', route: { source: 'sshConfigAlias', alias: 'Devbox' } });
    });

    it('a config alias that is already a host returns that host without testing again', async () => {
      const alias: SshHostRoute = { source: 'sshConfigAlias', alias: 'devbox' };
      const { adder, probe, settled } = setUp({ aliases: ['devbox'], saved: [{ id: 'h1', routes: [alias] }] });
      await adder.add('devbox');
      await settled();
      expect(probe).not.toHaveBeenCalled();
      expect(adder.snapshot()).toMatchObject({ status: 'added', hostId: 'h1', existing: true });
    });

    it('a user or port makes it a typed target even when the name is an alias', async () => {
      const { adder, directory, settled } = setUp({ aliases: ['example-host'] });
      await adder.add('dev@example-host:2222');
      await settled();
      expect(directory.addManual).toHaveBeenCalledWith(TARGET, undefined);
    });

    it('a target already saved returns its host without testing again', async () => {
      const { adder, probe, saved, settled } = setUp({ saved: [{ id: 'h1', routes: [MANUAL] }] });
      await adder.add('dev@EXAMPLE-HOST:2222');
      await settled();
      expect(probe).not.toHaveBeenCalled();
      expect(saved).toHaveLength(1);
      expect(adder.snapshot()).toMatchObject({ status: 'added', hostId: 'h1', existing: true });
    });

    it('a target that ssh -G resolves to a saved host is that host', async () => {
      const endpoint = (alias: string): SshAliasDescription => ({
        alias,
        hostname: 'Example-Host.lan',
        user: 'dev',
        port: 22,
      });
      const alias: SshHostRoute = { source: 'sshConfigAlias', alias: 'devbox' };
      const { adder, probe, saved, settled } = setUp({
        aliases: ['devbox'],
        saved: [{ id: 'h1', routes: [alias] }],
        describe: async destination => endpoint(destination),
      });
      await adder.add('dev@example-host.lan');
      await settled();
      expect(probe).not.toHaveBeenCalled();
      expect(saved).toHaveLength(1);
      expect(adder.snapshot()).toMatchObject({ status: 'added', hostId: 'h1', route: alias, existing: true });
    });

    it('the same address behind another ProxyJump is another machine', async () => {
      const { adder, directory, probe, settled } = setUp({
        aliases: ['devbox'],
        describe: async alias =>
          alias === 'devbox'
            ? { alias, hostname: 'example-host.lan', user: 'dev', port: 22, proxy: 'jump example-bastion' }
            : { alias, hostname: 'example-host.lan', user: 'dev', port: 22 },
      });
      await adder.add('dev@example-host.lan');
      await settled();
      expect(probe).toHaveBeenCalledTimes(1);
      expect(directory.add).not.toHaveBeenCalled();
      expect(directory.addManual).toHaveBeenCalledWith(
        { host: 'example-host.lan', user: 'dev', port: null },
        undefined
      );
    });

    it('stops resolving once cancelled', async () => {
      let release: () => void = () => undefined;
      const describe = vi.fn(async (alias: string): Promise<SshAliasDescription> => {
        if (alias !== 'dev@example-host') await new Promise<void>(resolve => (release = resolve));
        return { alias, hostname: alias, user: 'dev', port: 22 };
      });
      const { adder, probe } = setUp({ aliases: ['one', 'two', 'three'], describe });
      await adder.add('dev@example-host');
      await vi.waitFor(() => expect(describe).toHaveBeenCalledTimes(2));
      adder.cancel();
      release();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(describe).toHaveBeenCalledTimes(2);
      expect(probe).not.toHaveBeenCalled();
      expect(adder.snapshot().status).toBe('idle');
    });

    it('a target that resolves to an alias not added yet is added through that alias', async () => {
      const { adder, directory, settled } = setUp({
        aliases: ['devbox'],
        describe: async alias => ({ alias, hostname: 'example-host.lan', user: 'dev', port: 22 }),
      });
      await adder.add('dev@example-host.lan');
      await settled();
      expect(directory.add).toHaveBeenCalledWith('devbox', undefined);
      expect(directory.addManual).not.toHaveBeenCalled();
    });

    it('another port on the same name is another target', async () => {
      const { adder, directory, settled } = setUp({
        saved: [{ id: 'h1', routes: [MANUAL] }],
        describe: async alias => ({
          alias,
          hostname: 'example-host',
          user: 'dev',
          port: alias.endsWith(':2222') ? 2222 : 2200,
        }),
      });
      await adder.add('dev@example-host:2200');
      await settled();
      expect(directory.addManual).toHaveBeenCalledWith({ ...TARGET, port: 2200 }, undefined);
    });
  });

  describe('failures', () => {
    it('keeps the input and the probe failure, and saves nothing', async () => {
      const failure: HostInstallFailure = {
        kind: 'sshFailed',
        detail: 'no',
        stderrTail: 'Permission denied (publickey).',
      };
      const { adder, directory, settled } = setUp({
        probe: async () => {
          throw new HostInstallError(failure);
        },
      });
      await adder.add('dev@example-host:2222');
      await settled();
      expect(adder.snapshot()).toMatchObject({
        status: 'failed',
        input: 'dev@example-host:2222',
        failure,
        route: MANUAL,
      });
      expect(directory.addManual).not.toHaveBeenCalled();
    });

    it('refuses a machine whose Linux uses musl', async () => {
      const musl: RemoteHostProbe = { ...PROBE, libc: 'musl' };
      const { adder, directory, settled } = setUp({ probe: async () => musl });
      await adder.add('example-host');
      await settled();
      expect(adder.snapshot()).toMatchObject({ status: 'failed', failure: { kind: 'unsupportedLibc' } });
      expect(directory.addManual).not.toHaveBeenCalled();
    });
  });

  it('cancel stops the test, returns to idle, and a late answer changes nothing', async () => {
    let answer: (probe: RemoteHostProbe) => void = () => undefined;
    let signal: AbortSignal | undefined;
    const { adder, directory, states } = setUp({
      probe: (_destination, options) => {
        signal = options.signal;
        return new Promise<RemoteHostProbe>(resolve => {
          answer = resolve;
        });
      },
    });
    await adder.add('example-host');
    await vi.waitFor(() => expect(signal).toBeDefined());

    adder.cancel();
    expect(signal?.aborted).toBe(true);
    expect(adder.snapshot().status).toBe('idle');
    answer(PROBE);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(adder.snapshot().status).toBe('idle');
    expect(directory.addManual).not.toHaveBeenCalled();
    expect(states.map(state => state.status)).toEqual(['testing', 'idle']);
  });

  it('cancel once the host is being saved changes nothing: the add finishes and says so', async () => {
    let release: () => void = () => undefined;
    const { adder, directory } = setUp();
    directory.addManual.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => (release = resolve));
      return { id: 'h1', routes: [MANUAL] };
    });
    await adder.add('dev@example-host:2222');
    await vi.waitFor(() => expect(directory.addManual).toHaveBeenCalled());
    adder.cancel();
    expect(adder.snapshot().status).toBe('testing');
    release();
    await vi.waitFor(() => expect(adder.snapshot()).toMatchObject({ status: 'added', hostId: 'h1' }));
  });

  it('a window that subscribes after the test finished reads the real outcome', async () => {
    let answer: (probe: RemoteHostProbe) => void = () => undefined;
    const { adder, probe, settled } = setUp({
      probe: () =>
        new Promise<RemoteHostProbe>(resolve => {
          answer = resolve;
        }),
    });
    await adder.add('example-host');
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    // Settings closes here: nothing listens, and main carries on.
    const midTest = adder.snapshot();
    expect(midTest).toMatchObject({ status: 'testing', input: 'example-host' });
    answer(PROBE);
    await settled();
    // Settings opens again: the snapshot is newer than anything the closed window saw.
    expect(adder.snapshot()).toMatchObject({ status: 'added', hostId: 'new-1' });
    expect(adder.snapshot().revision).toBeGreaterThan(midTest.revision);
  });
});

/**
 * The same probe Desktop runs, through a fake `ssh` that writes what OpenSSH writes and exits 255,
 * so each failure kind is read from real process output the way the app reads it.
 */
describe('ManualHostAdder with the installer and a fake ssh', () => {
  const fakeSsh = (stderr: string, exitCode = 255, delayMs = 0) =>
    new HostInstaller({
      runtime: UNUSED_RUNTIME,
      scriptSpec: async () => ({
        command: process.execPath,
        args: [
          '-e',
          `setTimeout(() => { process.stderr.write(${JSON.stringify(stderr)}); process.exit(${exitCode}); }, ${delayMs});`,
        ],
        env: { PATH: process.env.PATH ?? '' },
        label: 'example-host',
      }),
    });

  it.each<[string, SshFailureReason]>([
    ['ssh: Could not resolve hostname example-host: Name or service not known\n', 'nameNotResolved'],
    ['ssh: connect to host example-host port 22: No route to host\n', 'unreachable'],
    ['ssh: connect to host example-host port 2222: Connection refused\n', 'refused'],
    ['ssh: connect to host example-host port 22: Operation timed out\n', 'timedOut'],
    [
      '@@@\n@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key for example-host has changed and you have requested strict checking.\nHost key verification failed.\n',
      'hostKeyChanged',
    ],
    ['dev@example-host: Permission denied (publickey).\n', 'authFailed'],
    ['dev@example-host: Permission denied (password).\n', 'passwordOnly'],
  ])('%j fails the add as %s', async (stderr, reason) => {
    const installer = fakeSsh(stderr);
    const { adder, settled } = setUp({ probe: (destination, options) => installer.probe(destination, options) });
    await adder.add('dev@example-host');
    await settled();
    const state = adder.snapshot();
    if (state.status !== 'failed') throw new Error(`expected a failure, got ${state.status}`);
    expect(state.failure.kind).toBe('sshFailed');
    expect(classifySshFailure(state.failure.stderrTail)).toBe(reason);
    expect(SSH_FAILURE_TITLE[reason]).not.toBe('');
  });

  describe('an unknown host key', () => {
    const UNKNOWN =
      'No ED25519 host key is known for [example-host]:2222 and you have requested strict checking.\nHost key verification failed.\n';
    // A published test key (not any machine's).
    const PUBLIC_KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
    const KEY: CapturedHostKey = {
      host: 'example-host',
      port: 2222,
      keyType: 'ssh-ed25519',
      fingerprint: sha256Fingerprint(PUBLIC_KEY),
      knownHostsLine: `[example-host]:2222 ssh-ed25519 ${PUBLIC_KEY}`,
    };
    const unknownKeyProbe = async (): Promise<RemoteHostProbe> => {
      throw new HostInstallError({ kind: 'sshFailed', detail: 'ssh exited with code 255', stderrTail: UNKNOWN });
    };

    async function paused(overrides: Partial<ManualHostAdderOptions> = {}) {
      const setup = setUp({ probe: unknownKeyProbe, hostKeyCapture: { capture: async () => KEY }, ...overrides });
      await setup.adder.add('dev@example-host:2222');
      await setup.settled();
      return setup;
    }

    it('pauses the add with the key the machine presents, and trusts or saves nothing yet', async () => {
      const { adder, directory, recordHostKey, probeWithKey } = await paused();
      expect(adder.snapshot()).toMatchObject({
        status: 'hostKeyConfirmation',
        input: 'dev@example-host:2222',
        route: MANUAL,
        hostKey: { host: 'example-host', port: 2222, keyType: 'ssh-ed25519', fingerprint: KEY.fingerprint },
      });
      expect(adder.snapshot()).not.toHaveProperty('hostKey.knownHostsLine');
      expect(recordHostKey).not.toHaveBeenCalled();
      expect(probeWithKey).not.toHaveBeenCalled();
      expect(directory.addManual).not.toHaveBeenCalled();
    });

    it('cancel at the question writes nothing', async () => {
      const { adder, directory, recordHostKey } = await paused();
      adder.cancel();
      expect(adder.snapshot().status).toBe('idle');
      expect(() => adder.confirmHostKey(KEY.fingerprint)).toThrow(ManualHostInputError);
      expect(recordHostKey).not.toHaveBeenCalled();
      expect(directory.addManual).not.toHaveBeenCalled();
    });

    it('trusting checks the machine presents exactly that key, then saves the host and records it', async () => {
      const { adder, directory, probeWithKey, recordHostKey, settled, states } = await paused();
      adder.confirmHostKey(KEY.fingerprint);
      expect(adder.snapshot().status).toBe('testing');
      await settled();
      expect(probeWithKey).toHaveBeenCalledWith('ssh://dev@example-host:2222', KEY, expect.any(AbortSignal));
      expect(directory.addManual).toHaveBeenCalledWith(TARGET, expect.any(Function));
      expect(recordHostKey).toHaveBeenCalledWith('new-1', KEY);
      expect(states.map(state => state.status)).toEqual(['testing', 'hostKeyConfirmation', 'testing', 'added']);
    });

    it('records the key before the host is saved, so a failed record saves nothing', async () => {
      const { adder, saved, settled } = await paused({
        recordHostKey: async () => {
          throw new Error('disk full');
        },
      });
      adder.confirmHostKey(KEY.fingerprint);
      await settled();
      expect(adder.snapshot()).toMatchObject({ status: 'failed', failure: { detail: 'disk full' } });
      expect(saved).toEqual([]);
    });

    it('cancel while the key is being recorded changes nothing: the add finishes and says so', async () => {
      let release: (() => void) | null = null;
      const { adder, saved, settled } = await paused({
        recordHostKey: () => new Promise<void>(resolve => (release = resolve)),
      });
      adder.confirmHostKey(KEY.fingerprint);
      await vi.waitFor(() => expect(release).not.toBeNull());
      adder.cancel();
      expect(adder.snapshot().status).toBe('testing');
      release!();
      await settled();
      expect(adder.snapshot().status).toBe('added');
      expect(saved).toHaveLength(1);
    });

    it('refuses to trust a fingerprint other than the one shown', async () => {
      const { adder, probeWithKey } = await paused();
      expect(() => adder.confirmHostKey(`SHA256:${'B'.repeat(43)}`)).toThrow(ManualHostInputError);
      expect(adder.snapshot().status).toBe('hostKeyConfirmation');
      expect(probeWithKey).not.toHaveBeenCalled();
    });

    it('fails, recording nothing, when the machine then presents another key', async () => {
      const changed = 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.\n';
      const { adder, directory, recordHostKey, settled } = await paused({
        probeWithKey: async () => {
          throw new HostInstallError({ kind: 'sshFailed', detail: 'ssh exited with code 255', stderrTail: changed });
        },
      });
      adder.confirmHostKey(KEY.fingerprint);
      await settled();
      const state = adder.snapshot();
      if (state.status !== 'failed') throw new Error(`expected a failure, got ${state.status}`);
      expect(state.failure).toMatchObject({
        kind: 'hostKeyMismatch',
        detail: expect.stringMatching(/nothing was trusted/),
      });
      expect(directory.addManual).not.toHaveBeenCalled();
      expect(recordHostKey).not.toHaveBeenCalled();
    });

    it("names this computer's ssh as too old when it cannot read the key", async () => {
      const { adder } = await paused({
        hostKeyCapture: {
          capture: async () => {
            throw new HostKeyUnavailableError('sshTooOld', 'too old', 'unsupported option "accept-new".');
          },
        },
      });
      expect(adder.snapshot()).toMatchObject({
        status: 'failed',
        failure: { kind: 'sshTooOldForHostKeys', stderrTail: 'unsupported option "accept-new".' },
      });
    });

    it('says so when the key cannot be read to show it', async () => {
      const { adder } = await paused({
        hostKeyCapture: {
          capture: async () => {
            throw new HostKeyUnavailableError('notOffered', 'ssh did not report a new host key to review.');
          },
        },
      });
      expect(adder.snapshot()).toMatchObject({
        status: 'failed',
        failure: { kind: 'hostKeyUnavailable', detail: 'ssh did not report a new host key to review.' },
      });
    });

    it('offers nothing from a capture whose line is not the key on show', async () => {
      const { adder, recordHostKey } = await paused({
        hostKeyCapture: {
          capture: async () => ({ ...KEY, fingerprint: `SHA256:${'B'.repeat(43)}` }),
        },
      });
      expect(adder.snapshot()).toMatchObject({
        status: 'failed',
        failure: { detail: expect.stringMatching(/does not match the fingerprint shown/) },
      });
      expect(recordHostKey).not.toHaveBeenCalled();
    });

    it('a new add replaces a question still open, trusting nothing', async () => {
      const { adder, recordHostKey, settled } = await paused({ probe: unknownKeyProbe });
      await adder.add('example-host');
      await settled();
      expect(() => adder.confirmHostKey(KEY.fingerprint)).not.toThrow();
      // The question now open is the new add's; the old one's key was never recorded.
      expect(recordHostKey).not.toHaveBeenCalled();
    });
  });

  it('cancel kills the ssh process it is waiting on', async () => {
    const installer = fakeSsh('', 0, 30_000);
    const run = vi.spyOn(installer, 'probe');
    const { adder } = setUp({ probe: (destination, options) => installer.probe(destination, options) });
    const started = Date.now();
    await adder.add('dev@example-host');
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    adder.cancel();
    await expect(run.mock.results[0].value).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(adder.snapshot().status).toBe('idle');
  });

  it('cancel before ssh has even started still stops it', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => (release = resolve));
    const installer = new HostInstaller({
      runtime: UNUSED_RUNTIME,
      scriptSpec: async () => {
        await gate;
        return {
          command: process.execPath,
          args: ['-e', 'setTimeout(() => process.exit(0), 30000);'],
          env: { PATH: process.env.PATH ?? '' },
          label: 'example-host',
        };
      },
    });
    const run = vi.spyOn(installer, 'probe');
    const { adder } = setUp({ probe: (destination, options) => installer.probe(destination, options) });
    const started = Date.now();
    await adder.add('dev@example-host');
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    adder.cancel();
    release();
    await expect(run.mock.results[0].value).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
