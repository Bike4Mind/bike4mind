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
  for (const migration of selectPending(AvailableMigrations, new Set(), null)) {
    try {
      const result = await migration.up({ startedAt });
      if (result?.incomplete) failures.push(`${migration.id} ${migration.name}: incomplete (${result.reason})`);
      // Recorded as MigrationManager records it; some migrations wait on an earlier one's record.
      else await Migration.create({ id: migration.id, name: migration.name });
    } catch (error) {
      failures.push(`${migration.id} ${migration.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  expect(failures, 'these migrations fail on a fresh database').toEqual([]);

  // mongod rejects these specs everywhere; packages/database/src/modelStorageSync.test.ts keeps the same list.
  const knownInvalid = [
    'modals.generation_date_environment_unique',
    'modals.source_modal_id_unique',
    'modals.sync_query_index',
    'orggithubconnections.org_github_connection_org_id',
  ];
  const { failed } = await createModelIndexes(mongoose, logger);
  expect(
    failed
      .filter(({ collection, index }) => !knownInvalid.includes(`${collection}.${index}`))
      .map(({ model, index, code, message }) => `${model}.${index} (${code}): ${message}`),
    'schema indexes that conflict with what the migrations built'
  ).toEqual([]);
});
