import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostConnectError, type HostConnectFailureKind } from '@shared/hostProtocol';
import { ACCOUNT, FakeHost } from '../__fixtures__/fakeHost';
import { ConnectionManager } from '../ConnectionManager';
import { HostNeedsUserError } from '../handshake';
import type { HostLinkTuning } from '../HostLink';
import { SshHostDirectory } from './SshHostDirectory';
import type { SshHostRecord, SshHostsFileContents } from './sshHostsFile';
import type { ManualSshTarget, SshHostRoute } from '@shared/sshTarget';

const CLIENT = { clientId: 'client-1', clientName: 'Desktop', clientVersion: '1.0.0' };
const TUNING: Partial<HostLinkTuning> = { backoff: { baseMs: 1_000, capMs: 8_000 }, offlineAfterAttempts: 3 };
const NOW = 1_700_000_000_000;

const routesOf = (...aliases: string[]): SshHostRoute[] => aliases.map(alias => ({ source: 'sshConfigAlias', alias }));

const settle = () => vi.advanceTimersByTimeAsync(0);

const record = (overrides: Partial<SshHostRecord>): SshHostRecord => ({
  id: 'h1',
  reportedHostId: null,
  routes: routesOf('devbox'),
  enabled: true,
  lastSeenAt: null,
  installConsent: false,
  ...overrides,
});

const machine = (hostId: string): FakeHost => {
  const host = new FakeHost();
  host.hostId = hostId;
  return host;
};

function setUp(
  options: {
    records?: SshHostRecord[];
    config?: string[];
    prepareConnection?: (id: string, alias: string) => Promise<void>;
  } = {}
) {
  /** Which machine each alias reaches; an alias missing here fails as ssh would. */
  const routes = new Map<string, FakeHost | HostConnectFailureKind>();
  const opened: string[] = [];
  let saved: SshHostsFileContents = { version: 1, hosts: options.records ?? [] };
  const writes: SshHostsFileContents[] = [];
  const onForget = vi.fn(async (_id: string, _mergedInto: string | null) => undefined);
  const manager = new ConnectionManager({
    client: CLIENT,
    account: { current: () => ACCOUNT, onChanged: () => () => undefined },
    tuning: TUNING,
    random: () => 0,
    now: () => NOW,
  });
  let nextId = 1;
  const directory = new SshHostDirectory({
    manager,
    store: {
      load: async () => saved,
      update: async patch => {
        saved = { ...saved, ...patch };
        writes.push(saved);
        return saved;
      },
    },
    openTransport: async alias => {
      opened.push(alias);
      const route = routes.get(alias);
      if (route instanceof FakeHost) return route.connector.connect();
      throw new HostConnectError({ kind: route ?? 'sshFailed', detail: `ssh: ${alias}: no route`, stderrTail: '' });
    },
    listConfigHosts: async () => ({ aliases: options.config ?? ['devbox', 'devbox-vpn', 'other'], problems: [] }),
    prepareConnection: options.prepareConnection,
    onForget,
    now: () => NOW,
    newId: () => `new-${nextId++}`,
  });
  const state = (id: string) => manager.list().find(entry => entry.hostId === id)?.state;
  return { manager, directory, routes, opened, writes, saved: () => saved, state, onForget };
}

