import { cmpStr } from './compare';
import { isHttpsUrl } from './linkPolicy';
import { StatusProjectionError } from './project';
import type { StatusProductRuntime, StatusProductSiteDoc } from './registry';
import {
  MAX_PRODUCT_CHECKS,
  PRODUCT_CHECK_NAME_PATTERN,
  PublicEcosystemIndexSchema,
  PublicEcosystemProductSchema,
  type PublicEcosystemIndex,
  type PublicEcosystemIndexRow,
  type PublicEcosystemProduct,
} from './schemas.ecosystem';
import { STATUS_HARD_STALE_AFTER_SECONDS, STATUS_SCHEMA_VERSION, STATUS_STALE_AFTER_SECONDS } from './types';

export interface EcosystemProjectionInput {
  now: Date;
  seq: number;
  products: readonly StatusProductRuntime[];
  /** Hub components shown on the public page, by internal key. A dependency outside this list is left out. */
  hubComponents: readonly { key: string; publicSlug: string }[];
  /** Must match what the hub summary is projected with, so the product page and the hub agree on staleness. */
  staleAfterSeconds?: number;
  hardStaleAfterSeconds?: number;
}

export interface EcosystemProjectionDrop {
  file: 'product';
  /** Internal reference for the admin alert; never serialized into a public file. */
  ref: string;
  reason: string;
}

export interface ProjectedEcosystem {
  index: PublicEcosystemIndex;
  /** By public product slug. */
  products: Record<string, PublicEcosystemProduct>;
  dropped: EcosystemProjectionDrop[];
}

function iso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function refOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

const byOrderThenSlug = (a: { order: number; publicSlug: string }, b: { order: number; publicSlug: string }) =>
  a.order - b.order || cmpStr(a.publicSlug, b.publicSlug);

function publicSites(runtime: StatusProductRuntime, drops: EcosystemProjectionDrop[]) {
  const seen = new Set<string>();
  const sites: PublicEcosystemProduct['product']['sites'] = [];
  const live = runtime.product.sites.filter((site: StatusProductSiteDoc) => !site.retiredAt);
  for (const site of [...live].sort(byOrderThenSlug)) {
    const ref = `${refOf(runtime.product.key)}/${refOf(site.key)}`;
    if (seen.has(site.publicSlug)) {
      drops.push({ file: 'product', ref, reason: 'duplicate_site_slug' });
      continue;
    }
    if (!isHttpsUrl(site.url)) {
      drops.push({ file: 'product', ref, reason: 'site_url_invalid' });
      continue;
    }
    seen.add(site.publicSlug);
    sites.push({
      slug: site.publicSlug,
      name: site.name,
      url: site.url,
      order: site.order,
      state:
        runtime.siteStates && Object.prototype.hasOwnProperty.call(runtime.siteStates, site.key)
          ? runtime.siteStates[site.key]
          : 'unknown',
    });
  }
  return sites;
}

/**
 * Name and state only; a name outside the check-name rule or seen twice is left out rather than failing the product.
 * These come from the product's detailed tier, so naming a detail token publishes the check names on the status page.
 */
function publicChecks(runtime: StatusProductRuntime): PublicEcosystemProduct['product']['checks'] {
  const seen = new Set<string>();
  const checks: PublicEcosystemProduct['product']['checks'] = [];
  for (const check of runtime.checks ?? []) {
    if (typeof check.name !== 'string' || !PRODUCT_CHECK_NAME_PATTERN.test(check.name) || seen.has(check.name))
      continue;
    seen.add(check.name);
    checks.push({ name: check.name, state: check.state });
  }
  return checks.sort((a, b) => cmpStr(a.name, b.name)).slice(0, MAX_PRODUCT_CHECKS);
}

/**
 * Builds the ecosystem index and one summary per published product. Like projectPublicSnapshot,
 * public values are copied by name; egress, owners, notes, probe keys and internal keys never reach
 * the output. A product that fails the strict parse is dropped and reported; the rest publish.
 */
export function projectEcosystem(input: EcosystemProjectionInput): ProjectedEcosystem {
  if (Number.isNaN(input.now.getTime())) throw new StatusProjectionError('invalid now');
  const generatedAt = iso(input.now);
  const staleAfterSeconds = input.staleAfterSeconds ?? STATUS_STALE_AFTER_SECONDS;
  const hardStaleAfterSeconds = input.hardStaleAfterSeconds ?? STATUS_HARD_STALE_AFTER_SECONDS;
  const slugByKey = new Map(input.hubComponents.map(component => [component.key, component.publicSlug]));
  const dropped: EcosystemProjectionDrop[] = [];
  const products: Record<string, PublicEcosystemProduct> = {};
  const rows: PublicEcosystemIndexRow[] = [];
  const claimed = new Set<string>();

  const published = input.products
    .filter(({ product }) => product.lifecycle === 'published' && !product.retiredAt)
    .sort((a, b) => byOrderThenSlug(a.product, b.product));

  for (const runtime of published) {
    const { product } = runtime;
    const ref = refOf(product.key);
    if (claimed.has(product.publicSlug)) {
      dropped.push({ file: 'product', ref, reason: 'duplicate_slug' });
      continue;
    }
    claimed.add(product.publicSlug);
    const siteDrops: EcosystemProjectionDrop[] = [];
    let candidate: PublicEcosystemProduct;
    try {
      const dependsOn = [
        ...new Set(product.dependsOn.flatMap(key => (slugByKey.has(key) ? [slugByKey.get(key) as string] : []))),
      ].sort(cmpStr);
      candidate = {
        schemaVersion: STATUS_SCHEMA_VERSION,
        seq: input.seq,
        generatedAt,
        staleAfterSeconds,
        hardStaleAfterSeconds,
        product: {
          slug: product.publicSlug,
          name: product.name,
          description: product.description?.trim() || null,
          url: product.homepageUrl && isHttpsUrl(product.homepageUrl) ? product.homepageUrl : null,
          order: product.order,
          state: runtime.automaticState,
          dependsOn,
          sites: publicSites(runtime, siteDrops),
          checks: publicChecks(runtime),
        },
      };
    } catch {
      dropped.push({ file: 'product', ref, reason: 'malformed_record' });
      continue;
    }
    const parsed = PublicEcosystemProductSchema.safeParse(candidate);
    if (!parsed.success) {
      dropped.push({ file: 'product', ref, reason: 'schema_invalid' });
      continue;
    }
    dropped.push(...siteDrops);
    const summary = parsed.data;
    products[summary.product.slug] = summary;
    rows.push({
      slug: summary.product.slug,
      name: summary.product.name,
      order: summary.product.order,
      state: summary.product.state,
      url: summary.product.url,
      siteCount: summary.product.sites.length,
    });
  }

  const index = PublicEcosystemIndexSchema.safeParse({
    schemaVersion: STATUS_SCHEMA_VERSION,
    seq: input.seq,
    generatedAt,
    staleAfterSeconds,
    hardStaleAfterSeconds,
    products: rows,
  });
  // Rows come from summaries that already passed the strict parse, so only a bad seq or threshold lands here.
  if (!index.success) throw new StatusProjectionError('ecosystem index failed the strict schema');

  return { index: index.data, products, dropped };
}
