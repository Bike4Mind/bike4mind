import type { S3Storage } from '@bike4mind/fab-pipeline/storage';
import type { installedAppService } from '@bike4mind/services';

type AppFileStorage = installedAppService.AppFileStorage;

// Bundle files are immutable and named by their hash, so any cache may keep them forever.
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

const RACING_WRITE_RETRY_DELAY_MS = 250;

function httpStatus(error: unknown): { name?: unknown; status?: unknown } {
  if (typeof error !== 'object' || error === null) return {};
  const { name, $metadata } = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return { name, status: $metadata?.httpStatusCode };
}

/** A create-only write to an existing key answers 412: the object is present. */
function isExistingObjectError(error: unknown): boolean {
  const { name, status } = httpStatus(error);
  return name === 'PreconditionFailed' || status === 412;
}

/** A 409 only means a racing conditional write is in flight, so the object may still fail to land. */
function isRacingWriteError(error: unknown): boolean {
  const { name, status } = httpStatus(error);
  return name === 'ConditionalRequestConflict' || status === 409;
}

/** Bundle file storage on the published-artifacts bucket, under `installed-apps/`. */
export function createAppFileStorage(storage: Pick<S3Storage, 'upload' | 'getSignedUrl'>): AppFileStorage {
  return {
    async putIfAbsent(key, body, contentType) {
      const write = () =>
        storage.upload(Buffer.from(body), key, {
          ContentType: contentType,
          CacheControl: IMMUTABLE_CACHE_CONTROL,
          IfNoneMatch: '*',
        });
      try {
        await write();
      } catch (error) {
        if (isExistingObjectError(error)) return;
        if (!isRacingWriteError(error)) throw error;
        await new Promise(resolve => setTimeout(resolve, RACING_WRITE_RETRY_DELAY_MS));
        try {
          await write();
        } catch (retryError) {
          if (!isExistingObjectError(retryError)) throw retryError;
        }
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
