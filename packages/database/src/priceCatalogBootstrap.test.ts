import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock every collaborator so the module-level wiring latch is the only thing
// under test; no mongoose or real backend is touched.
const baseConnectDB = vi.fn();
const setModelPriceRowsProvider = vi.fn();
const setModelCatalogProvider = vi.fn();
const setModelListRevisionProvider = vi.fn();
const readModelListRevision = vi.fn();
const priceRowsInForce = vi.fn();
const catalogRowsInForce = vi.fn();
const seedModelPrices = vi.fn();
const seedModelCatalog = vi.fn();
const assertUniqueIndexes = vi.fn();
const ModelCatalog = { modelName: 'ModelCatalog' };
const ModelDiscoveryState = { modelName: 'ModelDiscoveryState' };
const DataLakeModel = { modelName: 'DataLake' };
const ModelPrice = { modelName: 'ModelPrice' };

// vi.resetModules() in freshConnectDB gives the module under test its own Logger, so mock it rather than spy on it.
const logWarn = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/observability', () => ({ Logger: { warn: logWarn, info: vi.fn() } }));
vi.mock('@bike4mind/db-core', () => ({ connectDB: baseConnectDB }));
vi.mock('@bike4mind/llm-adapters/modelDataProviders', () => ({
  setModelPriceRowsProvider,
  setModelCatalogProvider,
  setModelListRevisionProvider,
}));
vi.mock('./modelListRevision', () => ({ readModelListRevision }));
vi.mock('./models/billing/ModelPriceModel', () => ({
  modelPriceRepository: { rowsInForce: priceRowsInForce },
  ModelPrice,
}));
vi.mock('./models/ai/ModelCatalogModel', () => ({
  modelCatalogRepository: { rowsInForce: catalogRowsInForce },
  ModelCatalog,
}));
vi.mock('./models/ai/ModelDiscoveryStateModel', () => ({ ModelDiscoveryState }));
vi.mock('./models/ai/DataLakeModel', () => ({ DataLakeModel }));
vi.mock('./utils/uniqueIndexes', () => ({ assertUniqueIndexes }));
vi.mock('./seeds/seedModelPrices', () => ({ seedModelPrices }));
vi.mock('./seeds/seedModelCatalog', () => ({ seedModelCatalog }));

async function freshConnectDB() {
  // The wired-once latch is module state; a fresh import isolates each test.
  vi.resetModules();
  const { connectDB } = await import('./priceCatalogBootstrap');
  return connectDB;
}

/** Let the detached seeding promise settle before asserting on its effects. */
const flushSeeding = () => new Promise(resolve => setImmediate(resolve));

