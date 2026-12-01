import { truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HOST_PROTOCOL_VERSION, HostConnectError, hostMethods, type HostTransport } from '@shared/hostProtocol';
import { LOCAL_HOST_ID } from '../ConnectionManager';
import {
  buildHostBundle,
  E2E_USER_EMAIL,
  E2E_USER_ID,
  seedSignedInVault,
  startFakeApi,
} from '../../../host/headless/__fixtures__/builtHost';
import { localHostFixture, type LocalHostFixture } from './__fixtures__/localHost';
import { readCurrentPointer } from './currentPointer';
import { createLocalDaemonHost, type LocalDaemonHost } from './localDaemon';
import { LocalInstaller } from './LocalInstaller';

/*
 * This computer's host end to end, with nothing standing in: the BUILT host program packed as
 * packaging packs it, the real Node binary as the shipped runtime, a real install, and a real
 * daemon answering `host/initialize` over the process transport. Prints the install and connect
 * timings it measures.
 */

const describePosix = process.platform === 'win32' ? describe.skip : describe;
const VERSION = '9.0.0';

describePosix('the local daemon against the built b4m-host', () => {
  const api = startFakeApi();
  let apiUrl = '';
  let fixture: LocalHostFixture;
  let env: NodeJS.ProcessEnv;
  const transports: HostTransport[] = [];

  const localHost = (reconnect: () => void = () => undefined): LocalDaemonHost =>
    createLocalDaemonHost({
      root: fixture.root,
      runtimeDirectory: fixture.runtimeDirectory,
      version: VERSION,
      artifact: () => fixture.artifact(VERSION, { sourceDir: join(fixture.base, 'build') }),
      client: { clientId: 'e2e', clientName: 'local daemon e2e', clientVersion: VERSION },
      reconnect,
      onProgress: () => undefined,
      log: () => undefined,
      env,
    });

  /** prepare + connect + host/initialize, as ConnectionManager runs them; resolves with the handshake and its ms. */
  const connect = async (host: LocalDaemonHost) => {
    const started = performance.now();
    await host.connector.prepare?.();
    const transport = await host.connector.connect();
    transports.push(transport);
    const hello = hostMethods['host/initialize'].result.parse(
      await transport.request('host/initialize', {
        clientId: 'e2e',
        clientName: 'local daemon e2e',
        clientVersion: VERSION,
        protocol: HOST_PROTOCOL_VERSION,
      })
    );
    return { hello, ms: Math.round(performance.now() - started) };
  };

  const stop = () =>
    new LocalInstaller({ root: fixture.root, runtimeDirectory: fixture.runtimeDirectory }).stopDaemon('e2e');

  beforeAll(async () => {
    apiUrl = await api.listen();
    fixture = await localHostFixture({ realRuntime: true });
    env = { PATH: process.env.PATH ?? '', HOME: fixture.base, TMPDIR: fixture.base };
    const previous = process.env.B4M_HOST_VERSION;
    process.env.B4M_HOST_VERSION = VERSION;
    try {
      await buildHostBundle(join(fixture.base, 'build'), apiUrl);
    } finally {
      if (previous === undefined) delete process.env.B4M_HOST_VERSION;
      else process.env.B4M_HOST_VERSION = previous;
    }
  }, 180_000);

  afterAll(async () => {
    for (const transport of transports) transport.close();
    if (fixture) {
      await stop().catch(() => undefined);
      await fixture.dispose();
    }
    await new Promise<void>(resolve => api.server.close(() => resolve()));
  });

  it('installs from the shipped resources and connects to the daemon it starts', async () => {
    // The vault is the host's sign-in; seeded first, as a signed-in Desktop's host has it.
    await seedSignedInVault(fixture.root, apiUrl);
    const first = await connect(localHost());
    expect(first.hello.hostVersion).toBe(VERSION);
    expect(first.hello.account).toEqual({ userId: E2E_USER_ID, email: E2E_USER_EMAIL, environmentUrl: apiUrl });
    const read = await readCurrentPointer(join(fixture.root, 'current.json'));
    expect(read).toMatchObject({ state: 'present', pointer: { version: VERSION } });

    for (const transport of transports.splice(0)) transport.close();
    await stop();
    const installed = await connect(localHost());
    expect(installed.hello.hostId).toBe(first.hello.hostId);

    const running = await connect(localHost());
    expect(running.hello.hostId).toBe(first.hello.hostId);

    console.log(
      `[local daemon timings] first install + daemon start + handshake: ${first.ms} ms; ` +
        `installed, daemon stopped: ${installed.ms} ms; installed, daemon running: ${running.ms} ms`
    );
  }, 120_000);

  it.each([
    ['a truncated entry script', join('versions', VERSION, 'b4m-host.cjs')],
    ['a truncated runtime', join('versions', VERSION, 'runtime', 'node')],
  ])(
    'repairs %s after the first failed connection and connects again',
    async (_damage, file) => {
      for (const transport of transports.splice(0)) transport.close();
      await stop().catch(() => undefined);
      await truncate(join(fixture.root, file), 64);
      let reconnected: () => void = () => undefined;
      const reconnect = new Promise<void>(resolve => {
        reconnected = resolve;
      });
      const host = localHost(() => reconnected());

      await expect(connect(host)).rejects.toBeInstanceOf(HostConnectError);
      host.observe([
        {
          hostId: LOCAL_HOST_ID,
          label: 'This computer',
          kind: 'local',
          state: { status: 'reconnecting', attempt: 1, nextRetryAt: 0 },
        },
      ]);
      await reconnect;
      const repaired = await connect(host);
      expect(repaired.hello.hostVersion).toBe(VERSION);
    },
    120_000
  );
});
