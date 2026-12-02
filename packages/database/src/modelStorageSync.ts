import type { Model, Mongoose, mongo } from 'mongoose';
import type { ILogger } from '@bike4mind/observability';
import { isConnectionLostError } from '@bike4mind/db-core';

type SyncLogger = Pick<ILogger, 'info' | 'warn'>;
type SchemaIndex = [Record<string, unknown>, Record<string, unknown>];

export interface IndexBuildFailure {
  model: string;
  collection: string;
  index: string;
  code?: number;
  codeName?: string;
  message: string;
}

export interface ModelIndexSyncResult {
  created: string[];
  failed: IndexBuildFailure[];
}

const indexName = ([keys, options]: SchemaIndex): string =>
  typeof options.name === 'string'
    ? options.name
    : Object.entries(keys)
        .map(([field, direction]) => `${field}_${String(direction)}`)
        .join('_');

const NAMESPACE_NOT_FOUND = 26;
const DUPLICATE_KEY = 11000;

const indexNames = async (model: Pick<Model<unknown>, 'listIndexes'>): Promise<Set<string>> => {
  const indexes: { name: string }[] = await model.listIndexes().catch((error: unknown) => {
    if ((error as { code?: unknown } | null)?.code === NAMESPACE_NOT_FOUND) return [];
    throw error;
  });
  return new Set(indexes.map(({ name }) => name).filter(name => name !== '_id_'));
};

const failure = (model: string, collection: string, index: string, error: unknown): IndexBuildFailure => {
  const { code, codeName } = (error ?? {}) as { code?: unknown; codeName?: unknown };
  return {
    model,
    collection,
    index,
    ...(typeof code === 'number' && { code }),
    ...(typeof codeName === 'string' && { codeName }),
    message: error instanceof Error ? error.message : String(error),
  };
};

/**
 * Creates the collection of every model registered on `odm` that does not exist yet, with its schema's
 * collection options, skipping schemas that set autoCreate: false. Returns the created collection names.
 */
export async function createModelCollections(odm: Mongoose, logger: SyncLogger): Promise<string[]> {
  const { db } = odm.connection;
  if (!db) throw new Error('createModelCollections needs an open connection');
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name));
  const created: string[] = [];
  for (const name of odm.modelNames()) {
    const model = odm.model(name);
    const collection = model.collection.collectionName;
    if (existing.has(collection) || model.schema.get('autoCreate') === false) continue;
    await model.createCollection();
    existing.add(collection);
    created.push(collection);
  }
  logger.info('Model collections synced', { models: odm.modelNames().length, created });
  return created;
}

/**
 * Builds the schema indexes the database lacks for every model on `odm` whose schema leaves autoIndex on, never
 * dropping one. An index the server rejects is logged and skipped; a lost connection throws.
 */
export async function createModelIndexes(odm: Mongoose, logger: SyncLogger): Promise<ModelIndexSyncResult> {
  const created: string[] = [];
  const failed: IndexBuildFailure[] = [];
  const record = (entry: IndexBuildFailure) => {
    failed.push(entry);
    // A duplicate key error (11000) message echoes the conflicting values, which can be user data.
    const { message: _message, ...withoutMessage } = entry;
    logger.warn('Index build failed', entry.code === DUPLICATE_KEY ? withoutMessage : entry);
  };

  for (const name of odm.modelNames()) {
    const model = odm.model(name);
    if (model.schema.get('autoIndex') === false) continue;
    const collection = model.collection.collectionName;
    try {
      const toCreate: SchemaIndex[] = (await model.diffIndexes({ indexOptionsToCreate: true })).toCreate;
      if (toCreate.length === 0) continue;
      // diffIndexes also lists some indexes the server already holds in an equivalent form (a compound
      // text index, `unique: false`), so `created` is what listIndexes gained, not what was requested.
      const before = await indexNames(model);
      for (const index of toCreate) {
        try {
          // Builds only `toCreate`, the way mongoose's own syncIndexes calls it; the typings omit the option.
          await model.createIndexes({ toCreate: [index] } as mongo.CreateIndexesOptions);
        } catch (error) {
          if (isConnectionLostError(error)) throw error;
          record(failure(name, collection, indexName(index), error));
        }
      }
      for (const added of await indexNames(model)) {
        if (!before.has(added)) created.push(`${collection}.${added}`);
      }
    } catch (error) {
      if (isConnectionLostError(error)) throw error;
      record(failure(name, collection, '*', error));
    }
  }

  const summary = { models: odm.modelNames().length, created };
  if (failed.length === 0) logger.info('Model indexes synced', { ...summary, failed: [] });
  else
    logger.warn('Model indexes synced with failures', { ...summary, failed: failed.map(f => `${f.model}.${f.index}`) });
  return { created, failed };
}
