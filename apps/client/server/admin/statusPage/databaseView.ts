import mongoose from 'mongoose';
import { Logger } from '@bike4mind/observability';
import { emptyAtlasView, type AtlasView } from './atlasTypes';

/** Kept as a plain function type so this module never imports the Atlas client or its secrets. */
export type DatabaseAtlasReader = (input: { hostnames: readonly string[] }) => Promise<AtlasView>;

const READ_DEADLINE_MS = 5_000;
const PING_SAMPLES = 3;
const CLOUD_HOST = /\.mongodb(gov)?\.net$/i;
const PRIVATE_HOST = /^(localhost$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)/i;

export type DatabaseTopologyKind = 'replica_set' | 'sharded' | 'standalone' | 'load_balanced';
export type DatabaseMemberRole = 'primary' | 'secondary' | 'passive' | 'arbiter' | 'router' | 'standalone';
export type DatabaseHosting = 'mongodb_cloud' | 'self_managed';
export type DriverCheckState = 'pass' | 'warn' | 'fail' | 'info';

export interface DatabaseSection<T> {
  value: T | null;
  error?: string;
}

export interface DatabasePing {
  samplesMs: number[];
  medianMs: number;
}

export interface DatabaseTopology {
  kind: DatabaseTopologyKind;
  setName: string | null;
  primary: string | null;
  members: { host: string; role: DatabaseMemberRole }[];
}

export interface DatabaseSize {
  name: string;
  collections: number | null;
  objects: number | null;
  dataSize: number | null;
  storageSize: number | null;
  indexSize: number | null;
  totalSize: number | null;
}

export interface DatabaseDriver {
  name: string;
  version: string | null;
  odmVersion: string;
  serverVersion: string | null;
  srv: boolean;
  tls: boolean;
  retryWrites: boolean;
  retryReads: boolean;
  readPreference: string;
  writeConcern: string | null;
  minPoolSize: number;
  maxPoolSize: number;
  serverSelectionTimeoutMS: number;
  compressors: string[];
}

export interface DriverCheck {
  key: string;
  label: string;
  state: DriverCheckState;
  detail: string;
}

export interface DatabaseView {
  generatedAt: Date;
  connected: boolean;
  hosting: DatabaseHosting;
  ping: DatabaseSection<DatabasePing>;
  topology: DatabaseSection<DatabaseTopology>;
  size: DatabaseSection<DatabaseSize>;
  driver: DatabaseDriver | null;
  checks: DriverCheck[];
  atlas: AtlasView;
}

type Hello = {
  setName?: unknown;
  primary?: unknown;
  hosts?: unknown;
  passives?: unknown;
  arbiters?: unknown;
  msg?: unknown;
};
type MongoClient = ReturnType<mongoose.Connection['getClient']>;
type Db = NonNullable<mongoose.Connection['db']>;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const numberOrNull = (value: unknown): number | null => {
  const n = typeof value === 'number' ? value : Number(value);
  return value === undefined || value === null || !Number.isFinite(n) ? null : n;
};

export const hostName = (address: string): string => address.replace(/:\d+$/, '').toLowerCase();
const isPrivateHost = (host: string): boolean => PRIVATE_HOST.test(host) || !host.includes('.');

/** Read from the host names alone, so it needs no cloud API credentials. */
export function detectHosting(hostnames: readonly string[]): DatabaseHosting {
  return hostnames.some(host => CLOUD_HOST.test(host)) ? 'mongodb_cloud' : 'self_managed';
}

/** `seeds` stands in for the member list where `hello` names none (a router, a load balancer, a standalone). */
export function describeTopology(hello: Hello, options: { loadBalanced: boolean; seeds: string[] }): DatabaseTopology {
  const fromSeeds = (kind: DatabaseTopologyKind, role: DatabaseMemberRole): DatabaseTopology => ({
    kind,
    setName: null,
    primary: null,
    members: options.seeds.map(host => ({ host, role })),
  });
  if (options.loadBalanced) return fromSeeds('load_balanced', 'router');
  if (hello.msg === 'isdbgrid') return fromSeeds('sharded', 'router');
  if (typeof hello.setName === 'string') {
    const primary = typeof hello.primary === 'string' ? hello.primary : null;
    return {
      kind: 'replica_set',
      setName: hello.setName,
      primary,
      members: [
        ...strings(hello.hosts).map(host => ({
          host,
          role: (host === primary ? 'primary' : 'secondary') as DatabaseMemberRole,
        })),
        ...strings(hello.passives).map(host => ({ host, role: 'passive' as const })),
        ...strings(hello.arbiters).map(host => ({ host, role: 'arbiter' as const })),
      ],
    };
  }
  return fromSeeds('standalone', 'standalone');
}

