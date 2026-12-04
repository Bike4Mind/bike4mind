import { realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { PRODUCT_BRAND_FILE_PATH, type ProductBrandFrontmatter } from '@bike4mind/common';
import type { ProjectTrustStore } from '../skills/ProjectTrustStore';
import { loadProductBrand } from './brand';
import { productIdFor, type MarketingStore } from './MarketingStore';

export type DiscoveredProduct = {
  id: string;
  root: string;
  brand?: ProductBrandFrontmatter;
  /** Why the brand file did not load; empty when `brand` is set. */
  brandErrors: string[];
};

async function hasBrandFile(root: string): Promise<boolean> {
  try {
    return (await stat(join(root, PRODUCT_BRAND_FILE_PATH))).isFile();
  } catch {
    return false;
  }
}

async function realRootOf(root: string): Promise<string | null> {
  try {
    return await realpath(root);
  } catch {
    return null;
  }
}

/**
 * Trusted projects that carry a brand file. A product whose file is invalid is still listed (with
 * `brandErrors`) so the Products panel can show what to fix; one bad file never hides the others.
 * The id is productIdFor(real root), the same helper the store keys products by; a root the store
 * already knows keeps the id it is stored under.
 */
export async function discoverProducts(
  trust: Pick<ProjectTrustStore, 'list'>,
  store: MarketingStore
): Promise<DiscoveredProduct[]> {
  const known = Object.entries(store.current().products);
  const seen = new Set<string>();
  const found: DiscoveredProduct[] = [];

  for (const root of await trust.list()) {
    const realRoot = await realRootOf(root);
    if (!realRoot || !(await hasBrandFile(realRoot))) continue;
    const id =
      known.find(([, record]) => record.root === root || record.root === realRoot)?.[0] ?? productIdFor(realRoot);
    if (seen.has(id)) continue;
    seen.add(id);

    const loaded = await loadProductBrand(realRoot);
    found.push(
      loaded.ok ? { id, root, brand: loaded.brand, brandErrors: [] } : { id, root, brandErrors: loaded.errors }
    );
  }
  return found;
}
