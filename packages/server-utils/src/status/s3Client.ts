// Shared by the snapshot-bucket readers (externalWatch.ts, breakglass/s3Source.ts), whose grants are scoped
// narrowly enough that S3 can answer a missing key with 403 instead of 404.
export interface S3Like {
  send(command: unknown): Promise<unknown>;
}

export const errorName = (error: unknown) => (error as { name?: string } | null)?.name;
export const isMissing = (error: unknown) => errorName(error) === 'NoSuchKey' || errorName(error) === 'NotFound';

/** Resolves the injected client, or builds one on first use so the SDK loads only when a read happens. */
export function lazyS3Client(region: string, client?: S3Like): () => Promise<S3Like> {
  let clientPromise: Promise<S3Like> | undefined;
  return () => {
    clientPromise ??= client
      ? Promise.resolve(client)
      : import('@bike4mind/fab-pipeline').then(({ createS3Client }) => createS3Client({ region }));
    return clientPromise;
  };
}
