import { isPreviewStageName } from '@bike4mind/infra';
import { Logger } from '@bike4mind/observability';
import {
  emptyAtlasView,
  type AtlasAlert,
  type AtlasBackup,
  type AtlasCluster,
  type AtlasMember,
  type AtlasMemberRole,
  type AtlasMetric,
  type AtlasMetricKey,
  type AtlasSection,
  type AtlasState,
  type AtlasView,
} from './atlasTypes';

const API_BASE = 'https://cloud.mongodb.com';
const TOKEN_URL = `${API_BASE}/api/oauth/token`;
/** One refresh per interval across every instance, so a session costs about 3.5 calls a minute. */
export const ATLAS_REFRESH_MS = 120_000;
/** Hard ceiling on Atlas calls per minute across every instance sharing this database. */
export const ATLAS_CALLS_PER_MINUTE = 17;
/** Calls a refresh makes besides the token: clusters, processes, measurements, alerts, snapshots, databases. */
export const ATLAS_REFRESH_CALLS = 6;
const CACHE_TTL_MS = 60 * 60_000;
const REQUEST_TIMEOUT_MS = 3_000;
const READ_DEADLINE_MS = 8_000;
// Tokens live an hour; renewing early keeps a refresh from straddling the expiry.
const TOKEN_MARGIN_MS = 5 * 60_000;
const VIEW_KEY = 'status-atlas:view';
const REFRESH_KEY = 'status-atlas:refresh';
const BUDGET_KEY = 'status-atlas:calls';
// Each resource is versioned on its own; clusters moved to a newer stable version than the rest.
const CLUSTERS_VERSION = '2024-08-05';
const DEFAULT_VERSION = '2023-01-01';

const METRICS: readonly { key: AtlasMetricKey; label: string; measurement: string }[] = [
  { key: 'cpu', label: 'Process CPU', measurement: 'PROCESS_CPU_USER' },
  { key: 'connections', label: 'Connections', measurement: 'CONNECTIONS' },
  { key: 'queries', label: 'Queries', measurement: 'OPCOUNTER_QUERY' },
  { key: 'memory', label: 'Resident memory', measurement: 'MEMORY_RESIDENT' },
];

export interface AtlasCredentials {
  clientId: string;
  clientSecret: string;
  projectId: string;
}

/** Shared across instances (the app database), so the refresh gate and call budget hold stage-wide. */
export interface AtlasCache {
  read(key: string): Promise<unknown>;
  write(key: string, value: unknown, ttlMs: number): Promise<void>;
  /** True for the one caller that takes the key until it expires. */
  claim(key: string, ttlMs: number): Promise<boolean>;
  /** All-or-nothing: adds `amount` to a fixed window only while the total stays within `limit`. */
  reserve(key: string, amount: number, limit: number, windowMs: number): Promise<boolean>;
}

export interface AtlasDeps {
  credentials: AtlasCredentials | null;
  stage: string;
  cache: AtlasCache;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export type AtlasReader = (input: { hostnames: readonly string[] }) => Promise<AtlasView>;

export class AtlasHttpError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string | null
  ) {
    super(`Atlas request failed with ${status}`);
  }
}

