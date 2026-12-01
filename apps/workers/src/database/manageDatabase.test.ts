import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'aws-lambda';

const { calls, odm, registryLoaded, step } = vi.hoisted(() => {
  const calls: string[] = [];
  return {
    calls,
    odm: { connection: { name: 'connection' } },
    registryLoaded: vi.fn(),
    step: (name: string) => vi.fn(async () => void calls.push(name)),
  };
});

vi.mock('@bike4mind/database', () => ({
  connectDB: step('connect'),
  getDB: () => odm,
  createModelCollections: step('collections'),
  createModelIndexes: step('indexes'),
}));
vi.mock('@bike4mind/scripts', () => ({
  MigrationManager: vi.fn(function () {
    return { seed: step('seed'), up: step('migrations') };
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

describe('DatabaseMigrator handlers', () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it('loads the data-subject registry so models outside the database barrel are synced too', async () => {
    await import('./manageDatabase');
    expect(registryLoaded).toHaveBeenCalled();
  });

  it('updateDatabase creates collections before migrating and builds indexes after', async () => {
    const { updateDatabase } = await import('./manageDatabase');
    const { createModelCollections, createModelIndexes } = await import('@bike4mind/database');

    await updateDatabase({}, context);

    expect(calls).toEqual(['connect', 'collections', 'migrations', 'vectorSearch', 'indexes']);
    expect(createModelCollections).toHaveBeenCalledWith(odm, expect.anything());
    expect(createModelIndexes).toHaveBeenCalledWith(odm, expect.anything());
  });

  it('createDatabase creates collections before seeding and builds indexes last', async () => {
    const { createDatabase } = await import('./manageDatabase');

    await createDatabase({}, context);

    expect(calls).toEqual(['connect', 'collections', 'seed', 'migrations', 'vectorSearch', 'indexes']);
  });
});
