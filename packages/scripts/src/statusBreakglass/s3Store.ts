import { GetObjectCommand, PutObjectCommand, S3ServiceException } from '@aws-sdk/client-s3';
import type { createS3Client } from '@bike4mind/fab-pipeline';
import { PreconditionFailedError, isAbsentObject, type BreakGlassStore } from './commands';

export function s3Store(client: ReturnType<typeof createS3Client>): BreakGlassStore {
  const status = (error: unknown) => (error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined);
  return {
    async get(bucket, key) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return { body: (await out.Body?.transformToString()) ?? '', etag: out.ETag ?? '' };
      } catch (error) {
        if (isAbsentObject(key, status(error))) return null;
        throw error;
      }
    },
    async put(bucket, key, body, condition) {
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: body,
            ContentType: 'application/json',
            CacheControl: 'no-store',
            IfMatch: condition.ifMatch,
            IfNoneMatch: condition.ifNoneMatch,
          })
        );
      } catch (error) {
        // 409 is S3's answer to two conditional writes racing on one key.
        if (status(error) === 412 || status(error) === 409) throw new PreconditionFailedError(key);
        throw error;
      }
    },
  };
}
