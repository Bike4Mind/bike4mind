import { describe, expect, it, vi } from 'vitest';
import type mongoose from 'mongoose';
import {
  buildDriverChecks,
  describeTopology,
  detectHosting,
  getDatabaseView,
  type DatabaseDriver,
} from './databaseView';

const driver = (overrides: Partial<DatabaseDriver> = {}): DatabaseDriver => ({
  name: 'nodejs|Mongoose',
  version: '6.20.0',
  odmVersion: '8.24.8',
  serverVersion: '7.0.12',
  srv: false,
  tls: true,
  retryWrites: true,
  retryReads: true,
  readPreference: 'primary',
  writeConcern: null,
  minPoolSize: 0,
  maxPoolSize: 2,
  serverSelectionTimeoutMS: 30_000,
  compressors: [],
  ...overrides,
});

const byKey = (checks: ReturnType<typeof buildDriverChecks>) =>
  Object.fromEntries(checks.map(check => [check.key, check.state]));

describe('detectHosting', () => {
  it('reads MongoDB Cloud from the host names alone', () => {
    expect(detectHosting(['cluster0-shard-00-00.abc12.mongodb.net'])).toBe('mongodb_cloud');
    expect(detectHosting(['cluster0.abc12.mongodbgov.net'])).toBe('mongodb_cloud');
  });

  it('treats any other host as self-managed', () => {
    expect(detectHosting(['mongo', 'localhost'])).toBe('self_managed');
    expect(detectHosting(['db.mongodb.net.example.com'])).toBe('self_managed');
    expect(detectHosting([])).toBe('self_managed');
  });
});

describe('getDatabaseView while disconnected', () => {
  const disconnected = (client: unknown) =>
    ({ readyState: 0, db: undefined, getClient: () => client }) as unknown as mongoose.Connection;

  it('still names MongoDB Cloud from the configured hosts', async () => {
    const view = await getDatabaseView(
      disconnected({ options: { hosts: ['cluster0-shard-00-00.abc12.mongodb.net:27017'] } })
    );
    expect(view).toMatchObject({ connected: false, hosting: 'mongodb_cloud', driver: null });
    expect(view.checks).toEqual([expect.objectContaining({ key: 'connection', state: 'fail' })]);
  });

  it('answers self-managed before the first connect has made a client', async () => {
    expect((await getDatabaseView(disconnected(undefined))).hosting).toBe('self_managed');
  });
});

describe('describeTopology', () => {
  const seeds = ['mongo:27017'];

  it('lists replica set members with the primary marked', () => {
    const topology = describeTopology(
      { setName: 'rs0', primary: 'a:27017', hosts: ['a:27017', 'b:27017'], arbiters: ['c:27017'] },
      { loadBalanced: false, seeds }
    );
    expect(topology).toEqual({
      kind: 'replica_set',
      setName: 'rs0',
      primary: 'a:27017',
      members: [
        { host: 'a:27017', role: 'primary' },
        { host: 'b:27017', role: 'secondary' },
        { host: 'c:27017', role: 'arbiter' },
      ],
    });
  });

  it('names a router, a load balancer and a standalone from the seed list', () => {
    expect(describeTopology({ msg: 'isdbgrid' }, { loadBalanced: false, seeds })).toMatchObject({
      kind: 'sharded',
      members: [{ host: 'mongo:27017', role: 'router' }],
    });
    expect(describeTopology({}, { loadBalanced: true, seeds }).kind).toBe('load_balanced');
    expect(describeTopology({}, { loadBalanced: false, seeds })).toMatchObject({
      kind: 'standalone',
      members: [{ host: 'mongo:27017', role: 'standalone' }],
    });
  });
});