type Json = Record<string, unknown>;
const asRecord = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const records = (value: unknown): Json[] => (Array.isArray(value) ? value.map(asRecord) : []);
const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** Host names (no port, lower case) from a standard or SRV connection string. */
export function hostsOf(connectionString: unknown): string[] {
  const raw = str(connectionString);
  if (!raw) return [];
  const afterScheme = raw.replace(/^mongodb(\+srv)?:\/\//i, '');
  const authority = afterScheme.split(/[/?]/)[0] ?? '';
  const hosts = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  return hosts
    .split(',')
    .map(host => host.replace(/:\d+$/, '').trim().toLowerCase())
    .filter(Boolean);
}

/** The cluster this app is connected to, matched on its connection hosts so another stage's cluster never shows. */
export function matchCluster(clusters: readonly Json[], hostnames: readonly string[]): Json | null {
  const wanted = new Set(hostnames.map(host => host.toLowerCase()));
  return (
    clusters.find(cluster => {
      const strings = asRecord(cluster.connectionStrings);
      return [...hostsOf(strings.standardSrv), ...hostsOf(strings.standard)].some(host => wanted.has(host));
    }) ?? null
  );
}

export function memberRole(typeName: unknown): AtlasMemberRole {
  const type = str(typeName)?.toUpperCase() ?? '';
  if (type.includes('CONFIG')) return 'config';
  if (type.includes('MONGOS')) return 'router';
  if (type.includes('ARBITER')) return 'arbiter';
  if (type.includes('PRIMARY')) return 'primary';
  if (type.includes('SECONDARY')) return 'secondary';
  if (type.includes('STANDALONE')) return 'standalone';
  return 'other';
}

export function classifyAtlasError(error: unknown): { state: AtlasState; detail: string } {
  if (error instanceof AtlasHttpError) {
    if (error.status === 401 || error.status === 403) {
      return {
        state: 'access_denied',
        detail:
          error.errorCode === 'IP_ADDRESS_NOT_ON_ACCESS_LIST'
            ? "This server's address is not on the service account's API access list"
            : 'Atlas refused the service account',
      };
    }
    if (error.status === 429) return { state: 'rate_limited', detail: 'Atlas rate limit reached' };
    if (error.status === 404) return { state: 'cluster_not_found', detail: 'The Atlas project was not found' };
  }
  return { state: 'unavailable', detail: 'Atlas could not be reached' };
}

function toCluster(raw: Json): AtlasCluster {
  const region = asRecord(records(records(raw.replicationSpecs)[0]?.regionConfigs)[0]);
  return {
    name: str(raw.name) ?? '',
    state: str(raw.stateName),
    paused: raw.paused === true,
    version: str(raw.mongoDBVersion),
    tier: str(asRecord(region.electableSpecs).instanceSize),
    clusterType: str(raw.clusterType),
  };
}

function latestPoint(measurement: Json): { value: number | null; at: string | null } {
  const points = records(measurement.dataPoints);
  for (let i = points.length - 1; i >= 0; i--) {
    const value = num(points[i].value);
    if (value !== null) return { value, at: str(points[i].timestamp) };
  }
  return { value: null, at: null };
}

export function toMetrics(body: Json): AtlasMetric[] {
  const byName = new Map(records(body.measurements).map(m => [str(m.name), m]));
  return METRICS.map(({ key, label, measurement }) => {
    const raw = byName.get(measurement);
    return { key, label, units: raw ? str(raw.units) : null, ...(raw ? latestPoint(raw) : { value: null, at: null }) };
  });
}

export function toBackup(body: Json): AtlasBackup {
  const snapshots = records(body.results).filter(s => str(s.createdAt));
  snapshots.sort((a, b) => Date.parse(str(b.createdAt) ?? '') - Date.parse(str(a.createdAt) ?? ''));
  const latest = snapshots[0];
  return latest
    ? { latestAt: str(latest.createdAt), status: str(latest.status), type: str(latest.snapshotType) }
    : { latestAt: null, status: null, type: null };
}

async function errorCodeOf(response: Response): Promise<string | null> {
  try {
    const code = asRecord(await response.json()).errorCode;
    return typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

/**
 * Reads cluster state, members, four metrics, open alerts, backup recency and (off production) the preview
 * databases from the Atlas Administration API. One refresh runs per ATLAS_REFRESH_MS across all instances and
 * is cached in the app database; every other read serves that cache. Never returns or logs credentials.
 */
export function createAtlasReader(deps: AtlasDeps): AtlasReader {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const clock = deps.now ?? Date.now;
  let token: { value: string; expiresAt: number } | null = null;
  const tokenValid = () => token !== null && token.expiresAt - TOKEN_MARGIN_MS > clock();

  async function accessToken(credentials: AtlasCredentials): Promise<string> {
    if (token && tokenValid()) return token.value;
    const basic = Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString('base64');
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new AtlasHttpError(response.status, await errorCodeOf(response));
    const body = asRecord(await response.json());
    const value = str(body.access_token);
    if (!value) throw new AtlasHttpError(502, null);
    token = { value, expiresAt: clock() + (num(body.expires_in) ?? 3600) * 1000 };
    return value;
  }

  async function getJson(path: string, version: string, bearer: string): Promise<Json> {
    const response = await fetchImpl(`${API_BASE}/api/atlas/v2${path}`, {
      headers: { Authorization: `Bearer ${bearer}`, Accept: `application/vnd.atlas.${version}+json` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      // A revoked token would otherwise keep failing until its hour runs out.
      if (response.status === 401) token = null;
      throw new AtlasHttpError(response.status, await errorCodeOf(response));
    }
    return asRecord(await response.json());
  }

  async function section<T>(name: string, read: () => Promise<T>): Promise<AtlasSection<T>> {
    try {
      return { value: await read() };
    } catch (error) {
      const status = error instanceof AtlasHttpError ? error.status : undefined;
      Logger.globalInstance.warn(`Database view: Atlas ${name} read failed`, { status });
      const { state, detail } = classifyAtlasError(error);
      return {
        value: null,
        error: state === 'access_denied' || state === 'rate_limited' ? detail : `Atlas ${name} could not be read`,
      };
    }
  }

  async function fetchView(credentials: AtlasCredentials, hostnames: readonly string[]): Promise<AtlasView> {
    const fetchedAt = new Date(clock()).toISOString();
    try {
      const bearer = await accessToken(credentials);
      const group = `/groups/${encodeURIComponent(credentials.projectId)}`;
      const clusters = await getJson(`${group}/clusters?itemsPerPage=100`, CLUSTERS_VERSION, bearer);
      const rawCluster = matchCluster(records(clusters.results), hostnames);
      if (!rawCluster) {
        return {
          ...emptyAtlasView('cluster_not_found', 'No cluster in the Atlas project matches this connection'),
          fetchedAt,
        };
      }
      const cluster = toCluster(rawCluster);
      const strings = asRecord(rawCluster.connectionStrings);
      const clusterHosts = new Set([...hostsOf(strings.standardSrv), ...hostsOf(strings.standard)]);
      // Shard and config hosts are absent from a sharded cluster's connection string; match them by name, and
      // stop at the role segment so a sibling such as "cluster0-analytics" is not taken for "cluster0".
      const escaped = cluster.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const ownHost = new RegExp(`^${escaped}-(shard|config)-\\d`);

      const processes = records(
        (await getJson(`${group}/processes?itemsPerPage=500`, DEFAULT_VERSION, bearer)).results
      ).filter(process => {
        const alias = (str(process.userAlias) ?? '').toLowerCase();
        const host = (str(process.hostname) ?? '').toLowerCase();
        return clusterHosts.has(alias) || clusterHosts.has(host) || ownHost.test(alias) || ownHost.test(host);
      });
      const members: AtlasMember[] = processes.map(process => ({
        host: `${str(process.userAlias) ?? str(process.hostname) ?? ''}:${num(process.port) ?? 27017}`,
        role: memberRole(process.typeName),
        version: str(process.version),
      }));
      const memberKeys = new Set(
        processes
          .flatMap(process => [str(process.id), `${str(process.userAlias)}:${num(process.port)}`])
          .filter(Boolean)
      );
      const anchor = processes.find(process => memberRole(process.typeName) === 'primary') ?? processes[0];
      const anchorId = anchor ? str(anchor.id) : null;
      const processPath = anchorId ? `${group}/processes/${encodeURIComponent(anchorId)}` : null;
      const noProcess = () => Promise.reject(new Error('No cluster process to read'));
      const metricNames = METRICS.map(metric => `m=${metric.measurement}`).join('&');

      const [metrics, alerts, backup, previewDatabases] = await Promise.all([
        section('metrics', async () =>
          processPath
            ? toMetrics(
                await getJson(
                  `${processPath}/measurements?granularity=PT1M&period=PT10M&${metricNames}`,
                  DEFAULT_VERSION,
                  bearer
                )
              )
            : noProcess()
        ),
        section('alerts', async () =>
          records((await getJson(`${group}/alerts?status=OPEN&itemsPerPage=100`, DEFAULT_VERSION, bearer)).results)
            .filter(alert => {
              const clusterName = str(alert.clusterName);
              if (clusterName) return clusterName === cluster.name;
              const hostAndPort = str(alert.hostnameAndPort);
              return hostAndPort ? memberKeys.has(hostAndPort) : true;
            })
            .map((alert): AtlasAlert => ({
              id: str(alert.id) ?? '',
              eventType: str(alert.eventTypeName) ?? 'UNKNOWN',
              metric: str(alert.metricName),
              createdAt: str(alert.created),
            }))
        ),
        section('backup', async () =>
          toBackup(
            await getJson(
              `${group}/clusters/${encodeURIComponent(cluster.name)}/backup/snapshots?itemsPerPage=10`,
              DEFAULT_VERSION,
              bearer
            )
          )
        ),
        deps.stage === 'production'
          ? Promise.resolve(null)
          : section('preview databases', async () =>
              processPath
                ? records((await getJson(`${processPath}/databases?itemsPerPage=500`, DEFAULT_VERSION, bearer)).results)
                    .map(db => str(db.databaseName))
                    .filter((name): name is string => name !== null && isPreviewStageName(name))
                    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
                : noProcess()
            ),
      ]);

      return { state: 'ok', fetchedAt, stale: false, cluster, members, metrics, alerts, backup, previewDatabases };
    } catch (error) {
      const { state, detail } = classifyAtlasError(error);
      const status = error instanceof AtlasHttpError ? error.status : undefined;
      const errorCode = error instanceof AtlasHttpError ? error.errorCode : undefined;
      Logger.globalInstance.warn('Database view: Atlas refresh failed', { state, status, errorCode });
      return { ...emptyAtlasView(state, detail), fetchedAt };
    }
  }

  async function readCached(): Promise<AtlasView | null> {
    const cached = asRecord(await deps.cache.read(VIEW_KEY).catch(() => null));
    return typeof cached.state === 'string' ? (cached as unknown as AtlasView) : null;
  }

  return async function readAtlasView({ hostnames }) {
    const credentials = deps.credentials;
    if (!credentials) return emptyAtlasView('not_configured');
    let cached: AtlasView | null = null;
    let expired = false;
    const fallback = (state: AtlasState, detail: string) =>
      cached ? { ...cached, stale: true } : emptyAtlasView(state, detail);
    const timedOut = () => fallback('pending', 'Atlas is slow to answer. Its data appears on the next refresh.');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<AtlasView>(resolve => {
      timer = setTimeout(() => {
        expired = true;
        resolve(timedOut());
      }, READ_DEADLINE_MS);
    });
    const refresh = async (): Promise<AtlasView> => {
      try {
        cached = await readCached();
        // Cache operations share the read deadline; late gates must not start new Atlas work.
        if (expired) return timedOut();
        const age = cached?.fetchedAt ? clock() - Date.parse(cached.fetchedAt) : Infinity;
        if (cached && age < ATLAS_REFRESH_MS) return { ...cached, stale: false };

        const claimed = await deps.cache.claim(REFRESH_KEY, ATLAS_REFRESH_MS);
        if (expired) return timedOut();
        if (!claimed) return fallback('pending', 'Atlas data is being fetched. It appears on the next refresh.');
        const calls = ATLAS_REFRESH_CALLS + (tokenValid() ? 0 : 1);
        const reserved = await deps.cache.reserve(BUDGET_KEY, calls, ATLAS_CALLS_PER_MINUTE, 60_000);
        if (expired) return timedOut();
        if (!reserved) return fallback('rate_limited', 'The Atlas call budget for this minute is used up');

        const view = await fetchView(credentials, hostnames);
        await deps.cache.write(VIEW_KEY, view, CACHE_TTL_MS).catch(error => {
          Logger.globalInstance.warn('Database view: Atlas cache write failed', { error });
        });
        return view;
      } catch (error) {
        Logger.globalInstance.warn('Database view: Atlas read failed', { error });
        return emptyAtlasView('unavailable', 'Atlas could not be read');
      }
    };
    return await Promise.race([refresh(), deadline]).finally(() => clearTimeout(timer));
  };
}
