import { emailAssetRepository, type IEmailAsset } from '@bike4mind/database/models/infra/email/EmailAssetModel';
import { getAppFilesStorage } from '@bike4mind/server-utils/utils/storage/index';
import { appFileCdnPath, invalidateRouterPaths } from '@bike4mind/server-utils/services/cdn/invalidateRouterCdn';

// A purge runs in one request; one still marked after this long stopped partway and is safe to finish (ms).
export const EMAIL_ASSET_PURGE_STALE_MS = 10 * 60 * 1000;

export const isStalePurge = (asset: Pick<IEmailAsset, 'purgingAt'>, now = Date.now()): boolean =>
  asset.purgingAt !== null && now - new Date(asset.purgingAt).getTime() >= EMAIL_ASSET_PURGE_STALE_MS;

/**
 * Deletes a purging image's object, its CDN copy and then its record. Every step is safe to repeat, so a
 * purge that stopped partway can be finished by calling this again. `onObjectDeleteError` runs when the
 * object delete fails, before the error is rethrown; the delete may have removed some versions by then.
 */
export async function finishEmailAssetPurge(
  asset: Pick<IEmailAsset, '_id' | 'key'>,
  logger?: Parameters<typeof invalidateRouterPaths>[1]['logger'],
  onObjectDeleteError?: () => Promise<void>
): Promise<void> {
  try {
    await getAppFilesStorage().deletePermanently(asset.key);
  } catch (err) {
    await onObjectDeleteError?.();
    throw err;
  }
  const cdnPath = appFileCdnPath(asset.key);
  if (cdnPath) await invalidateRouterPaths([cdnPath], { label: 'email-asset', logger });
  await emailAssetRepository.deletePurging(String(asset._id));
}
