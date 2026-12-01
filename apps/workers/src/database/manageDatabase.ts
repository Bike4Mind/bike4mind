// Lambda event handlers for the ManageDatabase suite of SST scripts.
// createDatabase: runs when a new stack is created; seeds and migrates up.

import { MigrationManager } from '@bike4mind/scripts';
import { connectDB, createModelCollections, createModelIndexes, getDB } from '@bike4mind/database';
import { ensureAtlasVectorSearchIndexes } from '@bike4mind/fab-pipeline';
import { Context } from 'aws-lambda';
import { Config } from '@bike4mind/server-utils/utils/config';
import { Logger } from '@bike4mind/observability';
import { contextToLogs } from '@bike4mind/server-utils/utils/logger';
// Registers every model the data-subject registry classifies, including those outside the
// @bike4mind/database barrel and overlay models, so the collection and index sync covers them.
import '@bike4mind/server-utils/dataSubject/registry/index';

// On deploys that invoke these handlers, Lambdas connect with autoIndex/autoCreate off (db-core mongo.ts),
// so they create every model's collection before the migrations write and build every schema index after.
export const createDatabase = async (_event: unknown, context: Context) => {
  const logger = new Logger().withMetadata(contextToLogs(context));
  logger.log(`createDatabase: ${Config.STAGE}`);
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE));
  await createModelCollections(getDB(), logger);
  const manager = new MigrationManager(logger);
  await manager.seed();
  await manager.up(null);
  await ensureAtlasVectorSearchIndexes(getDB().connection, logger);
  await createModelIndexes(getDB(), logger);
};

// updateDatabase: runs when an existing stack is updated; migrates the schema.
export const updateDatabase = async (_event: unknown, context: Context) => {
  const logger = new Logger().withMetadata(contextToLogs(context));
  logger.log(`updateDatabase: ${Config.STAGE}`);
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE));
  await createModelCollections(getDB(), logger);
  await new MigrationManager(logger).up(null);
  await ensureAtlasVectorSearchIndexes(getDB().connection, logger);
  await createModelIndexes(getDB(), logger);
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
