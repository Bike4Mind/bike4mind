import type { S3Storage } from '@bike4mind/fab-pipeline/storage';
import type { installedAppService } from '@bike4mind/services';

type AppFileStorage = installedAppService.AppFileStorage;

// Bundle files hold the owner's artifact content and are deleted with it, so no shared cache keeps them.
const BUNDLE_FILE_CACHE_CONTROL = 'private, no-store';

// Downloads are bytes for the desktop app to verify and serve, never a page a browser renders.
const DOWNLOAD_CONTENT_TYPE = 'application/octet-stream';
const DOWNLOAD_DISPOSITION = 'attachment';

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
export function createAppFileStorage(
  storage: Pick<S3Storage, 'upload' | 'getSignedUrl' | 'deletePermanently' | 'deletePrefixPermanently'>
): AppFileStorage {
  return {
    async putIfAbsent(key, body, contentType) {
      const write = () =>
        storage.upload(Buffer.from(body), key, {
          ContentType: contentType,
          CacheControl: BUNDLE_FILE_CACHE_CONTROL,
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
    signedDownloadUrl: (key, expiresInSeconds) =>
      storage.getSignedUrl(key, 'get', {
        expiresIn: expiresInSeconds,
        audience: 'browser',
        ResponseContentType: DOWNLOAD_CONTENT_TYPE,
        ResponseContentDisposition: DOWNLOAD_DISPOSITION,
      }),
    // Permanent: a versioned bucket would otherwise keep the owner's content as a noncurrent version.
    delete: key => storage.deletePermanently(key),
    async deletePrefix(prefix) {
      await storage.deletePrefixPermanently(prefix);
    },
  };
}
