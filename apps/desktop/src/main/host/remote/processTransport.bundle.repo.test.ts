import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HOST_PROTOCOL_VERSION,
  hostMethods,
  type EventCursor,
  type HostCloseReason,
  type HostNotification,
} from '@shared/hostProtocol';
import {
  buildHostBundle,
  E2E_USER_EMAIL,
  E2E_USER_ID,
  seedSignedInVault,
  startFakeApi,
} from '../../../host/headless/__fixtures__/builtHost';
import type { ManualHostAddState } from '@shared/hostConnection';
import { ConnectionManager } from '../ConnectionManager';
import { HostInstaller } from './install/HostInstaller';
import { installBlocker } from './install/hostProbe';
import { ManualHostAdder } from './ManualHostAdder';
import { createProcessTransport, type ProcessSpec, type ProcessTransport } from './processTransport';
import { SshHostDirectory } from './SshHostDirectory';
import type { SshHostsFileContents } from './sshHostsFile';

/**
 * The SSH path without ssh: the process transport runs the BUILT `b4m-host connect` directly, as
 * ssh would run it on the remote machine, against a fake Bike4Mind API (see builtHost.ts).
 */

const describePosix = process.platform === 'win32' ? describe.skip : describe;

async function until(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

describePosix('the process transport against the built b4m-host', () => {
  const api = startFakeApi();
  let root = '';
  let bin = '';
  let dataDirectory = '';
  let apiUrl = '';
  const transports: ProcessTransport[] = [];

  /** `node b4m-host.cjs connect`, which is what `ssh <alias> b4m-host connect` runs on the far side. */
  const connectSpec = (): ProcessSpec => ({
    command: process.execPath,
    args: [bin, 'connect', '--data-dir', dataDirectory],
    // Keeps the host off this machine's session bus, so it uses 0600 files as on an SSH host.
    env: { PATH: process.env.PATH ?? '', HOME: root, TMPDIR: root, DBUS_SESSION_BUS_ADDRESS: 'disabled:' },
    cwd: root,
    label: 'loopback',
  });

  const open = async () => {
    const transport = await createProcessTransport(connectSpec());
    transports.push(transport);
    const notifications: HostNotification[] = [];
    transport.onNotification(notification => notifications.push(notification));
    const events = (sessionId: string) =>
      notifications
        .filter(notification => notification.method === 'session/event')
        .map(notification => notification.params as { sessionId: string; seq: number; event: { type: string } })
        .filter(params => params.sessionId === sessionId);
    return { transport, events };
  };

  const initialize = async (transport: ProcessTransport) =>
    hostMethods['host/initialize'].result.parse(
      await transport.request('host/initialize', {
        clientId: 'e2e',
        clientName: 'process transport e2e',
        clientVersion: '1',
        protocol: HOST_PROTOCOL_VERSION,
      })
    );

  beforeAll(async () => {
    apiUrl = await api.listen();
    root = await mkdtemp('/tmp/b4mh-pt-');
    dataDirectory = join(root, 'host');
    bin = await buildHostBundle(join(root, 'bin'), apiUrl);
    await seedSignedInVault(dataDirectory, apiUrl);
  }, 180_000);

  afterAll(async () => {
    for (const transport of transports) transport.close();
    if (bin.endsWith('.cjs')) {
      const { spawnSync } = await import('node:child_process');
      spawnSync(process.execPath, [bin, 'stop', '--data-dir', dataDirectory], {
        env: connectSpec().env,
        timeout: 30_000,
      });
    }
    await new Promise<void>(resolve => api.server.close(() => resolve()));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('runs a turn, and resumes it from the cursor after the child is killed', async () => {
    const first = await open();
    const hello = await initialize(first.transport);
    expect(hello.account).toEqual({ userId: E2E_USER_ID, email: E2E_USER_EMAIL, environmentUrl: apiUrl });

    const created = (await first.transport.request('session/create')) as { ok: boolean; session?: { id: string } };
    expect(created.ok).toBe(true);
    const sessionId = created.session?.id ?? '';
    const { cursor } = (await first.transport.request('session/subscribe', { sessionId })) as { cursor: EventCursor };
    expect(await first.transport.request('turn/send', { sessionId, text: 'Say hello' })).toMatchObject({ ok: true });
    await until(() => first.events(sessionId).some(event => event.event.type === 'delta'), 'the first delta');

    // The child dies mid-turn, as a dropped ssh would: the transport reports the host's side ending.
    const closed = new Promise<HostCloseReason>(resolve => first.transport.onClose(resolve));
    process.kill(first.transport.pid ?? 0, 'SIGKILL');
    // Sent after the kill, so the child cannot answer it; the transport sees the exit only on a later tick.
    const pending = first.transport.request('host/info').catch((error: unknown) => error);
    expect(await closed).toMatchObject({ initiator: 'host', failure: { kind: 'lost' } });
    expect(await pending).toMatchObject({ failure: { kind: 'lost' } });
    const seen = first.events(sessionId);

    api.releaseTurn();
    const second = await open();
    expect((await initialize(second.transport)).hostId).toBe(hello.hostId);
    const last = seen[seen.length - 1];
    await second.transport.request('session/subscribe', { sessionId, after: { epoch: cursor.epoch, seq: last.seq } });
    await until(() => second.events(sessionId).some(event => event.event.type === 'done'), 'the end of the turn');

    const seqs = [...seen, ...second.events(sessionId)].map(event => event.seq);
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, index) => seqs[0] + index));
    expect(api.unexpected).toEqual([]);
  }, 120_000);

  it('connects a saved host through the directory and records the id the host reports', async () => {
    let saved: SshHostsFileContents = {
      version: 1,
      hosts: [
        {
          id: 'loopback',
          reportedHostId: null,
          routes: [{ source: 'sshConfigAlias', alias: 'loopback' }],
          enabled: true,
          lastSeenAt: null,
          installConsent: false,
        },
      ],
    };
    const manager = new ConnectionManager({
      client: { clientId: 'e2e', clientName: 'Desktop e2e', clientVersion: '1' },
      account: { current: () => ({ userId: E2E_USER_ID, environmentUrl: apiUrl }), onChanged: () => () => undefined },
    });
    const directory = new SshHostDirectory({
      manager,
      store: {
        load: async () => saved,
        update: async patch => {
          saved = { ...saved, ...patch };
          return saved;
        },
      },
      openTransport: async () => {
        const transport = await createProcessTransport(connectSpec());
        transports.push(transport);
        return transport;
      },
      listConfigHosts: async () => ({ aliases: ['loopback'], problems: [] }),
    });
    try {
      await directory.load();
      await until(() => manager.list()[0]?.state.status === 'connected', 'the host to connect');
      expect(saved.hosts[0].reportedHostId).toEqual(expect.any(String));
      expect(saved.hosts[0].lastSeenAt).toEqual(expect.any(Number));
    } finally {
      directory.dispose();
      manager.dispose();
    }
  }, 60_000);

  it('adds a machine typed by name: tests it with the real probe, saves it, and connects it like an alias host', async () => {
    let saved: SshHostsFileContents = { version: 1, hosts: [] };
    const opened: string[] = [];
    const probed: string[] = [];
    const manager = new ConnectionManager({
      client: { clientId: 'e2e', clientName: 'Desktop e2e', clientVersion: '1' },
      account: { current: () => ({ userId: E2E_USER_ID, environmentUrl: apiUrl }), onChanged: () => () => undefined },
    });
    const directory = new SshHostDirectory({
      manager,
      store: {
        load: async () => saved,
        update: async patch => {
          saved = { ...saved, ...patch };
          return saved;
        },
      },
      openTransport: async destination => {
        opened.push(destination);
        const transport = await createProcessTransport(connectSpec());
        transports.push(transport);
        return transport;
      },
      listConfigHosts: async () => ({ aliases: ['loopback'], problems: [] }),
    });
    // The installer's real probe script, run with `sh -s` on this machine in place of `ssh <destination> -- sh -s`.
    const installer = new HostInstaller({
      scriptSpec: async destination => {
        probed.push(destination);
        return {
          command: '/bin/sh',
          args: ['-s'],
          env: { HOME: root, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, SHELL: '/bin/sh' },
          label: destination,
        };
      },
      // Adding a machine only probes it; nothing is installed.
      runtime: { ensure: () => Promise.reject(new Error('adding a host installs nothing')) },
    });
    const states: ManualHostAddState[] = [];
    const adder = new ManualHostAdder({
      directory,
      configAliases: async () => ['loopback'],
      describe: async destination =>
        destination === 'loopback'
          ? { alias: 'loopback', hostname: '127.0.0.1', user: 'dev', port: 22 }
          : { alias: destination, hostname: 'example-host', user: 'dev', port: 2222 },
      probe: (destination, options) => installer.probe(destination, options),
      blocker: installBlocker,
      // The shell here has no host keys; the host key steps are covered in ManualHostAdder.test.ts.
      hostKeyCapture: { capture: () => Promise.reject(new Error('no host key step here')) },
      probeWithKey: () => Promise.reject(new Error('no host key step here')),
      recordHostKey: () => Promise.reject(new Error('no host key step here')),
      onChange: state => states.push(state),
      log: () => undefined,
    });
    try {
      await directory.load();
      await adder.add('ssh://dev@example-host:2222');
      await until(() => adder.snapshot().status !== 'testing', 'the test to finish');
      expect(adder.snapshot()).toMatchObject({ status: 'added', existing: false });
      expect(states.map(state => state.status)).toEqual(['testing', 'added']);
      await until(() => manager.list()[0]?.state.status === 'connected', 'the typed host to connect');

      // One destination, the canonical one, for the probe and the connection alike.
      expect(probed).toEqual(['ssh://dev@example-host:2222']);
      expect(opened).toEqual(['ssh://dev@example-host:2222']);
      expect(manager.list()[0].label).toBe('dev@example-host:2222');
      expect(saved.hosts).toHaveLength(1);
      expect(saved.hosts[0].routes).toEqual([
        { source: 'manual', target: { host: 'example-host', user: 'dev', port: 2222 } },
      ]);
      expect(saved.hosts[0].reportedHostId).toEqual(expect.any(String));
    } finally {
      directory.dispose();
      manager.dispose();
    }
  }, 60_000);
});