export function buildDriverChecks(input: {
  connected: boolean;
  driver: DatabaseDriver | null;
  topology: DatabaseTopology | null;
  hostnames: readonly string[];
}): DriverCheck[] {
  const { connected, driver, topology, hostnames } = input;
  const checks: DriverCheck[] = [
    {
      key: 'connection',
      label: 'Connection',
      state: connected ? 'pass' : 'fail',
      detail: connected ? 'Connected' : 'Not connected',
    },
  ];
  if (!driver) return checks;

  const privateOnly = hostnames.length > 0 && hostnames.every(isPrivateHost);
  checks.push({
    key: 'tls',
    label: 'TLS',
    state: driver.tls ? 'pass' : privateOnly ? 'info' : 'warn',
    detail: driver.tls ? 'On' : privateOnly ? 'Off, private network hosts only' : 'Off on a public host',
  });

  if (topology) {
    const standalone = topology.kind === 'standalone';
    checks.push({
      key: 'transactions',
      label: 'Transactions',
      state: standalone ? 'fail' : 'pass',
      detail: standalone
        ? 'A standalone server cannot run transactions. Run a replica set.'
        : 'Supported by this topology',
    });
    checks.push({
      key: 'retryWrites',
      label: 'Retryable writes',
      state: driver.retryWrites && !standalone ? 'pass' : 'warn',
      detail: !driver.retryWrites
        ? 'Off in the connection options'
        : standalone
          ? 'Not supported on a standalone server'
          : 'On',
    });
  }

  const major = driver.serverVersion ? Number.parseInt(driver.serverVersion, 10) : NaN;
  checks.push({
    key: 'serverVersion',
    label: 'Server version',
    state: Number.isNaN(major) ? 'info' : major >= 5 ? 'pass' : 'warn',
    detail: Number.isNaN(major)
      ? 'Unknown'
      : major >= 5
        ? `MongoDB ${driver.serverVersion}`
        : `MongoDB ${driver.serverVersion} is older than 5.0`,
  });
  checks.push({
    key: 'writeConcern',
    label: 'Write concern',
    state: driver.writeConcern === '0' ? 'warn' : 'info',
    detail:
      driver.writeConcern === '0'
        ? 'w: 0, writes are not acknowledged'
        : `w: ${driver.writeConcern ?? 'server default'}`,
  });
  checks.push({ key: 'readPreference', label: 'Read preference', state: 'info', detail: driver.readPreference });
  checks.push({
    key: 'pool',
    label: 'Connection pool',
    state: 'info',
    detail: `${driver.minPoolSize} to ${driver.maxPoolSize} connections per process`,
  });
  return checks;
}

function withDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Database read timed out')), READ_DEADLINE_MS);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/** A read that throws or times out leaves its own section empty with an error; the others still answer. */
async function settle<T>(name: string, read: () => Promise<T>): Promise<DatabaseSection<T>> {
  try {
    return { value: await withDeadline(read()) };
  } catch (error) {
    Logger.globalInstance.warn(`Database view: ${name} read failed`, { error });
    return { value: null, error: `${name} could not be read` };
  }
}