describe('SshHostDirectory', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('adds an alias from ~/.ssh/config, connects, and records the id the host reports', async () => {
    const { directory, routes, manager, saved, state } = setUp();
    routes.set('devbox', machine('machine-a'));
    await directory.load();

    const added = await directory.add('devbox');
    await settle();

    expect(added).toMatchObject({ id: 'new-1', routes: routesOf('devbox'), enabled: true, installConsent: false });
    expect(manager.list()).toEqual([expect.objectContaining({ hostId: 'new-1', label: 'devbox', kind: 'remote' })]);
    expect(state('new-1')).toMatchObject({ status: 'connected' });
    expect(saved().hosts).toEqual([
      expect.objectContaining({ id: 'new-1', reportedHostId: 'machine-a', lastSeenAt: NOW }),
    ]);
  });

  it('adds only aliases the config names, and an alias already known returns its host', async () => {
    const { directory, routes } = setUp();
    routes.set('devbox', machine('machine-a'));
    await directory.load();

    await expect(directory.add('not-in-config')).rejects.toThrow('not a host in ~/.ssh/config');
    const first = await directory.add('devbox');
    expect(await directory.add('devbox')).toEqual(first);
    expect(await directory.aliasEntries()).toEqual([
      { alias: 'devbox', hostId: first.id },
      { alias: 'devbox-vpn', hostId: null },
      { alias: 'other', hostId: null },
    ]);
  });

  it('a host that is not installed shows as needsInstall', async () => {
    const { directory, routes, state } = setUp();
    routes.set('devbox', 'notInstalled');
    await directory.load();
    await directory.add('devbox');
    await settle();
    expect(state('new-1')).toEqual({ status: 'needsInstall' });
  });

  it('merges a second alias that reaches a known machine into that host as another route', async () => {
    const { directory, routes, manager, saved, state, onForget } = setUp();
    const shared = machine('machine-a');
    routes.set('devbox', shared);
    routes.set('devbox-vpn', shared);
    await directory.load();
    await directory.add('devbox');
    await settle();

    await directory.add('devbox-vpn');
    await settle();

    expect(manager.list().map(entry => entry.hostId)).toEqual(['new-1']);
    expect(state('new-1')).toMatchObject({ status: 'connected' });
    expect(saved().hosts).toEqual([
      expect.objectContaining({ id: 'new-1', reportedHostId: 'machine-a', routes: routesOf('devbox', 'devbox-vpn') }),
    ]);
    // The connection that found the duplicate was refused, so only the original host's stay open.
    expect(shared.open).toHaveLength(1);
    // Keys trusted for the merged host now belong to the host it joined.
    expect(onForget).toHaveBeenCalledWith('new-2', 'new-1');
  });

  it('moves an alias that now reaches another machine, and the host carries on over its other route', async () => {
    const { directory, routes, manager, saved, state } = setUp({
      records: [record({ reportedHostId: 'machine-a', routes: routesOf('devbox', 'devbox-vpn') })],
    });
    const replaced = machine('machine-b');
    const original = machine('machine-a');
    routes.set('devbox', replaced);
    routes.set('devbox-vpn', original);

    await directory.load();
    await settle();
    expect(state('h1')).toMatchObject({ status: 'reconnecting' });
    await vi.advanceTimersByTimeAsync(2_000);

    expect(state('h1')).toMatchObject({ status: 'connected', info: expect.objectContaining({ hostId: 'machine-a' }) });
    expect(state('new-1')).toMatchObject({
      status: 'connected',
      info: expect.objectContaining({ hostId: 'machine-b' }),
    });
    expect(manager.list().map(entry => entry.label)).toEqual(['devbox-vpn', 'devbox']);
    expect(saved().hosts).toEqual([
      expect.objectContaining({ id: 'h1', reportedHostId: 'machine-a', routes: routesOf('devbox-vpn') }),
      expect.objectContaining({ id: 'new-1', reportedHostId: 'machine-b', routes: routesOf('devbox') }),
    ]);
  });

  it('folds a host whose only alias now reaches a reinstalled machine into that machine, keeping consent', async () => {
    const { directory, routes, manager, saved, state, onForget } = setUp({
      records: [record({ reportedHostId: 'machine-a', installConsent: true })],
    });
    routes.set('devbox', machine('machine-a-reinstalled'));

    await directory.load();
    await settle();

    expect(manager.list().map(entry => [entry.hostId, entry.label])).toEqual([['new-1', 'devbox']]);
    expect(state('new-1')).toMatchObject({ status: 'connected' });
    expect(saved().hosts).toEqual([
      expect.objectContaining({
        id: 'new-1',
        reportedHostId: 'machine-a-reinstalled',
        routes: routesOf('devbox'),
        installConsent: true,
      }),
    ]);
    // The old machine's host keys are forgotten, not handed to the reinstalled one.
    expect(onForget).toHaveBeenCalledWith('h1', null);
  });

  it('re-adding the alias of a disconnected host connects it again', async () => {
    const { directory, routes, saved, state } = setUp({
      records: [record({ enabled: false, reportedHostId: 'machine-a' })],
    });
    routes.set('devbox', machine('machine-a'));
    await directory.load();

    await directory.add('devbox');
    await settle();

    expect(state('h1')).toMatchObject({ status: 'connected' });
    expect(saved().hosts[0]).toMatchObject({ enabled: true });
  });

  it('tries the next route after one fails', async () => {
    const { directory, routes, opened, state } = setUp({
      records: [record({ reportedHostId: 'machine-a', routes: routesOf('devbox', 'devbox-vpn') })],
    });
    routes.set('devbox-vpn', machine('machine-a'));

    await directory.load();
    await settle();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(opened).toEqual(['devbox', 'devbox-vpn']);
    expect(state('h1')).toMatchObject({ status: 'connected' });
  });

  it('saves connect, disconnect and remove, and starts a disabled host offline at its last-seen time', async () => {
    const { directory, routes, manager, saved, state } = setUp({
      records: [record({ enabled: false, reportedHostId: 'machine-a', lastSeenAt: 42 })],
    });
    routes.set('devbox', machine('machine-a'));
    await directory.load();
    expect(state('h1')).toEqual({ status: 'offline', reason: 'disconnected', lastSeenAt: 42 });

    manager.connect('h1');
    await settle();
    expect(state('h1')).toMatchObject({ status: 'connected' });
    expect(saved().hosts[0]).toMatchObject({ enabled: true, lastSeenAt: NOW });

    manager.disconnect('h1');
    await settle();
    expect(saved().hosts[0]).toMatchObject({ enabled: false });

    manager.remove('h1');
    await settle();
    expect(saved().hosts).toEqual([]);
    expect(manager.list()).toEqual([]);
  });

  describe('a host added by name', () => {
    const target: ManualSshTarget = { host: 'example-host', user: 'dev', port: 2222 };
    const manual: SshHostRoute = { source: 'manual', target };

    it('connects through its own destination, named as typed, with the same record an alias gets', async () => {
      const { directory, routes, manager, opened, saved, state } = setUp();
      routes.set('ssh://dev@example-host:2222', machine('machine-a'));
      await directory.load();

      const added = await directory.addManual(target);
      await settle();

      expect(added).toMatchObject({ id: 'new-1', routes: [manual], enabled: true, installConsent: false });
      expect(opened).toEqual(['ssh://dev@example-host:2222']);
      expect(manager.list()).toEqual([
        expect.objectContaining({ hostId: 'new-1', label: 'dev@example-host:2222', kind: 'remote' }),
      ]);
      expect(state('new-1')).toMatchObject({ status: 'connected' });
      expect(saved().hosts).toEqual([
        expect.objectContaining({ id: 'new-1', routes: [manual], reportedHostId: 'machine-a' }),
      ]);
      expect(directory.routeEntries()).toEqual([{ hostId: 'new-1', route: manual }]);
      expect(directory.installTarget('new-1')).toEqual({
        alias: 'ssh://dev@example-host:2222',
        installConsent: false,
        enabled: true,
      });
    });

    it('runs `prepare` with the new id before the host is saved or connects, and saves nothing if it throws', async () => {
      const { directory, routes, manager, opened, saved, writes } = setUp();
      routes.set('ssh://dev@example-host:2222', machine('machine-a'));
      await directory.load();
      const seen: unknown[] = [];
      const prepare = vi.fn(async (id: string) => {
        seen.push([id, manager.list().length, opened.length, writes.length]);
      });
      await directory.addManual(target, prepare);
      expect(seen).toEqual([['new-1', 0, 0, 0]]);

      const failing = setUp();
      await failing.directory.load();
      await expect(
        failing.directory.addManual(target, async () => {
          throw new Error('disk full');
        })
      ).rejects.toThrow('disk full');
      expect(failing.manager.list()).toEqual([]);
      expect(failing.saved().hosts).toEqual([]);
      expect(saved().hosts).toHaveLength(1);
    });

    it('moves what `prepare` kept to the host another add of the same target saved meanwhile', async () => {
      const { directory, routes, manager, onForget } = setUp();
      routes.set('ssh://dev@example-host:2222', machine('machine-a'));
      await directory.load();
      let release: (() => void) | null = null;
      const slow = directory.addManual(target, () => new Promise<void>(resolve => (release = resolve)));
      await vi.waitFor(() => expect(release).not.toBeNull());
      await directory.addManual(target);
      release!();
      expect(await slow).toMatchObject({ id: 'new-2' });
      expect(onForget).toHaveBeenCalledWith('new-1', 'new-2');
      expect(manager.list()).toHaveLength(1);
    });

    it('adding the same target again returns the host instead of a second row', async () => {
      const { directory, routes, manager } = setUp();
      routes.set('ssh://dev@example-host:2222', machine('machine-a'));
      await directory.load();
      await directory.addManual(target);
      await settle();

      expect(await directory.addManual({ ...target })).toMatchObject({ id: 'new-1' });
      expect(directory.hostWithRoute(manual)).toBe('new-1');
      expect(directory.hostWithRoute({ source: 'manual', target: { ...target, port: 22 } })).toBeNull();
      expect(manager.list()).toHaveLength(1);
    });

    it('joins an alias host that reaches the same machine, as another route', async () => {
      const { directory, routes, manager, saved } = setUp();
      const shared = machine('machine-a');
      routes.set('devbox', shared);
      routes.set('ssh://dev@example-host:2222', shared);
      await directory.load();
      await directory.add('devbox');
      await settle();

      await directory.addManual(target);
      await settle();

      expect(manager.list().map(entry => entry.hostId)).toEqual(['new-1']);
      expect(saved().hosts).toEqual([
        expect.objectContaining({ id: 'new-1', routes: [...routesOf('devbox'), manual] }),
      ]);
    });

    it('is forgotten when removed', async () => {
      const { directory, routes, manager, saved, onForget } = setUp();
      routes.set('ssh://dev@example-host:2222', machine('machine-a'));
      await directory.load();
      await directory.addManual(target);
      await settle();

      manager.remove('new-1');
      await settle();

      expect(saved().hosts).toEqual([]);
      expect(manager.list()).toEqual([]);
      expect(directory.hostWithRoute(manual)).toBeNull();
      expect(directory.routeEntries()).toEqual([]);
      expect(onForget).toHaveBeenCalledWith('new-1', null);
    });
  });

  it('prepares each connection first, and a refusal is what the connection reports', async () => {
    const prepared: string[] = [];
    const { directory, routes, opened, state } = setUp({
      records: [record({ reportedHostId: 'machine-a' })],
      prepareConnection: async (id, alias) => {
        prepared.push(`${id}:${alias}`);
        throw new HostNeedsUserError({ status: 'needsUpdate', required: false });
      },
    });
    routes.set('devbox', machine('machine-a'));

    await directory.load();
    await settle();

    expect(prepared).toEqual(['h1:devbox']);
    expect(opened).toEqual([]);
    expect(state('h1')).toEqual({ status: 'needsUpdate', required: false });
  });

  it('names the alias the next connection goes through as the install target', async () => {
    const { directory } = setUp({
      records: [
        record({ routes: routesOf('devbox', 'devbox-vpn'), installConsent: true, enabled: false }),
        record({ id: 'h2', routes: routesOf() }),
      ],
    });
    await directory.load();
    expect(directory.installTarget('h1')).toEqual({ alias: 'devbox', installConsent: true, enabled: false });
    expect(directory.installTarget('h2')).toBeNull();
    expect(directory.installTarget('missing')).toBeNull();
  });

  it('shows install consent on the host entry and announces a change', async () => {
    const { directory, manager } = setUp({ records: [record({ enabled: false })] });
    await directory.load();
    const lists: Array<boolean | undefined> = [];
    manager.onStateChanged(entries => lists.push(entries[0]?.installConsent));
    expect(manager.list()[0].installConsent).toBe(false);
    await directory.setInstallConsent('h1', true);
    expect(manager.list()[0].installConsent).toBe(true);
    expect(lists).toContain(true);
  });

  it('records install consent', async () => {
    const { directory, saved } = setUp({ records: [record({ enabled: false })] });
    await directory.load();
    await directory.setInstallConsent('h1', true);
    expect(saved().hosts[0]).toMatchObject({ installConsent: true });
    await expect(directory.setInstallConsent('missing', true)).rejects.toThrow('No SSH host missing');
  });
});