describe('priceCatalogBootstrap.connectDB', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    baseConnectDB.mockResolvedValue('connection');
    seedModelPrices.mockResolvedValue({ inserted: 0, skipped: 0 });
    seedModelCatalog.mockResolvedValue({ inserted: 0, skipped: 0 });
    assertUniqueIndexes.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('wires both providers and seeds exactly once across repeated connects', async () => {
    const connectDB = await freshConnectDB();
    await expect(connectDB('mongodb://x')).resolves.toBe('connection');
    await connectDB('mongodb://x');
    await flushSeeding();

    expect(setModelCatalogProvider).toHaveBeenCalledTimes(1);
    expect(setModelPriceRowsProvider).toHaveBeenCalledTimes(1);
    expect(setModelListRevisionProvider).toHaveBeenCalledTimes(1);
    expect(setModelListRevisionProvider).toHaveBeenCalledWith(readModelListRevision);
    expect(seedModelCatalog).toHaveBeenCalledTimes(1);
    expect(seedModelPrices).toHaveBeenCalledTimes(1);
    expect(baseConnectDB).toHaveBeenCalledTimes(2);

    await setModelCatalogProvider.mock.calls[0][0]();
    expect(catalogRowsInForce).toHaveBeenCalledTimes(1);
    await setModelPriceRowsProvider.mock.calls[0][0]();
    expect(priceRowsInForce).toHaveBeenCalledTimes(1);
  });

  it('passes connect option overrides through to db-core', async () => {
    const connectDB = await freshConnectDB();
    await connectDB('mongodb://x', undefined, { autoIndex: false, autoCreate: false });

    expect(baseConnectDB).toHaveBeenCalledWith('mongodb://x', undefined, { autoIndex: false, autoCreate: false });
  });

  it('seeds the catalog before prices, so a model row exists before a price row references it', async () => {
    const order: string[] = [];
    seedModelCatalog.mockImplementation(async () => {
      order.push('catalog');
      return { inserted: 0, skipped: 0 };
    });
    seedModelPrices.mockImplementation(async () => {
      order.push('prices');
      return { inserted: 0, skipped: 0 };
    });

    const connectDB = await freshConnectDB();
    await connectDB('mongodb://x');
    await flushSeeding();

    expect(order).toEqual(['catalog', 'prices']);
  });

  it('checks every unique index the seeds and discovery rely on before the first write', async () => {
    const order: string[] = [];
    assertUniqueIndexes.mockImplementation(async (model: { modelName: string }) => order.push(model.modelName));
    seedModelCatalog.mockImplementation(async () => {
      order.push('catalog-seed');
      return { inserted: 0, skipped: 0 };
    });

    const connectDB = await freshConnectDB();
    await connectDB('mongodb://x');
    await flushSeeding();

    expect(order).toEqual(['ModelCatalog', 'ModelDiscoveryState', 'DataLake', 'ModelPrice', 'catalog-seed']);
    expect(assertUniqueIndexes).toHaveBeenCalledWith(ModelCatalog, [{ modelId: 1, effectiveFrom: -1 }]);
    expect(assertUniqueIndexes).toHaveBeenCalledWith(ModelPrice, [{ modelId: 1, unit: 1, effectiveFrom: -1 }]);
  });

  const missingFor = (missing: object) => async (model: object) => {
    if (model === missing) throw new Error('unique index is not built yet');
  };

  it('skips the catalog seed without its unique index, and reports the catalog as unseeded', async () => {
    assertUniqueIndexes.mockImplementation(missingFor(ModelCatalog));

    vi.resetModules();
    const bootstrap = await import('./priceCatalogBootstrap');
    await bootstrap.connectDB('mongodb://x');
    await flushSeeding();

    expect(seedModelCatalog).not.toHaveBeenCalled();
    expect(seedModelPrices).toHaveBeenCalledTimes(1);
    await expect(bootstrap.whenCatalogSeeded()).resolves.toBe(false);
    expect(logWarn).toHaveBeenCalledWith(
      '[modelCatalog] unique index is missing; skipping the catalog seed',
      expect.objectContaining({ error: expect.any(Error) })
    );
  });

  it('retries a skipped seed on a connect a minute later, warning once while the index stays missing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    assertUniqueIndexes.mockImplementation(missingFor(ModelCatalog));
    const catalogChecks = () => assertUniqueIndexes.mock.calls.filter(([model]) => model === ModelCatalog).length;
    const minuteLater = () => vi.setSystemTime(Date.now() + 60_000);

    vi.resetModules();
    const bootstrap = await import('./priceCatalogBootstrap');
    await bootstrap.connectDB('mongodb://x');
    await flushSeeding();
    await bootstrap.connectDB('mongodb://x');
    await flushSeeding();
    expect(catalogChecks()).toBe(1);

    minuteLater();
    await bootstrap.connectDB('mongodb://x');
    await flushSeeding();

    expect(catalogChecks()).toBe(2);
    expect(logWarn).toHaveBeenCalledTimes(1);
    await expect(bootstrap.whenCatalogSeeded()).resolves.toBe(false);

    assertUniqueIndexes.mockResolvedValue(undefined);
    minuteLater();
    await bootstrap.connectDB('mongodb://x');
    await flushSeeding();

    expect(seedModelCatalog).toHaveBeenCalledTimes(1);
    expect(seedModelPrices).toHaveBeenCalledTimes(3);
    await expect(bootstrap.whenCatalogSeeded()).resolves.toBe(true);

    minuteLater();
    await bootstrap.connectDB('mongodb://x');
    await flushSeeding();
    expect(seedModelCatalog).toHaveBeenCalledTimes(1);
  });

  it('seedModelCatalogs starts only once the attempt in flight settles, and resolves to the catalog result', async () => {
    let release!: () => void;
    seedModelCatalog.mockImplementationOnce(
      () => new Promise(resolve => (release = () => resolve({ inserted: 0, skipped: 0 })))
    );

    vi.resetModules();
    const bootstrap = await import('./priceCatalogBootstrap');
    await bootstrap.connectDB('mongodb://x');
    await flushSeeding();
    const seeded = bootstrap.seedModelCatalogs();
    await flushSeeding();

    expect(assertUniqueIndexes).toHaveBeenCalledTimes(4);
    expect(seedModelCatalog).toHaveBeenCalledTimes(1);

    release();
    await expect(seeded).resolves.toBe(true);
    expect(assertUniqueIndexes).toHaveBeenCalledTimes(8);
    expect(seedModelCatalog).toHaveBeenCalledTimes(2);
    await expect(bootstrap.whenCatalogSeeded()).resolves.toBe(true);
  });

  it('skips the price seed without its unique index', async () => {
    assertUniqueIndexes.mockImplementation(missingFor(ModelPrice));

    const connectDB = await freshConnectDB();
    await connectDB('mongodb://x');
    await flushSeeding();

    expect(seedModelCatalog).toHaveBeenCalledTimes(1);
    expect(seedModelPrices).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(
      '[modelPriceCatalog] unique index is missing; skipping the price seed',
      expect.objectContaining({ error: expect.any(Error) })
    );
  });

  it('warns without blocking either seed when the DataLake unique index is missing', async () => {
    assertUniqueIndexes.mockImplementation(missingFor(DataLakeModel));

    const connectDB = await freshConnectDB();
    await expect(connectDB('mongodb://x')).resolves.toBe('connection');
    await flushSeeding();

    expect(seedModelCatalog).toHaveBeenCalledTimes(1);
    expect(seedModelPrices).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(
      expect.stringContaining('[dataLake] unique index is missing; concurrent lake creates'),
      expect.objectContaining({ error: expect.any(Error) })
    );
    expect(logWarn).not.toHaveBeenCalledWith(expect.stringContaining('skipping'), expect.anything());

    await connectDB('mongodb://x');
    await flushSeeding();
    expect(seedModelCatalog).toHaveBeenCalledTimes(1);
  });

  it('does not reject the connect when fire-and-forget seeding fails', async () => {
    const warn = logWarn;
    seedModelPrices.mockRejectedValue(new Error('mongo down'));

    const connectDB = await freshConnectDB();
    await expect(connectDB('mongodb://x')).resolves.toBe('connection');
    await flushSeeding();

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('seeding failed'),
      expect.objectContaining({ error: expect.any(Error) })
    );
  });

  it('still seeds prices when the catalog seed fails, and reports the catalog as unseeded', async () => {
    // The two collections have independent fallback tiers: a catalog write error
    // must not cost the whole process its price rows.
    const warn = logWarn;
    seedModelCatalog.mockRejectedValue(new Error('mongo down'));

    vi.resetModules();
    const bootstrap = await import('./priceCatalogBootstrap');
    await expect(bootstrap.connectDB('mongodb://x')).resolves.toBe('connection');
    await flushSeeding();

    expect(seedModelPrices).toHaveBeenCalledTimes(1);
    await expect(bootstrap.whenCatalogSeeded()).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('seeding failed'),
      expect.objectContaining({ error: expect.any(Error) })
    );
  });

  it('reports the catalog as seeded only when its seed actually completed', async () => {
    vi.resetModules();
    const bootstrap = await import('./priceCatalogBootstrap');
    await bootstrap.connectDB('mongodb://x');
    await flushSeeding();

    await expect(bootstrap.whenCatalogSeeded()).resolves.toBe(true);
  });

  it('reports the catalog as seeded when only the price seed fails', async () => {
    seedModelPrices.mockRejectedValue(new Error('mongo down'));

    vi.resetModules();
    const bootstrap = await import('./priceCatalogBootstrap');
    await bootstrap.connectDB('mongodb://x');
    await flushSeeding();

    await expect(bootstrap.whenCatalogSeeded()).resolves.toBe(true);
  });

  it('leaves the latch open when the underlying connect fails, so a retry still wires', async () => {
    baseConnectDB.mockRejectedValueOnce(new Error('refused'));

    const connectDB = await freshConnectDB();
    await expect(connectDB('mongodb://x')).rejects.toThrow('refused');
    expect(setModelCatalogProvider).not.toHaveBeenCalled();
    expect(setModelPriceRowsProvider).not.toHaveBeenCalled();

    await connectDB('mongodb://x');
    expect(setModelCatalogProvider).toHaveBeenCalledTimes(1);
    expect(setModelPriceRowsProvider).toHaveBeenCalledTimes(1);
  });

  it('whenCatalogSeeded resolves immediately with no bootstrap in flight, and only after the seed settles with one', async () => {
    vi.resetModules();
    const bootstrap = await import('./priceCatalogBootstrap');

    // Nothing in flight (connectDB never called): must not block callers, and
    // an already-seeded deployment is not an unseeded one.
    await expect(bootstrap.whenCatalogSeeded()).resolves.toBe(true);

    let release!: () => void;
    seedModelCatalog.mockImplementation(
      () => new Promise(resolve => (release = () => resolve({ inserted: 113, skipped: 0 })))
    );
    await bootstrap.connectDB('mongodb://x');

    // The discovery drivers await this: resolving before the seed settles is
    // the fresh-database race where a run plans against a half-inserted catalog.
    let settled = false;
    const waiter = bootstrap.whenCatalogSeeded().then(() => (settled = true));
    await flushSeeding();
    expect(settled).toBe(false);

    release();
    await waiter;
    expect(settled).toBe(true);
  });
});