async function samplePing(db: Db): Promise<DatabasePing> {
  const samplesMs: number[] = [];
  for (let i = 0; i < PING_SAMPLES; i++) {
    const started = performance.now();
    await db.command({ ping: 1 });
    samplesMs.push(Math.round((performance.now() - started) * 10) / 10);
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  return { samplesMs, medianMs: sorted[Math.floor(sorted.length / 2)] };
}

async function readSize(db: Db): Promise<DatabaseSize> {
  const stats = await db.command({ dbStats: 1, scale: 1 });
  const storageSize = numberOrNull(stats.storageSize);
  const indexSize = numberOrNull(stats.indexSize);
  return {
    name: typeof stats.db === 'string' ? stats.db : db.databaseName,
    collections: numberOrNull(stats.collections),
    objects: numberOrNull(stats.objects),
    dataSize: numberOrNull(stats.dataSize),
    storageSize,
    indexSize,
    totalSize:
      numberOrNull(stats.totalSize) ?? (storageSize !== null && indexSize !== null ? storageSize + indexSize : null),
  };
}

/** The handshake's driver entry, e.g. nodejs|Mongoose. Driver 7 keeps that metadata as an untyped internal promise. */
async function readHandshakeDriver(client: MongoClient): Promise<{ name?: string; version?: string }> {
  const metadata: unknown = await Reflect.get(client.options, 'metadata');
  const driver: unknown = typeof metadata === 'object' && metadata !== null ? Reflect.get(metadata, 'driver') : null;
  if (typeof driver !== 'object' || driver === null) return {};
  const name: unknown = Reflect.get(driver, 'name');
  const version: unknown = Reflect.get(driver, 'version');
  return {
    name: typeof name === 'string' ? name : undefined,
    version: typeof version === 'string' ? version : undefined,
  };
}

async function readDriver(client: MongoClient): Promise<Omit<DatabaseDriver, 'serverVersion'>> {
  const options = client.options;
  const w = options.writeConcern?.w;
  const handshake = await readHandshakeDriver(client);
  return {
    name: handshake.name ?? 'nodejs',
    version: handshake.version ?? null,
    odmVersion: mongoose.version,
    srv: Boolean(options.srvHost),
    tls: options.tls === true,
    retryWrites: options.retryWrites,
    retryReads: options.retryReads,
    readPreference: options.readPreference?.mode ?? 'primary',
    writeConcern: w === undefined ? null : String(w),
    minPoolSize: options.minPoolSize,
    maxPoolSize: options.maxPoolSize,
    serverSelectionTimeoutMS: options.serverSelectionTimeoutMS,
    compressors: [...(options.compressors ?? [])].filter(name => name !== 'none'),
  };
}

const NOT_CONNECTED = { value: null, error: 'Not connected' } as const;

/** The configured hosts, with the SRV name standing in when the driver has not resolved it yet. */
function seedHosts(client: MongoClient | undefined): { seeds: string[]; srvHost: string | undefined } {
  const srvHost = client?.options?.srvHost;
  const seeds = (client?.options?.hosts ?? []).map(String);
  if (seeds.length === 0 && srvHost) seeds.push(srvHost);
  return { seeds, srvHost };
}

/** Only a MongoDB Cloud connection is looked up; the reader itself answers not_configured without credentials. */
async function readAtlas(atlas: DatabaseAtlasReader | undefined, hostnames: string[]): Promise<AtlasView> {
  if (!atlas || detectHosting(hostnames) !== 'mongodb_cloud') return emptyAtlasView('not_configured');
  try {
    return await atlas({ hostnames });
  } catch (error) {
    Logger.globalInstance.warn('Database view: Atlas read failed', { error });
    return emptyAtlasView('unavailable', 'Atlas could not be read');
  }
}

/**
 * Database health for the status page tab: ping latency, topology, this database's size and the driver's
 * connection settings, plus the optional Atlas section. Reads only, and never returns the connection string or
 * credentials.
 */
export async function getDatabaseView(
  connection: mongoose.Connection = mongoose.connection,
  now: Date = new Date(),
  atlas?: DatabaseAtlasReader
): Promise<DatabaseView> {
  const db = connection.readyState === 1 ? connection.db : undefined;
  if (!db) {
    // getClient() has no client before the first connect; the configured hosts still say where it points.
    const { seeds, srvHost } = seedHosts(connection.getClient?.() as MongoClient | undefined);
    const configured = [...new Set([...seeds, ...(srvHost ? [srvHost] : [])].map(hostName))];
    return {
      generatedAt: now,
      connected: false,
      hosting: detectHosting(configured),
      ping: NOT_CONNECTED,
      topology: NOT_CONNECTED,
      size: NOT_CONNECTED,
      driver: null,
      checks: buildDriverChecks({ connected: false, driver: null, topology: null, hostnames: [] }),
      atlas: await readAtlas(atlas, configured),
    };
  }

  const client = connection.getClient();
  const { seeds, srvHost } = seedHosts(client);
  const configured = [...new Set([...seeds, ...(srvHost ? [srvHost] : [])].map(hostName))];

  // Ping alone first, so the other reads do not inflate its latency.
  const ping = await settle('Ping', () => samplePing(db));
  const [hello, buildInfo, size, atlasView] = await Promise.all([
    settle('Topology', () => db.admin().command({ hello: 1 })),
    settle('Server version', () => db.admin().command({ buildInfo: 1 })),
    settle('Database size', () => readSize(db)),
    readAtlas(atlas, configured),
  ]);

  const topology: DatabaseSection<DatabaseTopology> = hello.value
    ? { value: describeTopology(hello.value, { loadBalanced: client.options.loadBalanced === true, seeds }) }
    : { value: null, error: hello.error };
  const serverVersion = typeof buildInfo.value?.version === 'string' ? buildInfo.value.version : null;
  const driver: DatabaseDriver = { ...(await readDriver(client)), serverVersion };
  const hostnames = [
    ...new Set(
      [...seeds, ...(topology.value?.members.map(member => member.host) ?? []), ...(srvHost ? [srvHost] : [])].map(
        hostName
      )
    ),
  ];

  return {
    generatedAt: now,
    connected: true,
    hosting: detectHosting(hostnames),
    ping,
    topology,
    size,
    driver,
    checks: buildDriverChecks({ connected: true, driver, topology: topology.value, hostnames }),
    atlas: atlasView,
  };
}
