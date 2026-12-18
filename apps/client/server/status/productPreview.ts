/**
 * Reads what a product page's link preview needs, from the same stored public projection that
 * GET /api/status/ecosystem/products/<slug>.json serves. Returns null wherever that route would answer
 * 404: a malformed slug, a configured status site, the page switched off, or no such product.
 */
import {
  LenientPublicEcosystemProductSchema,
  PUBLIC_SLUG_PATTERN,
  ecosystemProductFile,
  parsePublicFile,
  type PublicEcosystemProduct,
} from '@bike4mind/common/status';
import { connectDB } from '@bike4mind/database/connect';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { StatusSnapshot } from '@bike4mind/database/models/infra/ops/StatusSnapshotModel';
import { Logger } from '@bike4mind/observability';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { statusSiteConfigured } from '@bike4mind/server-utils/status/config';
import { Config } from '@bike4mind/server-utils/utils/config';
import { componentNamesOf } from '@bike4mind/server-utils/status/productUnfurl';
import type { ProductPreviewSource } from './productPreviewMetadata';

const logger = new Logger({ metadata: { service: 'statusProductPreview' } });

// The page render waits on this, so a slow database costs the preview, not the page.
const READ_DEADLINE_MS = 2_500;

async function storedBody(key: string): Promise<string | null> {
  const doc = await StatusSnapshot.findOne({ key }).select('body').lean<{ body: string } | null>();
  return doc?.body ?? null;
}

async function read(slug: string): Promise<ProductPreviewSource | null> {
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE));
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['statusPagePublicEnabled'], skipCache: true }
  );
  if (getSettingsValue('statusPagePublicEnabled', settings, false) !== true) return null;

  const [productBody, summaryBody] = await Promise.all([
    storedBody(ecosystemProductFile(slug)),
    storedBody('summary.json'),
  ]);
  if (!productBody || !summaryBody) return null;
  const product = LenientPublicEcosystemProductSchema.safeParse(JSON.parse(productBody));
  const summary = parsePublicFile('summary', JSON.parse(summaryBody), 'lenient');
  if (!product.success || !summary.ok) return null;

  return {
    file: product.data as PublicEcosystemProduct,
    page: summary.data.page,
    componentNames: componentNamesOf(summary.data),
  };
}

export async function readProductPreview(slug: string): Promise<ProductPreviewSource | null> {
  if (!PUBLIC_SLUG_PATTERN.test(slug) || statusSiteConfigured()) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('deadline')), READ_DEADLINE_MS);
  });
  try {
    return await Promise.race([read(slug), deadline]);
  } catch (error) {
    logger.warn('status product preview read failed', { errorClass: error instanceof Error ? error.name : 'unknown' });
    return null;
  } finally {
    clearTimeout(timer);
  }
}
