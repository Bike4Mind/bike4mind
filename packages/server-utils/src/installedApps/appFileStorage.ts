import type { S3Storage } from '@bike4mind/fab-pipeline/storage';
import type { installedAppService } from '@bike4mind/services';

type AppFileStorage = installedAppService.AppFileStorage;

// Bundle files are immutable and named by their hash, so any cache may keep them forever.
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** S3 answers a create-only write to an existing key with 412, or 409 while a racing write lands. */
function isExistingObjectError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { name, $metadata } = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return (
    name === 'PreconditionFailed' ||
    name === 'ConditionalRequestConflict' ||
    $metadata?.httpStatusCode === 412 ||
    $metadata?.httpStatusCode === 409
  );
}

/** Bundle file storage on the published-artifacts bucket, under `installed-apps/`. */
export function createAppFileStorage(storage: Pick<S3Storage, 'upload' | 'getSignedUrl'>): AppFileStorage {
  return {
    async putIfAbsent(key, body, contentType) {
      try {
        await storage.upload(Buffer.from(body), key, {
          ContentType: contentType,
          CacheControl: IMMUTABLE_CACHE_CONTROL,
          IfNoneMatch: '*',
        });
      } catch (error) {
        if (!isExistingObjectError(error)) throw error;
      }
    },
    signedGetUrl: (key, expiresInSeconds, contentType) =>
      storage.getSignedUrl(key, 'get', {
        expiresIn: expiresInSeconds,
        audience: 'browser',
        ResponseContentType: contentType,
      }),
  };
}
