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

describe('getDatabaseView Atlas section', () => {
  const disconnected = (hosts: string[]) =>
    ({ readyState: 0, db: undefined, getClient: () => ({ options: { hosts } }) }) as unknown as mongoose.Connection;
  const view = { state: 'ok' } as Awaited<ReturnType<NonNullable<Parameters<typeof getDatabaseView>[2]>>>;

  it('never asks Atlas about a self-managed connection', async () => {
    const atlas = vi.fn(async () => view);
    const result = await getDatabaseView(disconnected(['mongo:27017']), new Date(), atlas);
    expect(result.atlas.state).toBe('not_configured');
    expect(atlas).not.toHaveBeenCalled();
  });

  it('passes the configured cloud hosts to the reader and survives it throwing', async () => {
    const hosts = ['cluster0-shard-00-00.abc12.mongodb.net:27017'];
    const atlas = vi.fn(async () => view);
    expect((await getDatabaseView(disconnected(hosts), new Date(), atlas)).atlas.state).toBe('ok');
    expect(atlas).toHaveBeenCalledWith({ hostnames: ['cluster0-shard-00-00.abc12.mongodb.net'] });

    const failing = vi.fn(async () => {
      throw new Error('boom');
    });
    expect((await getDatabaseView(disconnected(hosts), new Date(), failing)).atlas.state).toBe('unavailable');
  });

  it('answers not_configured when no reader is given', async () => {
    expect((await getDatabaseView(disconnected(['a.abc12.mongodb.net:27017']))).atlas.state).toBe('not_configured');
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
