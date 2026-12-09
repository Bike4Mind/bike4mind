import { randomUUID } from 'node:crypto';
import type { HostConnectionStatus, HostEntry, SshAliasEntry, SshHostRouteEntry } from '@shared/hostConnection';
import { HostConnectError, hostMethods, type HostConnectFailure, type HostTransport } from '@shared/hostProtocol';
import {
  sameSshRoute,
  sshRouteDestination,
  sshRouteLabel,
  type ManualSshTarget,
  type SshHostRoute,
} from '@shared/sshTarget';
import type { ConnectionManager, HostConnector, HostUserAction } from '../ConnectionManager';
import type { SshConfigListing } from './sshConfig';
import { SSH_HOSTS_FILE_VERSION, type SshHostRecord, type SshHostStore } from './sshHostsFile';

/**
 * Runs with the id a host is about to be saved under, before it is saved or starts connecting
 * (or with the id of the host that already has the route); a throw leaves nothing saved.
 */
export type PrepareHost = (hostId: string) => Promise<void>;

export type SshHostDirectoryOptions = {
  manager: Pick<ConnectionManager, 'register' | 'unregister' | 'connect' | 'relabel' | 'refresh' | 'onStateChanged'>;
  store: SshHostStore;
  /**
   * Opens a protocol connection through one route's ssh destination (sshRouteDestination): in
   * Desktop, ssh running `b4m-host connect`.
   */
  openTransport(destination: string): Promise<HostTransport>;
  /**
   * The aliases of `~/.ssh/config`: an alias route can only be added for one of these (a typed
   * target goes through addManual).
   */
  listConfigHosts(): Promise<SshConfigListing>;
  /**
   * Runs before each connection through `destination` and may refuse it by rejecting, as the connector
   * would (in Desktop, HostProvisioner.beforeConnect). It is the connector's `prepare` step, so
   * the time it takes is not charged to the connect timeout.
   */
  prepareConnection?(id: string, destination: string): Promise<void>;
  /**
   * A host left the list: removed by the user (`mergedInto` null), or found to be the same
   * machine as `mergedInto`. What Desktop keeps per host (its trusted host keys) follows it.
   */
  onForget?(id: string, mergedInto: string | null): Promise<void>;
  now?: () => number;
  newId?: () => string;
  log?: (message: string) => void;
};

/** States in which a connection reached the host program. */
const SEEN_STATUSES: ReadonlySet<HostConnectionStatus> = new Set(['connected', 'needsSignIn', 'accountMismatch']);
/** How stale the saved lastSeenAt of a reachable host may get before it is written again, in ms. */
const LAST_SEEN_WRITE_INTERVAL_MS = 10 * 60 * 1000;

const lostWith = (detail: string): HostConnectFailure => ({ kind: 'lost', detail, stderrTail: '' });

const labelOf = (record: SshHostRecord): string => (record.routes[0] ? sshRouteLabel(record.routes[0]) : record.id);

const copyRecord = (record: SshHostRecord): SshHostRecord => ({ ...record, routes: [...record.routes] });

/** The host's own id from a `host/initialize` result, or null for a result out of shape (the handshake reports that). */
function reportedHostIdOf(result: unknown): string | null {
  const parsed = hostMethods['host/initialize'].result.safeParse(result);
  return parsed.success ? parsed.data.hostId : null;
}

/**
 * The remote hosts Desktop reaches over SSH: their saved records (`hosts.json`), their
 * registration with the ConnectionManager, and the connector each one connects through.
 *
 * Each connection's `host/initialize` answer is checked against the record before the link may
 * use it. The first answer records the host's own id; a route whose host turns out to be one
 * already known joins that host as a second route; and a route that now reaches another machine
 * than before is moved to that machine's record. Alias routes and typed routes are treated
 * alike. Either way the connection that found out is refused, so a host's sessions are never
 * served under another host's key.
 */
export class SshHostDirectory {
  private records: SshHostRecord[] = [];
  /** Per host: which of its routes the next attempt starts from. */
  private readonly nextRoute = new Map<string, number>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly log: (message: string) => void;
  private unsubscribe: () => void = () => undefined;

