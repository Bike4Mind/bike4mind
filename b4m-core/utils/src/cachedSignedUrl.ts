import type { ICacheRepository } from '@bike4mind/common';
import type { BaseStorage } from '@bike4mind/fab-pipeline/storage';
import { signedUrlExpiresAt } from './signedUrlExpiry';

export async function getCachedSignedUrl(
  filePath: string,
  storage: BaseStorage,
  db: { caches: ICacheRepository }
): Promise<string> {
  const key = `cachedSignedUrl:${filePath}`;

  const cachedSignedUrl = await db.caches.findByKey(key);
  if (cachedSignedUrl) {
    return cachedSignedUrl.result as string;
  }

  const expiryInSeconds = 3600; // 1 hour
  const signedUrl = await storage.getSignedUrl(filePath, 'get', { expiresIn: expiryInSeconds });
  const expiresAt = signedUrlExpiresAt(signedUrl, expiryInSeconds);
  await db.caches.createOrUpdate({ key, result: signedUrl, expiresAt });
  return signedUrl;
}
