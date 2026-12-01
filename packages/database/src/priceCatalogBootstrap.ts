import { connectDB as baseConnectDB } from '@bike4mind/db-core';
import {
  setModelCatalogProvider,
  setModelListRevisionProvider,
  setModelPriceRowsProvider,
} from '@bike4mind/llm-adapters/modelDataProviders';
import { ModelPrice, modelPriceRepository } from './models/billing/ModelPriceModel';
import { ModelCatalog, modelCatalogRepository } from './models/ai/ModelCatalogModel';
import { ModelDiscoveryState } from './models/ai/ModelDiscoveryStateModel';
import { DataLakeModel } from './models/ai/DataLakeModel';
import { readModelListRevision } from './modelListRevision';
import { seedModelCatalog } from './seeds/seedModelCatalog';
import { seedModelPrices } from './seeds/seedModelPrices';
import { Logger } from '@bike4mind/observability';
import { loadKeyringInBackground } from './security/loadKeyringFromResource';
import { assertUniqueIndexes, type IndexKeys } from './utils/uniqueIndexes';

let catalogWired = false;
let catalogSeedSettled: Promise<boolean> | null = null;
// Set when the last attempt skipped a seed for a missing unique index; a later connect tries again, at most
// once per SEED_RETRY_INTERVAL_MS, so an index that never builds does not cost every connect a recheck.
let seedRetryPending = false;
let lastSeedStartedAt = 0;
const SEED_RETRY_INTERVAL_MS = 60_000;
const warnedMissing = new Set<string>();

/**
 * Resolves once the boot-time catalog seed has settled, to whether the CATALOG
 * seed itself succeeded (never rejects). The discovery drivers await this before
 * their first run: on a fresh database the startup leg otherwise races
 * seedCatalogs() and plans against a half-inserted catalog - observed live as
 * aggregators joining 23 targets instead of 113. A failed seed resolves false,
 * because the same half-seeded catalog is what the run would then plan against,
 * as does a seed skipped for a missing unique index until a later connect seeds it.
 * Resolves immediately to true when no bootstrap is in flight, so callers on an
 * already-seeded deployment pay nothing.
 */
export const whenCatalogSeeded = (): Promise<boolean> => catalogSeedSettled ?? Promise.resolve(true);

/**
 * Whether `model` holds its unique index on `keys`, warning once per process while it does not. Where autoIndex is on
 * this awaits mongoose's build; where the DatabaseMigrator builds indexes, a worker that boots before it has built a
 * new one sees the index missing.
 */
async function uniqueIndexReady(
  label: string,
  model: Parameters<typeof assertUniqueIndexes>[0],
  keys: IndexKeys,
  consequence: string
) {
  try {
    await assertUniqueIndexes(model, [keys]);
    warnedMissing.delete(label);
    return true;
  } catch (error) {
    if (!warnedMissing.has(label)) Logger.warn(`[${label}] unique index is missing; ${consequence}`, { error });
    warnedMissing.add(label);
    return false;
  }
}

/**
 * Seed both collections, each independently: a catalog failure must not cancel
 * price seeding, or one transient write error would leave the process billing
 * from adapter literals for its whole lifetime. Catalog first only for ordering
 * on a fresh database (a model row before the price row referencing it) - the
 * price seed does not depend on the catalog seed's success. Discovery is
 * deliberately NOT triggered here - connectDB installs providers and seeds,
 * nothing more.
 *
 * Returns whether the catalog seed succeeded; see whenCatalogSeeded.
 */
