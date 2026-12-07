import { describe, expect, it, vi } from 'vitest';
import {
  ATLAS_CALLS_PER_MINUTE,
  ATLAS_REFRESH_MS,
  AtlasHttpError,
  classifyAtlasError,
  createAtlasReader,
  hostsOf,
  matchCluster,
  memberRole,
  toBackup,
  toMetrics,
  type AtlasCache,
} from './atlasAdapter';
import { readAtlasCredentials } from './atlasReader';
import { emptyAtlasView, type AtlasView } from './atlasTypes';

vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({ cacheRepository: {} }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { STAGE: 'dev' } }));

const CREDENTIALS = { clientId: 'mdb_sa_id_test', clientSecret: 'mdb_sa_sk_test', projectId: 'proj1' };
const HOSTS = ['cluster0-shard-00-00.abc12.mongodb.net'];

const clusterBody = {
  results: [
    {
      name: 'Other',
      stateName: 'IDLE',
      connectionStrings: { standardSrv: 'mongodb+srv://other.zzz99.mongodb.net' },
    },
    {
      name: 'Cluster0',
      stateName: 'IDLE',
      paused: false,
      mongoDBVersion: '7.0.12',
      clusterType: 'REPLICASET',
      replicationSpecs: [{ regionConfigs: [{ electableSpecs: { instanceSize: 'M30' } }] }],
      connectionStrings: {
        standardSrv: 'mongodb+srv://cluster0.abc12.mongodb.net',
        standard:
          'mongodb://cluster0-shard-00-00.abc12.mongodb.net:27017,cluster0-shard-00-01.abc12.mongodb.net:27017/?ssl=true',
      },
    },
  ],
};

const processesBody = {
  results: [
    {
      id: 'cluster0-shard-00-00.abc12.mongodb.net:27017',
      userAlias: 'cluster0-shard-00-00.abc12.mongodb.net',
      hostname: 'atlas-x-shard-00-00.abc12.mongodb.net',
      port: 27017,
      typeName: 'REPLICA_PRIMARY',
      version: '7.0.12',
    },
    {
      id: 'cluster0-shard-00-01.abc12.mongodb.net:27017',
      userAlias: 'cluster0-shard-00-01.abc12.mongodb.net',
      hostname: 'atlas-x-shard-00-01.abc12.mongodb.net',
      port: 27017,
      typeName: 'REPLICA_SECONDARY',
      version: '7.0.12',
    },
    {
      id: 'other-00:27017',
      userAlias: 'other-shard-00-00.zzz99.mongodb.net',
      port: 27017,
      typeName: 'REPLICA_PRIMARY',
    },
    {
      id: 'cluster0-analytics-shard-00-00.abc12.mongodb.net:27017',
      userAlias: 'cluster0-analytics-shard-00-00.abc12.mongodb.net',
      port: 27017,
      typeName: 'REPLICA_PRIMARY',
    },
  ],
};

const measurementsBody = {
  measurements: [
    {
      name: 'PROCESS_CPU_USER',
      units: 'PERCENT',
      dataPoints: [
        { timestamp: '2026-12-07T10:00:00Z', value: 12.5 },
        { timestamp: '2026-12-07T10:01:00Z', value: null },
      ],
    },
    { name: 'CONNECTIONS', units: 'SCALAR', dataPoints: [{ timestamp: '2026-12-07T10:01:00Z', value: 42 }] },
  ],
};

const alertsBody = {
  results: [
    {
      id: 'a1',
      eventTypeName: 'OUTSIDE_METRIC_THRESHOLD',
      metricName: 'CONNECTIONS',
      clusterName: 'Cluster0',
      created: '2026-12-07T09:00:00Z',
    },
    { id: 'a2', eventTypeName: 'HOST_DOWN', clusterName: 'Other', created: '2026-12-07T09:00:00Z' },
  ],
};

const snapshotsBody = {
  results: [
    { createdAt: '2026-12-06T00:00:00Z', status: 'completed', snapshotType: 'scheduled' },
    { createdAt: '2026-12-07T06:00:00Z', status: 'completed', snapshotType: 'scheduled' },
  ],
};

