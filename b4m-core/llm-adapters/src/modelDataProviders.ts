import type { IModelCatalogRow, IModelPrice } from '@bike4mind/common';

// Own entry so the database's connect can wire these without loading the adapters and their provider SDKs.
// index.ts reads the providers on every model-list build and drops its caches on each change.

/**
 * Optional model-list revision hook (packages/database/src/modelListRevision.ts). Every caller,
 * chat paths included, rebuilds once the shared revision moves, so a model the picker lists is
 * one chat accepts. Read at most once per REVISION_MEMO_MS per process.
 */
export type ModelListRevisionProvider = () => Promise<string | null>;

/**
 * Optional versioned-price-catalog hook. This package cannot depend on the
 * database, so the app layer injects a rows provider (one DB read per model
 * cache rebuild, i.e. per TTL window / cold start). Unset provider or a
 * failing fetch = adapter price literals, which keeps zero-config self-host
 * deployments working.
 */
export type ModelPriceRowsProvider = () => Promise<IModelPrice[]>;

/**
 * Optional model-catalog hook, the availability/capability twin of the price
 * provider above: this package cannot depend on the database, so the app layer
 * injects the rows-in-force reader. Unset provider or a failing fetch = the
 * adapter tables alone, which is exactly today's behavior.
 */
export type ModelCatalogProvider = () => Promise<IModelCatalogRow[]>;

export type ModelDataProviderKind = 'revision' | 'priceRows' | 'catalog';

const providers: {
  revision: ModelListRevisionProvider | null;
  priceRows: ModelPriceRowsProvider | null;
  catalog: ModelCatalogProvider | null;
} = { revision: null, priceRows: null, catalog: null };

export const modelDataProviders: Readonly<typeof providers> = providers;

const changeListeners = new Set<(kind: ModelDataProviderKind) => void>();

/** Returns an unsubscribe function. index.ts registers one to drop its caches. */
export function onModelDataProviderChange(listener: (kind: ModelDataProviderKind) => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

function notifyChange(kind: ModelDataProviderKind): void {
  for (const listener of changeListeners) listener(kind);
}

export function setModelListRevisionProvider(provider: ModelListRevisionProvider | null): void {
  providers.revision = provider;
  notifyChange('revision');
}

export function setModelPriceRowsProvider(provider: ModelPriceRowsProvider | null): void {
  providers.priceRows = provider;
  notifyChange('priceRows');
}

export function setModelCatalogProvider(provider: ModelCatalogProvider | null): void {
  providers.catalog = provider;
  notifyChange('catalog');
}

/** Whether a catalog provider is wired on THIS module instance; see esmWorkspacePackages.mjs in apps/client. */
export function hasModelCatalogProvider(): boolean {
  return providers.catalog !== null;
}
