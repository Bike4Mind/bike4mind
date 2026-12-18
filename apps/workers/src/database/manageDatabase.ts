// Lambda event handlers for the ManageDatabase suite of SST scripts.
// createDatabase: runs when a new stack is created; seeds and migrates up.

import { MigrationManager } from '@bike4mind/scripts';
import {
  AnalyticsDaily,
  AnalyticsUserDay,
  connectDB,
  createModelCollections,
  createModelIndexes,
  getDB,
  seedModelCatalogs,
} from '@bike4mind/database';
import { ensureAtlasVectorSearchIndexes } from '@bike4mind/fab-pipeline';
import { Context } from 'aws-lambda';
import { Config } from '@bike4mind/server-utils/utils/config';
import { Logger } from '@bike4mind/observability';
import { contextToLogs } from '@bike4mind/server-utils/utils/logger';
// Registers every model the data-subject registry classifies, including those outside the
// @bike4mind/database barrel and overlay models, so the collection and index sync covers them.
import '@bike4mind/server-utils/dataSubject/registry/index';

// The rollup upserts rely on these models' unique indexes, so a failed build fails the deploy, as it always has.
const REQUIRED_INDEX_MODELS = new Set([AnalyticsUserDay.modelName, AnalyticsDaily.modelName]);
// CannotCreateIndex and InvalidIndexSpecificationOption: the spec itself is invalid, so no retry would build it.
const SPEC_REJECTIONS = new Set([67, 197]);

// A createIndexes on a large collection can outlast the default socket timeout.
const connect = () => connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE), undefined, { socketTimeoutMS: 0 });

async function syncIndexesAndSeed(logger: Logger): Promise<void> {
  const { failed } = await createModelIndexes(getDB(), logger);
  await seedModelCatalogs();
  const required = failed.filter(
    ({ model, code }) => REQUIRED_INDEX_MODELS.has(model) && !(code !== undefined && SPEC_REJECTIONS.has(code))
  );
  if (required.length > 0) {
    throw new Error(
      `Required index builds failed: ${required.map(({ model, index }) => `${model}.${index}`).join(', ')}`
    );
  }
}

// Indexes build even when a migration fails, so one failed or contended migration does not leave every later deploy's
// new indexes unbuilt; the migration's error is still what the deploy reports.
async function migrateThenSync(logger: Logger, migrate: () => Promise<void>): Promise<void> {
  let migrationFailed = false;
  let migrationError: unknown;
  try {
    await migrate();
  } catch (error) {
    migrationFailed = true;
    migrationError = error;
    // Logged now: a sync that runs into the Lambda timeout would otherwise never surface it.
    logger.error('Migration failed; building indexes before rethrowing', { error });
  }
  try {
    await syncIndexesAndSeed(logger);
  } catch (error) {
    if (!migrationFailed) throw error;
    logger.error('Index sync failed after a failed migration', { error });
  }
  if (migrationFailed) throw migrationError;
}

// On deploys that invoke these handlers, Lambdas connect with autoIndex/autoCreate off (db-core mongo.ts),
// so they create every model's collection before the migrations write and build every schema index after.
export const createDatabase = async (_event: unknown, context: Context) => {
  const logger = new Logger().withMetadata(contextToLogs(context));
  logger.log(`createDatabase: ${Config.STAGE}`);
  await connect();
  await createModelCollections(getDB(), logger);
  await migrateThenSync(logger, async () => {
    const manager = new MigrationManager(logger);
    await manager.seed();
    await manager.up(null);
    await ensureAtlasVectorSearchIndexes(getDB().connection, logger);
  });
};

// updateDatabase: runs when an existing stack is updated; migrates the schema.
export const updateDatabase = async (_event: unknown, context: Context) => {
  const logger = new Logger().withMetadata(contextToLogs(context));
  logger.log(`updateDatabase: ${Config.STAGE}`);
  await connect();
  await createModelCollections(getDB(), logger);
  await migrateThenSync(logger, async () => {
    await new MigrationManager(logger).up(null);
    await ensureAtlasVectorSearchIndexes(getDB().connection, logger);
  });
};

// deleteDatabase: runs when an existing stack is deleted; drops all collections and the database.
export const deleteDatabase = async (_event: unknown, context: Context) => {
  const logger = new Logger().withMetadata(contextToLogs(context));
  logger.log(`deleteDatabase: ${Config.STAGE}`);
  if (!Config.MONGODB_URI.includes('%STAGE%')) {
    return;
  }

  logger.log(`deleteDatabase: Dropping database for stage ${Config.STAGE}}`);
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE));
  const mongoose = getDB();
  const collections = await mongoose.connection.db!.collections();
  for (const collection of collections) {
    logger.log(`Dropping collection ${collection.collectionName}`);
    await collection.drop();
  }
  await mongoose.connection.db!.dropDatabase();
};