const databasesBody = {
  results: [{ databaseName: 'dev' }, { databaseName: 'pr12' }, { databaseName: 'pr9' }, { databaseName: 'admin' }],
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function fakeFetch(overrides: { token?: () => Response; api?: (path: string) => Response | undefined } = {}) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/api/oauth/token')) {
      return overrides.token?.() ?? json(200, { access_token: 'token-1', expires_in: 3600, token_type: 'Bearer' });
    }
    const path = url.replace('https://cloud.mongodb.com/api/atlas/v2', '');
    const overridden = overrides.api?.(path);
    if (overridden) return overridden;
    if (path.includes('/measurements')) return json(200, measurementsBody);
    if (path.includes('/databases')) return json(200, databasesBody);
    if (path.includes('/backup/snapshots')) return json(200, snapshotsBody);
    if (path.includes('/alerts')) return json(200, alertsBody);
    if (path.includes('/processes')) return json(200, processesBody);
    if (path.includes('/clusters')) return json(200, clusterBody);
    return json(404, { errorCode: 'RESOURCE_NOT_FOUND' });
  });
}

function memoryCache(): AtlasCache & { store: Map<string, unknown>; counters: Map<string, number> } {
  const store = new Map<string, unknown>();
  const counters = new Map<string, number>();
  const claims = new Set<string>();
  return {
    store,
    counters,
    async read(key) {
      return store.get(key) ?? null;
    },
    async write(key, value) {
      store.set(key, JSON.parse(JSON.stringify(value)));
    },
    async claim(key) {
      if (claims.has(key)) return false;
      claims.add(key);
      return true;
    },
    async reserve(key, amount, limit) {
      const count = counters.get(key) ?? 0;
      if (count + amount > limit) return false;
      counters.set(key, count + amount);
      return true;
    },
  };
}

describe('Atlas parsing helpers', () => {
  it('reads hosts from standard and SRV strings without credentials or ports', () => {
    expect(hostsOf('mongodb+srv://user:pw@Cluster0.abc12.mongodb.net/db?x=1')).toEqual(['cluster0.abc12.mongodb.net']);
    expect(hostsOf('mongodb://a.example.net:27017,b.example.net:27018/?ssl=true')).toEqual([
      'a.example.net',
      'b.example.net',
    ]);
    expect(hostsOf(undefined)).toEqual([]);
  });

  it('matches only the cluster behind this connection', () => {
    expect(matchCluster(clusterBody.results, HOSTS)?.name).toBe('Cluster0');
    expect(matchCluster(clusterBody.results, ['cluster0.abc12.mongodb.net'])?.name).toBe('Cluster0');
    expect(matchCluster(clusterBody.results, ['prod.qqq11.mongodb.net'])).toBeNull();
  });

  it('maps process types to roles', () => {
    expect(memberRole('REPLICA_PRIMARY')).toBe('primary');
    expect(memberRole('REPLICA_SECONDARY')).toBe('secondary');
    expect(memberRole('SHARD_MONGOS')).toBe('router');
    expect(memberRole('SHARD_CONFIG_PRIMARY')).toBe('config');
    expect(memberRole('NO_DATA')).toBe('other');
  });

  it('keeps the latest non-null point of each metric and the newest snapshot', () => {
    const metrics = toMetrics(measurementsBody);
    expect(metrics.map(m => m.key)).toEqual(['cpu', 'connections', 'queries', 'memory']);
    expect(metrics[0]).toMatchObject({ value: 12.5, units: 'PERCENT', at: '2026-12-07T10:00:00Z' });
    expect(metrics[2]).toMatchObject({ value: null, units: null });
    expect(toBackup(snapshotsBody)).toEqual({
      latestAt: '2026-12-07T06:00:00Z',
      status: 'completed',
      type: 'scheduled',
    });
  });

  it('classifies access list and auth failures as access_denied', () => {
    expect(classifyAtlasError(new AtlasHttpError(403, 'IP_ADDRESS_NOT_ON_ACCESS_LIST')).state).toBe('access_denied');
    expect(classifyAtlasError(new AtlasHttpError(401, null)).state).toBe('access_denied');
    expect(classifyAtlasError(new AtlasHttpError(429, null)).state).toBe('rate_limited');
    expect(classifyAtlasError(new Error('boom')).state).toBe('unavailable');
  });
});

describe('readAtlasCredentials', () => {
  it('needs all three values and rejects placeholders', () => {
    expect(readAtlasCredentials({ clientId: 'a', clientSecret: 'b', projectId: 'c' })).toEqual({
      clientId: 'a',
      clientSecret: 'b',
      projectId: 'c',
    });
    expect(readAtlasCredentials({ clientId: 'a', clientSecret: 'not-configured', projectId: 'c' })).toBeNull();
    expect(readAtlasCredentials({ clientId: undefined, clientSecret: undefined, projectId: undefined })).toBeNull();
  });
});

