import { iamUserNameFromArn } from '@bike4mind/server-utils/status/breakglass/entryHash';

export { iamUserNameFromArn };

type Env = Record<string, string | undefined>;

/** The S3 endpoint override, only when it points at a disposable loopback store such as a local MinIO. */
export function loopbackS3Endpoint(env: Env): string | null {
  const endpoint = env.AWS_ENDPOINT_URL_S3?.trim();
  return endpoint && /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(endpoint) ? endpoint : null;
}

/**
 * STATUS_BREAKGLASS_TEST_ACTOR stands in for STS GetCallerIdentity, which MinIO does not serve. Ignored unless S3
 * goes to a loopback endpoint, so it can never pick the actor written to a real bucket.
 */
export function testActorFromEnv(env: Env): { actorId: string; iamUserName: string } | null {
  const actorId = env.STATUS_BREAKGLASS_TEST_ACTOR?.trim();
  if (!actorId || !loopbackS3Endpoint(env)) return null;
  const iamUserName = iamUserNameFromArn(actorId);
  return iamUserName ? { actorId, iamUserName } : null;
}
