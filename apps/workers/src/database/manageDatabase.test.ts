import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'aws-lambda';
import { Logger } from '@bike4mind/observability';

const { calls, odm, registryLoaded, state, step } = vi.hoisted(() => {
  const calls: string[] = [];
  return {
    calls,
    odm: { connection: { name: 'connection' } },
    registryLoaded: vi.fn(),
    state: {
      migrationError: undefined as Error | undefined,
      failed: [] as { model: string; collection: string; index: string; code?: number; message: string }[],
    },
    step: (name: string) => vi.fn(async () => void calls.push(name)),
  };
});

vi.mock('@bike4mind/database', () => ({
  AnalyticsUserDay: { modelName: 'AnalyticsUserDay' },
  AnalyticsDaily: { modelName: 'AnalyticsDaily' },
  connectDB: step('connect'),
  getDB: () => odm,
  createModelCollections: step('collections'),
  createModelIndexes: vi.fn(async () => {
    calls.push('indexes');
    return { created: [], failed: state.failed };
  }),
  seedModelCatalogs: vi.fn(async () => {
    calls.push('catalogSeed');
    return true;
  }),
}));
vi.mock('@bike4mind/scripts', () => ({
  MigrationManager: vi.fn(function () {
    return {
      seed: step('seed'),
      up: vi.fn(async () => {
        calls.push('migrations');
        if (state.migrationError) throw state.migrationError;
      }),
    };
  }),
}));
vi.mock('@bike4mind/fab-pipeline', () => ({ ensureAtlasVectorSearchIndexes: step('vectorSearch') }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { STAGE: 'pr1', MONGODB_URI: 'mongodb://db/%STAGE%' },
}));
vi.mock('@bike4mind/server-utils/utils/logger', () => ({ contextToLogs: () => ({}) }));
vi.mock('@bike4mind/server-utils/dataSubject/registry/index', () => {
  registryLoaded();
  return {};
});

const context = {} as Context;
const failure = (model: string, code?: number) => ({
  model,
  collection: `${model.toLowerCase()}s`,
  index: 'key_1',
  ...(code !== undefined && { code }),
  message: 'index build failed',
});

describe('DatabaseMigrator handlers', () => {
  beforeEach(() => {
    calls.length = 0;
    state.migrationError = undefined;
    state.failed = [];
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loads the data-subject registry so models outside the database barrel are synced too', async () => {
    await import('./manageDatabase');
    expect(registryLoaded).toHaveBeenCalled();
  });

  it('updateDatabase creates collections before migrating, then builds indexes and seeds the catalogs', async () => {
    const { updateDatabase } = await import('./manageDatabase');
    const { connectDB, createModelCollections, createModelIndexes } = await import('@bike4mind/database');

    await updateDatabase({}, context);

    expect(calls).toEqual(['connect', 'collections', 'migrations', 'vectorSearch', 'indexes', 'catalogSeed']);
    expect(connectDB).toHaveBeenCalledWith('mongodb://db/pr1', undefined, { socketTimeoutMS: 0 });
    expect(createModelCollections).toHaveBeenCalledWith(odm, expect.anything());
    expect(createModelIndexes).toHaveBeenCalledWith(odm, expect.anything());
  });

  it('createDatabase creates collections before seeding and builds indexes after the migrations', async () => {
    const { createDatabase } = await import('./manageDatabase');

    await createDatabase({}, context);

    expect(calls).toEqual(['connect', 'collections', 'seed', 'migrations', 'vectorSearch', 'indexes', 'catalogSeed']);
  });

  it('logs a failed migration before building indexes, then still fails with the migration error', async () => {
    const { updateDatabase } = await import('./manageDatabase');
    const migrationError = new Error('lease held by another deploy');
    state.migrationError = migrationError;
    state.failed = [failure('AnalyticsDaily')];
    vi.spyOn(Logger.prototype, 'error').mockImplementation((message: unknown, meta: unknown) => {
      if (message === 'Migration failed; building indexes before rethrowing') {
        expect(meta).toEqual({ error: migrationError });
        calls.push('migrationLogged');
      }
    });

    await expect(updateDatabase({}, context)).rejects.toBe(migrationError);
    expect(calls).toEqual(['connect', 'collections', 'migrations', 'migrationLogged', 'indexes', 'catalogSeed']);
  });

  it('fails the deploy when an analytics rollup index fails to build, after building the rest', async () => {
    const { updateDatabase } = await import('./manageDatabase');
    state.failed = [failure('SomeModel', 11000), failure('AnalyticsUserDay', 11000)];

    await expect(updateDatabase({}, context)).rejects.toThrow('Required index builds failed: AnalyticsUserDay.key_1');
    expect(calls).toContain('catalogSeed');
  });

  it('only warns for other models and for analytics index specs the server rejects', async () => {
    const { updateDatabase } = await import('./manageDatabase');
    state.failed = [failure('SomeModel', 11000), failure('AnalyticsDaily', 67), failure('AnalyticsUserDay', 197)];

    await expect(updateDatabase({}, context)).resolves.toBeUndefined();
  });
});