describe('createAtlasReader', () => {
  it('answers not_configured without credentials and makes no call', async () => {
    const fetchImpl = fakeFetch();
    const read = createAtlasReader({ credentials: null, stage: 'dev', cache: memoryCache(), fetchImpl });
    expect((await read({ hostnames: HOSTS })).state).toBe('not_configured');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['read', 'claim', 'reserve'] as const)(
    'bounds a stalled cache %s and does not start a late refresh',
    async operation => {
      vi.useFakeTimers();
      const gate = Promise.withResolvers<boolean>();
      const cache = memoryCache();
      const held = vi.spyOn(cache, operation).mockReturnValue(gate.promise);
      const fetchImpl = fakeFetch();
      const read = createAtlasReader({ credentials: CREDENTIALS, stage: 'dev', cache, fetchImpl });
      let result: AtlasView | undefined;
      const pending = read({ hostnames: HOSTS }).then(view => {
        result = view;
      });
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(held).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(8_000);
        expect(result).toMatchObject({ state: 'pending', stale: false });
        expect(fetchImpl).not.toHaveBeenCalled();
      } finally {
        gate.resolve(true);
        await vi.advanceTimersByTimeAsync(0);
        await pending;
        vi.useRealTimers();
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it.each(['claim', 'reserve'] as const)('keeps cached data when cache %s stalls', async operation => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<boolean>();
    const cache = memoryCache();
    const cached = { ...emptyAtlasView('ok'), fetchedAt: new Date(Date.now() - ATLAS_REFRESH_MS).toISOString() };
    cache.store.set('status-atlas:view', cached);
    const held = vi.spyOn(cache, operation).mockReturnValue(gate.promise);
    const fetchImpl = fakeFetch();
    const read = createAtlasReader({ credentials: CREDENTIALS, stage: 'dev', cache, fetchImpl });
    let result: AtlasView | undefined;
    const pending = read({ hostnames: HOSTS }).then(view => {
      result = view;
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(held).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(8_000);
      expect(result).toEqual({ ...cached, stale: true });
    } finally {
      gate.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      await pending;
      vi.useRealTimers();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reads the matched cluster, its members, metrics, alerts, backup and preview databases', async () => {
    const fetchImpl = fakeFetch();
    const read = createAtlasReader({ credentials: CREDENTIALS, stage: 'dev', cache: memoryCache(), fetchImpl });
    const view = await read({ hostnames: HOSTS });

    expect(view).toMatchObject({
      state: 'ok',
      stale: false,
      cluster: { name: 'Cluster0', state: 'IDLE', tier: 'M30', version: '7.0.12' },
      backup: { value: { latestAt: '2026-12-07T06:00:00Z' } },
      previewDatabases: { value: ['pr9', 'pr12'] },
    });
    expect(view.members).toEqual([
      { host: 'cluster0-shard-00-00.abc12.mongodb.net:27017', role: 'primary', version: '7.0.12' },
      { host: 'cluster0-shard-00-01.abc12.mongodb.net:27017', role: 'secondary', version: '7.0.12' },
    ]);
    expect(view.alerts.value?.map(a => a.id)).toEqual(['a1']);
    expect(view.metrics.value).toHaveLength(4);
    // token + clusters + processes + measurements + alerts + snapshots + databases
    expect(fetchImpl).toHaveBeenCalledTimes(7);
    expect(JSON.stringify(view)).not.toContain(CREDENTIALS.clientSecret);
    expect(JSON.stringify(view)).not.toContain('token-1');
  });

  it('skips the preview database lookup on production', async () => {
    const fetchImpl = fakeFetch();
    const read = createAtlasReader({ credentials: CREDENTIALS, stage: 'production', cache: memoryCache(), fetchImpl });
    const view = await read({ hostnames: HOSTS });
    expect(view.previewDatabases).toBeNull();
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('/databases'))).toBe(false);
  });

  it('reports cluster_not_found when no cluster in the project serves this connection', async () => {
    const read = createAtlasReader({
      credentials: CREDENTIALS,
      stage: 'production',
      cache: memoryCache(),
      fetchImpl: fakeFetch(),
    });
    expect((await read({ hostnames: ['prod.qqq11.mongodb.net'] })).state).toBe('cluster_not_found');
  });

  it('reports access_denied when the access list rejects this server', async () => {
    const fetchImpl = fakeFetch({
      api: path => (path.includes('/clusters') ? json(403, { errorCode: 'IP_ADDRESS_NOT_ON_ACCESS_LIST' }) : undefined),
    });
    const read = createAtlasReader({ credentials: CREDENTIALS, stage: 'dev', cache: memoryCache(), fetchImpl });
    const view = await read({ hostnames: HOSTS });
    expect(view.state).toBe('access_denied');
    expect(view.detail).toContain('access list');
  });

  it('serves the cache within the refresh interval and refreshes after it', async () => {
    let now = Date.parse('2026-12-07T10:00:00Z');
    const fetchImpl = fakeFetch();
    const cache = memoryCache();
    const deps = { credentials: CREDENTIALS, stage: 'dev', cache, fetchImpl, now: () => now };
    const first = createAtlasReader(deps);
    const second = createAtlasReader(deps);

    await first({ hostnames: HOSTS });
    const calls = fetchImpl.mock.calls.length;
    now += 30_000;
    expect((await second({ hostnames: HOSTS })).state).toBe('ok');
    expect(fetchImpl.mock.calls.length).toBe(calls);

    // The refresh lock from the first read still holds in this fake, so the second instance serves the stale copy.
    now += ATLAS_REFRESH_MS;
    const stale = await second({ hostnames: HOSTS });
    expect(stale).toMatchObject({ state: 'ok', stale: true });
    expect(fetchImpl.mock.calls.length).toBe(calls);
  });

  it('keeps a ten minute, two admin session under the call budget', async () => {
    let now = Date.parse('2026-12-07T10:00:00Z');
    const fetchImpl = fakeFetch();
    const store = new Map<string, unknown>();
    const leases = new Map<string, number>();
    const windows = new Map<string, { count: number; until: number }>();
    const cache: AtlasCache = {
      async read(key) {
        return store.get(key) ?? null;
      },
      async write(key, value) {
        store.set(key, JSON.parse(JSON.stringify(value)));
      },
      async claim(key, ttlMs) {
        if ((leases.get(key) ?? 0) > now) return false;
        leases.set(key, now + ttlMs);
        return true;
      },
      async reserve(key, amount, limit, windowMs) {
        const window = windows.get(key);
        const live = window && window.until > now ? window : { count: 0, until: now + windowMs };
        if (live.count + amount > limit) return false;
        windows.set(key, { count: live.count + amount, until: live.until });
        return true;
      },
    };
    const deps = { credentials: CREDENTIALS, stage: 'dev', cache, fetchImpl, now: () => now };
    const instances = [createAtlasReader(deps), createAtlasReader(deps)];
    const perMinute = new Map<number, number>();
    fetchImpl.mockImplementation(
      (
        impl =>
        async (...args: Parameters<typeof fetch>) => {
          const minute = Math.floor(now / 60_000);
          perMinute.set(minute, (perMinute.get(minute) ?? 0) + 1);
          return impl(...args);
        }
      )(fakeFetch())
    );

    // Each admin's tab refetches every 60s, offset by 20s from the other.
    for (let second = 0; second < 600; second += 20) {
      now = Date.parse('2026-12-07T10:00:00Z') + second * 1000;
      await instances[(second / 20) % 2]({ hostnames: HOSTS });
    }

    const total = [...perMinute.values()].reduce((a, b) => a + b, 0);
    expect(total / 10).toBeLessThan(6);
    expect(Math.max(...perMinute.values())).toBeLessThanOrEqual(ATLAS_CALLS_PER_MINUTE);
  });

  it('drops a rejected token so the next refresh asks for a new one', async () => {
    let now = Date.parse('2026-12-07T10:00:00Z');
    let reject = true;
    const fetchImpl = fakeFetch({
      api: path => (reject && path.includes('/clusters') ? json(401, { errorCode: 'UNAUTHORIZED' }) : undefined),
    });
    const cache: AtlasCache = { ...memoryCache(), claim: async () => true, reserve: async () => true };
    const read = createAtlasReader({ credentials: CREDENTIALS, stage: 'dev', cache, fetchImpl, now: () => now });

    expect((await read({ hostnames: HOSTS })).state).toBe('access_denied');
    reject = false;
    now += ATLAS_REFRESH_MS;
    expect((await read({ hostnames: HOSTS })).state).toBe('ok');
    const tokenCalls = fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/api/oauth/token'));
    expect(tokenCalls).toHaveLength(2);
  });

  it('refuses a refresh that would exceed the shared call budget', async () => {
    const cache = memoryCache();
    cache.counters.set('status-atlas:calls', ATLAS_CALLS_PER_MINUTE - 2);
    const fetchImpl = fakeFetch();
    const read = createAtlasReader({ credentials: CREDENTIALS, stage: 'dev', cache, fetchImpl });
    expect((await read({ hostnames: HOSTS })).state).toBe('rate_limited');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
