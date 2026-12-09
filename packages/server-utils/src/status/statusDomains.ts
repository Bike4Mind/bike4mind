import { probeStatusDomain, productStatusPageUrl, STATUS_DOMAIN_MARKER_HEADER } from '@bike4mind/status-kit';
import type { StatusDomainCheckDoc, StatusProductDoc } from '@bike4mind/common/status';
import { StatusProduct } from '@bike4mind/database';

const MAX_DETAIL_LENGTH = 500;

export interface StatusDomainCheckDeps {
  /** Must refuse private addresses: the hosts are typed in by admins. */
  fetch: typeof fetch;
  statusPage: string;
  timeoutMs?: number;
  now?: () => Date;
}

/** False when the status page is not a hosted site with a bare https origin, so no domain can point at it. */
export function canCheckStatusDomains(statusPage: string): boolean {
  try {
    productStatusPageUrl({ product: 'any-product', statusPage });
    return true;
  } catch {
    return false;
  }
}

function pointsAt(location: string | null, origin: string): boolean {
  if (location === null) return false;
  try {
    return new URL(location).origin === origin;
  } catch {
    return false;
  }
}

/** Probes one host per STATUS_DOMAIN.md in status-kit. Throws TypeError on a bad host, slug or status page. */
export async function checkStatusDomain(
  host: string,
  productSlug: string,
  deps: StatusDomainCheckDeps
): Promise<StatusDomainCheckDoc> {
  const seen: { location: string | null; marker: string | null } = { location: null, marker: null };
  const recording: typeof fetch = async (input, init) => {
    const response = await deps.fetch(input, init);
    seen.location = response.headers.get('location');
    seen.marker = response.headers.get(STATUS_DOMAIN_MARKER_HEADER);
    return response;
  };
  const check = await probeStatusDomain(
    host,
    { product: productSlug, statusPage: deps.statusPage },
    { fetch: recording, ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }) }
  );
  const at = deps.now ? deps.now() : new Date();
  if (check.verified) return { at, verified: true, redirectsHere: true };
  return {
    at,
    verified: false,
    reason: check.reason,
    detail: check.detail.slice(0, MAX_DETAIL_LENGTH),
    redirectsHere: seen.marker !== null || pointsAt(seen.location, new URL(deps.statusPage).origin),
  };
}

type ProductDomains = Pick<StatusProductDoc, 'key' | 'publicSlug' | 'statusDomains'>;

/**
 * Checks every status domain of the products not yet retired, stores each result on its domain and
 * returns tick warnings: a listed domain that fails, or a removed one that still redirects here.
 */
export async function runStatusDomainChecks(deps: StatusDomainCheckDeps): Promise<string[]> {
  const products = await StatusProduct.find({ retiredAt: { $exists: false }, 'statusDomains.0': { $exists: true } })
    .select('key publicSlug statusDomains')
    .lean<ProductDomains[]>();
  const jobs = products.flatMap(product => (product.statusDomains ?? []).map(domain => ({ product, domain })));
  if (jobs.length === 0) return [];
  if (!canCheckStatusDomains(deps.statusPage)) return ['status_domains_skipped:no_status_site'];
  if (deps.timeoutMs !== undefined && deps.timeoutMs <= 0) return ['status_domains_not_run:budget_exhausted'];

  const warnings: string[] = [];
  const checks = await Promise.all(
    jobs.map(({ product, domain }) =>
      checkStatusDomain(domain.host, product.publicSlug, deps).catch(error => {
        if (!(error instanceof TypeError)) throw error;
        warnings.push(`status_domain_invalid:${product.key}:${domain.host}`);
        return null;
      })
    )
  );
  const writes: Parameters<typeof StatusProduct.bulkWrite>[0] = [];
  jobs.forEach(({ product, domain }, index) => {
    const check = checks[index];
    if (!check) return;
    if (!domain.removedAt && !check.verified) {
      warnings.push(`status_domain_unverified:${product.key}:${domain.host}:${check.reason}`);
    }
    if (domain.removedAt && check.redirectsHere) {
      warnings.push(`status_domain_removed_redirecting:${product.key}:${domain.host}`);
    }
    writes.push({
      updateOne: {
        filter: { key: product.key, retiredAt: { $exists: false } },
        update: { $set: { 'statusDomains.$[domain].lastCheck': check } },
        arrayFilters: [{ 'domain.host': domain.host }],
      },
    });
  });
  if (writes.length > 0) await StatusProduct.bulkWrite(writes, { ordered: false });
  return warnings;
}
