import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose, { Schema, type Mongoose } from 'mongoose';
import { createMongoServer } from './__test__/createMongoServer';
import { createModelCollections, createModelIndexes } from './modelStorageSync';
import './index';

let server: Awaited<ReturnType<typeof createMongoServer>>;
const logger = { info: vi.fn(), warn: vi.fn() };

beforeAll(async () => {
  server = await createMongoServer();
});
afterAll(async () => {
  await server.stop();
});
beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const indexesOf = async (odm: Mongoose, collection: string) =>
  Object.fromEntries(
    (await odm.connection.db!.collection(collection).indexes()).map(index => [String(index.name), index])
  );

describe('model collection and index sync on test models', () => {
  const odm = new mongoose.Mongoose();
  const accountSchema = new Schema({
    email: { type: String, unique: true },
    handle: String,
    expiresAt: Date,
    status: String,
    bio: String,
  });
  accountSchema.index({ handle: 1 }, { collation: { locale: 'en', strength: 2 }, name: 'handle_ci' });
  accountSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  accountSchema.index({ status: 1 }, { unique: true, partialFilterExpression: { status: 'primary' } });
  accountSchema.index({ bio: 'text' });
  const Account = odm.model('SyncAccount', accountSchema);
  const Ledger = odm.model('SyncLedger', new Schema({ ref: { type: String, unique: true } }));
  odm.model(
    'SyncLegacyLog',
    new Schema({ entry: { type: String, unique: true } }, { autoCreate: false, autoIndex: false })
  );

  beforeAll(async () => {
    // What a Lambda connect does now: no collection or index work of its own.
    await odm.connect(server.getUri('model-sync'), { autoIndex: false, autoCreate: false });
  });
  afterAll(async () => {
    await odm.disconnect();
  });
  beforeEach(async () => {
    await odm.connection.dropDatabase();
  });

  it('creates each missing collection and every schema index, and a second run creates nothing', async () => {
    await odm.connection.db!.createCollection('syncledgers');

    expect(await createModelCollections(odm, logger)).toEqual(['syncaccounts']);
    const result = await createModelIndexes(odm, logger);

    expect(result.failed).toEqual([]);
    expect(result.created.sort()).toEqual(
      [
        'syncaccounts.bio_text',
        'syncaccounts.email_1',
        'syncaccounts.expiresAt_1',
        'syncaccounts.handle_ci',
        'syncaccounts.status_1',
        'syncledgers.ref_1',
      ].sort()
    );
    const indexes = await indexesOf(odm, 'syncaccounts');
    expect(indexes.email_1).toMatchObject({ unique: true });
    expect(indexes.handle_ci).toMatchObject({ collation: expect.objectContaining({ locale: 'en', strength: 2 }) });
    expect(indexes.expiresAt_1).toMatchObject({ expireAfterSeconds: 0 });
    expect(indexes.status_1).toMatchObject({ unique: true, partialFilterExpression: { status: 'primary' } });

    expect(await createModelCollections(odm, logger)).toEqual([]);
    expect(await createModelIndexes(odm, logger)).toEqual({ created: [], failed: [] });
  });

  it('leaves a schema that sets autoCreate and autoIndex to false alone', async () => {
    await createModelCollections(odm, logger);
    expect(await odm.connection.db!.listCollections({ name: 'synclegacylogs' }).toArray()).toEqual([]);

    await odm.connection.db!.createCollection('synclegacylogs');
    await createModelIndexes(odm, logger);
    expect(Object.keys(await indexesOf(odm, 'synclegacylogs'))).toEqual(['_id_']);
  });

  it('keeps an index no schema declares', async () => {
    await odm.connection.db!.collection('syncaccounts').createIndex({ legacy: 1 });

    await createModelIndexes(odm, logger);

    expect(await indexesOf(odm, 'syncaccounts')).toHaveProperty('legacy_1');
  });

  it('logs and skips an index the server rejects, and builds the rest', async () => {
    await odm.connection.db!.collection('syncaccounts').createIndex({ email: 1 }, { name: 'email_1' });
    await Ledger.collection.insertMany([{ ref: 'a' }, { ref: 'a' }]);

    const result = await createModelIndexes(odm, logger);

    expect(result.failed).toEqual([
      expect.objectContaining({ model: 'SyncAccount', collection: 'syncaccounts', index: 'email_1', code: 86 }),
      expect.objectContaining({ model: 'SyncLedger', collection: 'syncledgers', index: 'ref_1', code: 11000 }),
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenLastCalledWith(
      'Model indexes synced with failures',
      expect.objectContaining({ failed: ['SyncAccount.email_1', 'SyncLedger.ref_1'] })
    );
    expect(result.created).toEqual(
      expect.arrayContaining(['syncaccounts.handle_ci', 'syncaccounts.status_1', 'syncaccounts.bio_text'])
    );
    expect((await indexesOf(odm, 'syncaccounts')).email_1).not.toHaveProperty('unique');
  });

  it('records a model whose indexes cannot be listed and goes on to the next', async () => {
    vi.spyOn(Account, 'diffIndexes').mockRejectedValueOnce(new Error('not authorized'));

    const result = await createModelIndexes(odm, logger);

    expect(result.failed).toEqual([expect.objectContaining({ model: 'SyncAccount', index: '*' })]);
    expect(result.created).toEqual(['syncledgers.ref_1']);
  });

  it('throws when the connection is lost', async () => {
    const lost = Object.assign(new Error('connection closed'), { name: 'MongoNetworkError' });
    vi.spyOn(Ledger, 'createIndexes').mockRejectedValueOnce(lost);

    await expect(createModelIndexes(odm, logger)).rejects.toBe(lost);
  });
});

describe('model collection and index sync on the @bike4mind/database registry', () => {
  beforeAll(async () => {
    await mongoose.connect(server.getUri('registry-sync'), { autoIndex: false, autoCreate: false });
  });
  afterAll(async () => {
    await mongoose.disconnect();
  });

  it('builds every registered schema index on an empty database', async () => {
    const collections = new Set(
      mongoose
        .modelNames()
        .map(name => mongoose.model(name))
        .filter(model => model.schema.get('autoCreate') !== false)
        .map(model => model.collection.collectionName)
    );

    expect((await createModelCollections(mongoose, logger)).length).toBe(collections.size);
    const { failed } = await createModelIndexes(mongoose, logger);

    // mongod rejects these specs (sparse with partialFilterExpression, $ne in a partial filter), so
    // mongoose's on-connect build never created them either.
    const knownInvalid = [
      'modals.generation_date_environment_unique',
      'modals.source_modal_id_unique',
      'modals.sync_query_index',
      'orggithubconnections.org_github_connection_org_id',
    ];
    const rejected = failed.filter(({ collection, index }) => !knownInvalid.includes(`${collection}.${index}`));
    expect(
      rejected.map(
        ({ model, collection, index, code, message }) => `${model} ${collection}.${index} (${code}): ${message}`
      ),
      'mongod rejected these schema indexes; fix the index spec'
    ).toEqual([]);
    expect(
      knownInvalid.filter(name => !failed.some(({ collection, index }) => `${collection}.${index}` === name)),
      'These indexes now build; remove them from knownInvalid'
    ).toEqual([]);
  });
});
