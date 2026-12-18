import { z } from 'zod';
import {
  displayedBaseState,
  ECOSYSTEM_INDEX_FILE,
  ecosystemProductFile,
  projectEcosystem,
  PUBLIC_SLUG_PATTERN,
  worstState,
  type DisplayState,
  type StatusComponentRuntime,
  type StatusProductDoc,
  type StatusProductRuntime,
} from '@bike4mind/common/status';
import { StatusProbeState, StatusProduct, StatusSnapshot } from '@bike4mind/database';
import type { IntervalTickEntry } from './intervals';
import type { ProductProbeView } from './productProbes';
import { productBadgeKey, productUnfurlKey, type PublicFile } from './publish/types';

const PRODUCT_FILE_PREFIX = 'ecosystem/products/';

/** Interval key of a product's history; a component key cannot hold a colon, so the two never collide. */
export const productIntervalKey = (productKey: string): string => `product:${productKey}`;

export interface DerivedProductState {
  /** Worst raw automatic state of the dependencies: what history records. */
  automaticState: DisplayState;
  /** Worst displayed base state of the dependencies, so a pin or suppression on one shows here too. */
  displayedState: DisplayState;
}

/** Null unless the product is hub-hosted and derived. Unknown or retired dependencies are ignored. */
export function deriveProductState(
  product: Pick<StatusProductDoc, 'hosting' | 'monitoring' | 'dependsOn'>,
  components: readonly StatusComponentRuntime[]
): DerivedProductState | null {
  if (product.hosting !== 'hub' || product.monitoring !== 'derived') return null;
  const byKey = new Map(components.map(runtime => [runtime.component.key, runtime]));
  const deps = [...new Set(product.dependsOn)].flatMap(key => byKey.get(key) ?? []);
  return {
    automaticState: worstState(deps.map(dep => dep.automaticState)),
    displayedState: worstState(
      deps.map(dep =>
        displayedBaseState({ automatic: dep.automaticState, pin: dep.activePin, suppressed: dep.suppressed })
      )
    ),
  };
}

const isListed = (product: StatusProductDoc) => product.lifecycle === 'published' && !product.retiredAt;

const PROBED_MODES: readonly string[] = ['contract', 'static', 'alias'];

/** A listed product with its stored probe state, when it is probed and has been run. */
export type ListedProduct = StatusProductDoc & { probe?: ProductProbeView };

/**
 * A derived product's sites run on the hub too, so they share its state; a probed product and its sites
 * take the product probe's state, unknown until it first runs.
 */
export function buildProductRuntimes(
  products: readonly ListedProduct[],
  components: readonly StatusComponentRuntime[]
): StatusProductRuntime[] {
  return products.map(product => {
    if (PROBED_MODES.includes(product.monitoring)) {
      const state = product.probe?.state ?? 'unknown';
      return {
        product,
        automaticState: state,
        siteStates: Object.fromEntries(product.sites.map(site => [site.key, state])),
        checks: product.probe?.checks ?? [],
      };
    }
    const derived = deriveProductState(product, components);
    if (!derived) {
      return { product, automaticState: product.monitoring === 'manual' ? 'operational' : 'unknown' };
    }
    const state = derived.displayedState;
    return {
      product,
      automaticState: state,
      siteStates: Object.fromEntries(product.sites.map(site => [site.key, state])),
    };
  });
}

/** History entries for listed products: derived ones from the raw dependency states, probed ones from their probe state. */
export function productIntervalEntries(
  products: readonly StatusProductDoc[],
  components: readonly StatusComponentRuntime[],
  views: ReadonlyMap<string, ProductProbeView> = new Map()
): IntervalTickEntry[] {
  return products.filter(isListed).flatMap(product => {
    const view = PROBED_MODES.includes(product.monitoring) ? views.get(product.key) : undefined;
    const state = view?.state ?? deriveProductState(product, components)?.automaticState;
    return state ? [{ componentKey: productIntervalKey(product.key), monitoring: 'probed' as const, state }] : [];
  });
}

export async function loadListedProducts(): Promise<ListedProduct[]> {
  const products = await StatusProduct.find({ lifecycle: 'published', retiredAt: { $exists: false } }).lean<
    StatusProductDoc[]
  >();
  const probed = products.filter(product => PROBED_MODES.includes(product.monitoring));
  if (probed.length === 0) return products;
  const states = await StatusProbeState.find({
    probeKey: { $in: probed.map(product => productIntervalKey(product.key)) },
  })
    .select('probeKey state lastChangeAt lastResultAt lastErrorClass checks')
    .lean<(ProductProbeView & { probeKey: string })[]>();
  const byKey = new Map(states.map(({ probeKey, ...view }) => [probeKey, view]));
  return products.map(product => {
    const probe = PROBED_MODES.includes(product.monitoring) ? byKey.get(productIntervalKey(product.key)) : undefined;
    return probe ? { ...product, probe } : product;
  });
}

