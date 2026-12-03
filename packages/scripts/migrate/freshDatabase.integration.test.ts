import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createModelCollections, createModelIndexes, Migration } from '@bike4mind/database';
import { configureSecretsAtRest } from '@bike4mind/utils/security';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../database/src/__test__/createMongoServer';
// The models the DatabaseMigrator registers beyond the @bike4mind/database barrel.
import '@bike4mind/server-utils/dataSubject/registry/index';
import { AvailableMigrations } from './migrations';
import { selectPending } from './migrationManager';

// These read SST resources, which no migration needs on an empty database; any upload there is a bug.
vi.mock('../utils/config', () => ({ Config: {} }));
vi.mock('../seeders', () => ({ seeders: [] }));
vi.mock('./legacyQuestPlanArchiveStorage', () => {
  const unexpected = () => {
    throw new Error('a migration reached the files bucket on an empty database');
  };
  return { filesArchiveStorage: () => ({ upload: unexpected, generateSignedUrl: unexpected, overwrite: unexpected }) };
});

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
// The whole chain runs in one test.
const EVERY_MIGRATION = { timeout: MONGO_TEST_TIMEOUT_MS * 5 };

const logger = { info: vi.fn(), warn: vi.fn() };
let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  // The migrator's connectDB loads the at-rest keyring; "no key" stands in for it here.
  configureSecretsAtRest(undefined);
  server = await createMongoServer();
  // As apps/workers/src/database/manageDatabase.ts connects: no on-connect collection or index work.
  await mongoose.connect(server.getUri('fresh-migrations'), { autoIndex: false, autoCreate: false });
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

// The DatabaseMigrator order on a new database: collections, then every migration, then the schema indexes. Runs each
// migration itself, not through MigrationManager.up(), so one failure does not hide the rest.
it('runs every migration on an empty database before any schema index exists', EVERY_MIGRATION, async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  await createModelCollections(mongoose, logger);

  const startedAt = new Date();
  const failures: string[] = [];
  const waiting: typeof AvailableMigrations = [];
  const runOne = async (migration: (typeof AvailableMigrations)[number], runStartedAt: Date) => {
    try {
      const result = await migration.up({ startedAt: runStartedAt });
      if (result?.incomplete) return result.reason ?? 'incomplete';
      // Recorded as MigrationManager records it; some migrations wait on an earlier one's record.
      await Migration.create({ id: migration.id, name: migration.name });
    } catch (error) {
      failures.push(`${migration.id} ${migration.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return null;
  };
  for (const migration of selectPending(AvailableMigrations, new Set(), null)) {
    if ((await runOne(migration, startedAt)) !== null) waiting.push(migration);
  }
  // A migration that waits on an earlier run's record finishes in a later migrator run, as in a deploy.
  const laterRun = new Date(Date.now() + 1000);
  for (const migration of waiting) {
    const reason = await runOne(migration, laterRun);
    if (reason !== null) failures.push(`${migration.id} ${migration.name}: incomplete (${reason})`);
  }
  expect(failures, 'these migrations fail on a fresh database').toEqual([]);

  const { failed } = await createModelIndexes(mongoose, logger);
  expect(
    failed.map(({ model, index, code, codeName, message }) => `${model}.${index} (${code} ${codeName}): ${message}`),
    'schema indexes the server rejected on a fresh database'
  ).toEqual([]);
});
