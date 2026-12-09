import type { Metadata } from 'next';
import { isHttpOrHttpsUrl, type PublicEcosystemProduct, type PublicSummary } from '@bike4mind/common/status';
import { productUnfurlDescription, productUnfurlTitle } from '@bike4mind/server-utils/status/productUnfurl';

export interface ProductPreviewSource {
  file: PublicEcosystemProduct;
  page: Pick<PublicSummary['page'], 'title' | 'appUrl'>;
  /** Component slug to display name, children included. */
  componentNames: ReadonlyMap<string, string>;
}

/**
 * Link-preview tags for one product page. Rendered per request, so unlike the hosted status site's cached
 * unfurl stub (packages/server-utils/src/status/productUnfurl.ts) it names the live state. Next escapes every
 * value it writes.
 */
export function productPreviewMetadata({ file, page, componentNames }: ProductPreviewSource, nowMs: number): Metadata {
  const title = productUnfurlTitle(file);
  const description = productUnfurlDescription(file, componentNames, nowMs);
  const appUrl = isHttpOrHttpsUrl(page.appUrl) ? page.appUrl.replace(/\/+$/, '') : null;
  const url = appUrl ? `${appUrl}/status/products/${file.product.slug}` : undefined;

  return {
    description,
    openGraph: { type: 'website', title, description, siteName: page.title, ...(url ? { url } : {}) },
    twitter: { card: 'summary', title, description },
    ...(url ? { alternates: { canonical: url } } : {}),
  };
}