  constructor(private readonly options: SshHostDirectoryOptions) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? (() => `ssh-${randomUUID()}`);
    this.log = options.log ?? (() => undefined);
  }

  /** Reads `hosts.json` and registers every host in it; an enabled one starts connecting. */
  async load(): Promise<void> {
    this.records = (await this.options.store.load()).hosts;
    for (const record of this.records) this.register(record);
    this.unsubscribe = this.options.manager.onStateChanged(entries => this.observe(entries));
  }

  dispose(): void {
    this.unsubscribe();
  }

  list(): SshHostRecord[] {
    return this.records.map(copyRecord);
  }

  /** Each host's first route, the one it is named by. */
  routeEntries(): SshHostRouteEntry[] {
    return this.records.flatMap(record => (record.routes[0] ? [{ hostId: record.id, route: record.routes[0] }] : []));
  }

  /** The host `route` is saved as a route of; null when none is. */
  hostWithRoute(route: SshHostRoute): string | null {
    return this.records.find(record => record.routes.some(candidate => sameSshRoute(candidate, route)))?.id ?? null;
  }

  /** The aliases of `~/.ssh/config`, each with the host it is a route to, if any. */
  async aliasEntries(): Promise<SshAliasEntry[]> {
    const { aliases, problems } = await this.options.listConfigHosts();
    for (const problem of problems) this.log(`HOST: ~/.ssh/config: ${problem}`);
    return aliases.map(alias => ({
      alias,
      hostId: this.hostWithRoute({ source: 'sshConfigAlias', alias }),
    }));
  }

  /**
   * Adds the host an alias from `~/.ssh/config` reaches, enabled, and starts connecting to it.
   * Returns the existing record when the alias is already a route of a known host.
   */
  async add(alias: string, prepare?: PrepareHost): Promise<SshHostRecord> {
    const { aliases } = await this.options.listConfigHosts();
    if (!aliases.includes(alias)) throw new Error(`${alias} is not a host in ~/.ssh/config`);
    return this.addRoute({ source: 'sshConfigAlias', alias }, prepare);
  }

  /**
   * Adds a host the user typed, enabled, and starts connecting to it, as `add` does for an alias.
   * The caller has parsed the target and tested the connection (ManualHostAdder); a target that is
   * already a route of a known host returns that host.
   */
  async addManual(target: ManualSshTarget, prepare?: PrepareHost): Promise<SshHostRecord> {
    return this.addRoute({ source: 'manual', target }, prepare);
  }

  private async addRoute(route: SshHostRoute, prepare?: PrepareHost): Promise<SshHostRecord> {
    const holder = () => this.records.find(record => record.routes.some(candidate => sameSshRoute(candidate, route)));
    const known = holder();
    if (known) {
      await prepare?.(known.id);
      if (!known.enabled) this.options.manager.connect(known.id);
      return copyRecord(known);
    }
    const id = this.newId();
    if (prepare) {
      await prepare(id);
      // Another add of the route won while this one prepared: what was prepared moves to that host.
      const raced = holder();
      if (raced) {
        this.forgotten(id, raced.id);
        if (!raced.enabled) this.options.manager.connect(raced.id);
        return copyRecord(raced);
      }
    }
    const record: SshHostRecord = {
      id,
      reportedHostId: null,
      routes: [route],
      enabled: true,
      lastSeenAt: null,
      installConsent: false,
    };
    // Registered before the save is awaited, so a second add of the route meanwhile finds a live host.
    this.records.push(record);
    this.register(record);
    await this.save();
    return copyRecord(record);
  }

  /**
   * The ssh destination the host's next connection goes through, and whether the user agreed to
   * installs on it; null for a host that is not saved or has no route left.
   */
  installTarget(id: string): { alias: string; installConsent: boolean; enabled: boolean } | null {
    const record = this.records.find(candidate => candidate.id === id);
    if (!record || record.routes.length === 0) return null;
    const index = (this.nextRoute.get(id) ?? 0) % record.routes.length;
    return {
      alias: sshRouteDestination(record.routes[index]),
      installConsent: record.installConsent,
      enabled: record.enabled,
    };
  }

  /** Records whether the user agreed to install and update the host program on this host. */
  async setInstallConsent(id: string, consent: boolean): Promise<void> {
    this.require(id).installConsent = consent;
    this.options.manager.refresh();
    await this.save();
  }

  private register(record: SshHostRecord): void {
    this.options.manager.register(record.id, this.connectorFor(record.id), {
      label: labelOf(record),
      kind: 'remote',
      connect: record.enabled,
      lastSeenAt: record.lastSeenAt,
      onUserAction: action => void this.userAction(record.id, action),
      installConsent: () => this.records.find(candidate => candidate.id === record.id)?.installConsent === true,
    });
  }

  private connectorFor(id: string): HostConnector {
    // prepare and connect pick the same route: only a failure moves the host on to its next one.
    const route = () => {
      const record = this.records.find(candidate => candidate.id === id);
      if (!record || record.routes.length === 0) {
        throw new HostConnectError(lostWith('No saved SSH route reaches this host any more'));
      }
      const index = (this.nextRoute.get(id) ?? 0) % record.routes.length;
      return { alias: sshRouteDestination(record.routes[index]), advance: () => this.nextRoute.set(id, index + 1) };
    };
    return {
      prepare: async () => {
        if (!this.options.prepareConnection) return;
        const { alias, advance } = route();
        try {
          await this.options.prepareConnection(id, alias);
        } catch (error) {
          advance();
          throw error;
        }
      },
      connect: async () => {
        const { alias, advance } = route();
        let transport: HostTransport;
        try {
          transport = await this.options.openTransport(alias);
        } catch (error) {
          advance();
          throw error;
        }
        return this.checkedTransport(id, alias, transport, advance);
      },
    };
  }

  /**
   * The transport as the link sees it: unchanged, except that the `host/initialize` answer must
   * come from the host this record names. A connection that ends before that answer moves the
   * next attempt on to the host's next route.
   */
  private checkedTransport(id: string, alias: string, transport: HostTransport, advance: () => void): HostTransport {
    let initialized = false;
    const detach = transport.onClose(reason => {
      if (!initialized && reason.initiator === 'host') advance();
    });
    return {
      request: async (method, params) => {
        const result = await transport.request(method, params);
        if (method !== 'host/initialize') return result;
        const reportedHostId = reportedHostIdOf(result);
        const refusal = reportedHostId === null ? null : this.identify(id, alias, reportedHostId);
        if (refusal) {
          detach();
          transport.close();
          throw new HostConnectError(refusal);
        }
        initialized = true;
        detach();
        return result;
      },
      onNotification: listener => transport.onNotification(listener),
      onRequest: handler => transport.onRequest(handler),
      onClose: listener => transport.onClose(listener),
      close: () => transport.close(),
    };
  }

  /**
   * Matches a connection's reported host id against the record; returns why it is refused, or
   * null to accept it. Synchronous on purpose: records and registrations change together, before
   * anything else (a remove, another handshake) can run in between; the save follows on its own.
   */
  private identify(id: string, alias: string, reportedHostId: string): HostConnectFailure | null {
    const record = this.records.find(candidate => candidate.id === id);
    if (!record) return lostWith('This host was removed');
    if (record.reportedHostId === reportedHostId) return null;
    const owner = this.records.find(candidate => candidate.reportedHostId === reportedHostId);

    if (record.reportedHostId === null && !owner) {
      record.reportedHostId = reportedHostId;
      void this.save();
      return null;
    }
    if (record.reportedHostId === null && owner) {
      this.log(`HOST ${id}: ${alias} reaches host ${owner.id}; merging it in as another route`);
      this.mergeInto(owner, record);
      void this.save();
      return lostWith(`${alias} reaches a host that is already known; it was added as another way to reach it`);
    }

    this.log(`HOST ${id}: ${alias} now reaches another machine (${reportedHostId}); moving it there`);
    const moved = record.routes.filter(candidate => sshRouteDestination(candidate) === alias);
    record.routes = record.routes.filter(candidate => sshRouteDestination(candidate) !== alias);
    this.nextRoute.delete(id);
    let target = owner;
    if (target) {
      const into = target;
      for (const route of moved)
        if (!into.routes.some(candidate => sameSshRoute(candidate, route))) into.routes.push(route);
    } else {
      target = {
        id: this.newId(),
        reportedHostId,
        routes: moved,
        enabled: record.enabled,
        lastSeenAt: null,
        installConsent: false,
      };
      this.records.push(target);
      this.register(target);
    }
    // A host with no route left cannot be reached at all; most often its machine was reinstalled
    // and now reports a new id, so what the user chose for it carries over to that machine.
    if (record.routes.length === 0) {
      target.enabled = target.enabled || record.enabled;
      target.installConsent = target.installConsent || record.installConsent;
      this.forget(record.id);
      // Its keys were the old machine's, so they go with it rather than over to `target`.
      this.forgotten(record.id, null);
    } else {
      this.relabel(record);
    }
    this.relabel(target);
    if (target.enabled) this.options.manager.connect(target.id);
    void this.save();
    return lostWith(`${alias} now reaches a different machine than before`);
  }

  /** Folds `merged` into `owner` as more routes, and forgets `merged`. */
  private mergeInto(owner: SshHostRecord, merged: SshHostRecord): void {
    for (const route of merged.routes) {
      if (!owner.routes.some(candidate => sameSshRoute(candidate, route))) owner.routes.push(route);
    }
    owner.enabled = owner.enabled || merged.enabled;
    owner.installConsent = owner.installConsent || merged.installConsent;
    owner.lastSeenAt = Math.max(owner.lastSeenAt ?? 0, merged.lastSeenAt ?? 0) || null;
    this.forget(merged.id);
    this.forgotten(merged.id, owner.id);
    this.relabel(owner);
    if (owner.enabled) this.options.manager.connect(owner.id);
  }

  /** Drops a record and its registration; the save is the caller's. */
  private forget(id: string): void {
    this.records = this.records.filter(candidate => candidate.id !== id);
    this.nextRoute.delete(id);
    this.options.manager.unregister(id);
  }

  private forgotten(id: string, mergedInto: string | null): void {
    void this.options.onForget?.(id, mergedInto).catch((error: unknown) => {
      this.log(
        `HOST: could not forget what was kept for ${id}: ${error instanceof Error ? error.message : String(error)}`
      );
    });
  }

  private relabel(record: SshHostRecord): void {
    this.options.manager.relabel(record.id, labelOf(record));
  }

  private async userAction(id: string, action: HostUserAction): Promise<void> {
    if (action === 'remove') {
      this.records = this.records.filter(record => record.id !== id);
      this.nextRoute.delete(id);
      this.forgotten(id, null);
    } else {
      const record = this.records.find(candidate => candidate.id === id);
      if (!record) return;
      record.enabled = action === 'connect';
    }
    await this.save();
  }

  private observe(entries: HostEntry[]): void {
    const now = this.now();
    let changed = false;
    for (const entry of entries) {
      if (!SEEN_STATUSES.has(entry.state.status)) continue;
      const record = this.records.find(candidate => candidate.id === entry.hostId);
      if (!record || (record.lastSeenAt !== null && now - record.lastSeenAt < LAST_SEEN_WRITE_INTERVAL_MS)) continue;
      record.lastSeenAt = now;
      changed = true;
    }
    if (changed) void this.save();
  }

  private require(id: string): SshHostRecord {
    const record = this.records.find(candidate => candidate.id === id);
    if (!record) throw new Error(`No SSH host ${id}`);
    return record;
  }

  private async save(): Promise<void> {
    await this.options.store.update({ version: SSH_HOSTS_FILE_VERSION, hosts: this.list() });
  }
}