async function seedCatalogs(): Promise<boolean> {
  // Before any write: both seeds resolve the concurrent-seeder race only by
  // catching E11000, which needs their unique index to already exist, and the
  // duplicates concurrent seeders would leave without it then block the build. The
  // discovery drivers gate on whenCatalogSeeded, so checking ModelDiscoveryState's
  // index here also puts it ahead of the first recordSighting upsert. DataLakeModel
  // is checked only to make a failed build loud: legacy same-creator-prefix
  // duplicates fail it (packages/scripts/migrate/check-datalake-prefix-dupes.ts).
  const [catalogIndexed, , , pricesIndexed] = await Promise.all([
    uniqueIndexReady('modelCatalog', ModelCatalog, { modelId: 1, effectiveFrom: -1 }, 'skipping the catalog seed'),
    uniqueIndexReady(
      'modelDiscoveryState',
      ModelDiscoveryState,
      { modelId: 1 },
      'concurrent discovery runs may duplicate rows'
    ),
    uniqueIndexReady(
      'dataLake',
      DataLakeModel,
      { createdByUserId: 1, fileTagPrefix: 1 },
      'concurrent lake creates may duplicate a file tag prefix'
    ),
    uniqueIndexReady(
      'modelPriceCatalog',
      ModelPrice,
      { modelId: 1, unit: 1, effectiveFrom: -1 },
      'skipping the price seed'
    ),
  ]);

  let catalogSeeded = catalogIndexed;
  if (catalogIndexed) {
    try {
      const catalog = await seedModelCatalog(modelCatalogRepository);
      if (catalog.inserted > 0) Logger.info('[modelCatalog] seeded catalog rows', { inserted: catalog.inserted });
    } catch (error) {
      catalogSeeded = false;
      Logger.warn('[modelCatalog] catalog seeding failed; adapter tables remain the fallback', { error });
    }
  }

  if (pricesIndexed) {
    try {
      const prices = await seedModelPrices(modelPriceRepository);
      if (prices.inserted > 0) Logger.info('[modelPriceCatalog] seeded price rows', { inserted: prices.inserted });
    } catch (error) {
      Logger.warn('[modelPriceCatalog] price seeding failed; adapter literals remain the fallback', { error });
    }
  }

  seedRetryPending = !catalogIndexed || !pricesIndexed;
  return catalogSeeded;
}

function startSeed(): Promise<boolean> {
  seedRetryPending = false;
  lastSeedStartedAt = Date.now();
  // seedCatalogs catches per collection; this catch only keeps the
  // fire-and-forget promise from ever rejecting, which whenCatalogSeeded's
  // callers rely on.
  catalogSeedSettled = seedCatalogs().catch((error: unknown) => {
    Logger.warn('[modelCatalog] seeding failed unexpectedly; adapter tables remain the fallback', { error });
    return false;
  });
  return catalogSeedSettled;
}

/**
 * Runs both seeds now, after any attempt in flight, and resolves like whenCatalogSeeded. The DatabaseMigrator calls it
 * once it has built the indexes, so a fresh stage gets its rows without waiting for a request.
 */
export async function seedModelCatalogs(): Promise<boolean> {
  await catalogSeedSettled;
  return startSeed();
}

/**
 * connectDB with one-time catalog bootstrap. Every server context that bills
 * (API routes, queue handlers, the chat-completion service, websocket handlers,
 * cron jobs) reaches Mongo through this export, so wiring here - rather than per
 * entry point - is what guarantees no settlement path bills from stale adapter
 * literals and no picker reads a stale model list. After the first successful
 * connect it (a) injects the model-catalog and price rows providers into
 * getAvailableModels and (b) self-seeds both collections (append-only,
 * race-safe, operator rows always win). Fire-and-forget: a seeding failure
 * degrades that collection to its adapter fallback, never blocks a request and
 * never stops the other collection from seeding.
 *
 * Known limitation, unchanged from the price-only version: the latch is set
 * before the async seed resolves, so a failed seed is never retried in-process.
 * Acceptable for the same reason - the next process boot retries and the
 * fallback tier is correct meanwhile. A seed skipped for a missing unique index
 * is the exception: a connect at least a minute after that attempt started tries again.
 *
 * Tests use the unwrapped connectDB via packages/database/src/utils/mongo so
 * in-memory suites are not seeded and no global provider leaks across tests.
 */
export const connectDB: typeof baseConnectDB = async (url, logger, overrides) => {
  const result = await baseConnectDB(url, logger, overrides);
  // Every call: a no-op once loaded, and it retries a failed KMS unwrap. The static keys are set
  // synchronously before the provider is touched, so the connection does not wait on KMS; a failure
  // is logged, not thrown (v1/v2 reads keep working), and retried on the next connect.
  loadKeyringInBackground(logger);
  if (!catalogWired) {
    catalogWired = true;
    setModelCatalogProvider(() => modelCatalogRepository.rowsInForce());
    setModelPriceRowsProvider(() => modelPriceRepository.rowsInForce());
    setModelListRevisionProvider(readModelListRevision);
    startSeed();
  } else if (seedRetryPending && Date.now() - lastSeedStartedAt >= SEED_RETRY_INTERVAL_MS) {
    startSeed();
  }
  return result;
};