/** Probed products as the auto-draft step reads them. An alias only mirrors probes that already raise their own drafts. */
export function productDraftStates(
  products: readonly StatusProductDoc[],
  views: ReadonlyMap<string, ProductProbeView> = new Map()
): { key: string; name: string; state: DisplayState }[] {
  return products.filter(isListed).flatMap(product => {
    const view =
      product.monitoring === 'contract' || product.monitoring === 'static' ? views.get(product.key) : undefined;
    return view ? [{ key: product.key, name: product.name, state: view.state }] : [];
  });
}

export interface EcosystemFiles {
  /** Product summaries, then the index. */
  files: PublicFile[];
  warnings: string[];
}

/** Only public hub rows are named as dependencies; the hub's own files never read these. */
export function buildEcosystemFiles(input: {
  now: Date;
  seq: number;
  products: readonly ListedProduct[];
  components: readonly StatusComponentRuntime[];
  /** The hub summary's own thresholds, so a product file and the hub agree on when it is stale. */
  staleness?: { staleAfterSeconds: number; hardStaleAfterSeconds: number };
}): EcosystemFiles {
  const projected = projectEcosystem({
    now: input.now,
    seq: input.seq,
    staleAfterSeconds: input.staleness?.staleAfterSeconds,
    hardStaleAfterSeconds: input.staleness?.hardStaleAfterSeconds,
    products: buildProductRuntimes(input.products, input.components),
    hubComponents: input.components
      .filter(runtime => runtime.component.visibility === 'public')
      .map(runtime => ({ key: runtime.component.key, publicSlug: runtime.component.publicSlug })),
  });
  const files: PublicFile[] = [
    ...Object.keys(projected.products)
      .sort()
      .map<PublicFile>(slug => ({
        kind: 'ecosystemProduct',
        key: ecosystemProductFile(slug),
        data: projected.products[slug],
      })),
    { kind: 'ecosystemIndex', key: ECOSYSTEM_INDEX_FILE, data: projected.index },
  ];
  return { files, warnings: projected.dropped.map(drop => `dropped_ecosystem:${drop.ref}:${drop.reason}`) };
}

/** Stored product summaries this publish no longer writes: unpublished, retired or renamed products. */
export async function staleProductKeys(written: readonly PublicFile[]): Promise<string[]> {
  const keep = new Set(written.map(file => file.key));
  const stored = await StatusSnapshot.find({ key: { $regex: `^${PRODUCT_FILE_PREFIX}` } })
    .select('key')
    .lean<{ key: string }[]>();
  // Feeds, badges and unfurl stubs live only in the bucket, so they are found through their product file.
  return stored
    .map(doc => doc.key)
    .filter(key => !keep.has(key))
    .flatMap(key => {
      const slug = productSlugOf(key);
      return slug === undefined
        ? [key]
        : [
            key,
            ...PRODUCT_FEED_EXTENSIONS.map(extension => `${PRODUCT_FILE_PREFIX}${slug}.${extension}`),
            productBadgeKey(slug),
            productUnfurlKey(slug),
          ];
    });
}

const PRODUCT_FEED_EXTENSIONS = ['atom', 'rss'] as const;
const SLUG_SOURCE = PUBLIC_SLUG_PATTERN.source.replace(/^\^|\$$/g, '');
const PRODUCT_KEY = new RegExp(
  `^ecosystem/(?:products/(${SLUG_SOURCE})\\.(?:json|atom|rss)|badges/(${SLUG_SOURCE})\\.svg|` +
    `unfurl/(${SLUG_SOURCE})\\.html)$`
);

/** The product slug a product file, feed, badge or unfurl key belongs to. */
function productSlugOf(key: string): string | undefined {
  const match = PRODUCT_KEY.exec(key);
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

const EcosystemDeleteKeys = z.array(z.string().regex(PRODUCT_KEY));

/** Current product writes cancel old deletion intent before any publisher receives the batch. */
export function planEcosystemDeletes(input: {
  pendingKeys: readonly string[];
  staleKeys: readonly string[];
  files: readonly PublicFile[];
}): string[] {
  // A written product file cancels pending deletes of its bucket-only siblings, whether or not this run rebuilt them.
  const active = new Set(
    input.files.filter(file => file.kind === 'ecosystemProduct').map(file => productSlugOf(file.key))
  );
  const keys = EcosystemDeleteKeys.parse([...input.pendingKeys, ...input.staleKeys]);
  return [...new Set(keys)].filter(key => !active.has(productSlugOf(key))).sort();
}