describe('buildDriverChecks', () => {
  const replicaSet = describeTopology({ setName: 'rs0', hosts: ['a:27017'] }, { loadBalanced: false, seeds: [] });
  const standalone = describeTopology({}, { loadBalanced: false, seeds: ['mongo:27017'] });

  it('fails only the connection check when there is no connection', () => {
    expect(buildDriverChecks({ connected: false, driver: null, topology: null, hostnames: [] })).toEqual([
      expect.objectContaining({ key: 'connection', state: 'fail' }),
    ]);
  });

  it('passes a healthy replica set over TLS', () => {
    expect(
      byKey(
        buildDriverChecks({ connected: true, driver: driver(), topology: replicaSet, hostnames: ['a.example.com'] })
      )
    ).toMatchObject({
      connection: 'pass',
      tls: 'pass',
      transactions: 'pass',
      retryWrites: 'pass',
      serverVersion: 'pass',
      writeConcern: 'info',
    });
  });

  it('warns on plain text to a public host but not on a private network', () => {
    const plain = driver({ tls: false });
    const check = (hostnames: string[]) =>
      byKey(buildDriverChecks({ connected: true, driver: plain, topology: replicaSet, hostnames })).tls;
    expect(check(['db.example.com'])).toBe('warn');
    expect(check(['mongo', '10.0.1.4'])).toBe('info');
  });

  it('fails transactions on a standalone server and flags an old server or unacknowledged writes', () => {
    const checks = byKey(
      buildDriverChecks({
        connected: true,
        driver: driver({ serverVersion: '4.4.29', writeConcern: '0' }),
        topology: standalone,
        hostnames: ['mongo'],
      })
    );
    expect(checks).toMatchObject({
      transactions: 'fail',
      retryWrites: 'warn',
      serverVersion: 'warn',
      writeConcern: 'warn',
    });
  });
});

describe('describeTopology without an elected primary', () => {
  it('labels hosts as members rather than secondaries', () => {
    const topology = describeTopology(
      { setName: 'rs0', hosts: ['a:27017', 'b:27017'] },
      { loadBalanced: false, seeds: [] }
    );
    expect(topology.primary).toBeNull();
    expect(topology.members.map(member => member.role)).toEqual(['member', 'member']);
  });
});

describe('getDatabaseView on a connected connection', () => {
  const connected = (command: (cmd: Record<string, unknown>) => Promise<Record<string, unknown>>) => {
    const db = {
      databaseName: 'app',
      command,
      admin: () => ({ command }),
    };
    const client = {
      options: {
        hosts: ['a.example.mongodb.net:27017'],
        tls: true,
        retryWrites: true,
        retryReads: true,
        minPoolSize: 0,
        maxPoolSize: 2,
        serverSelectionTimeoutMS: 30_000,
      },
    };
    return { readyState: 1, db, getClient: () => client } as unknown as mongoose.Connection;
  };
  const healthy = async (cmd: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if ('hello' in cmd) return { setName: 'rs0', primary: 'a:27017', hosts: ['a:27017'] };
    if ('buildInfo' in cmd) return { version: '7.0.12' };
    return { ok: 1 };
  };

  it('keeps the other sections and hides the error detail when one read fails', async () => {
    const view = await getDatabaseView(
      connected(async cmd => {
        if ('dbStats' in cmd) throw new Error('failed on mongodb://user:pw@host.example.com/app');
        return healthy(cmd);
      })
    );
    expect(view.size).toEqual({ value: null, error: 'Database size could not be read' });
    expect(view.ping.value).not.toBeNull();
    expect(view.topology.value?.kind).toBe('replica_set');
    expect(view.driver?.serverVersion).toBe('7.0.12');
    expect(JSON.stringify(view)).not.toContain('pw');
  });

  it('gives up on a read that never answers', async () => {
    vi.useFakeTimers();
    try {
      const pending = getDatabaseView(connected(cmd => ('hello' in cmd ? new Promise(() => {}) : healthy(cmd))));
      await vi.advanceTimersByTimeAsync(5_000);
      const view = await pending;
      expect(view.topology).toEqual({ value: null, error: 'Topology could not be read' });
      expect(view.size.value).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
