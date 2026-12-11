/**
 * Detail tokens for external product probes. A product's `credentialRef` names a Secrets Manager
 * secret under this prefix; infra/statusProbeAccess.ts scopes the read grant to the same prefix.
 */
export const STATUS_PRODUCT_SECRET_PREFIX = 'b4m-status-probe/';
/**
 * Self-host has no Secrets Manager: the token comes from STATUS_PRODUCT_TOKEN_<REF> instead. The name is
 * uppercased with every other character as `_`, so refs differing only there (`a.b`, `A-B`) share one variable.
 */
export const STATUS_PRODUCT_TOKEN_ENV_PREFIX = 'STATUS_PRODUCT_TOKEN_';

export type ProductTokenResolver = (credentialRef: string) => Promise<string | null>;
export type SecretReader = (secretId: string) => Promise<string | undefined>;

export function productTokenEnvName(credentialRef: string): string {
  return STATUS_PRODUCT_TOKEN_ENV_PREFIX + credentialRef.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

function secretsManagerReader(): SecretReader {
  let client: import('@aws-sdk/client-secrets-manager').SecretsManagerClient | undefined;
  return async secretId => {
    const sdk = await import('@aws-sdk/client-secrets-manager');
    client ??= new sdk.SecretsManagerClient({});
    const out = await client.send(new sdk.GetSecretValueCommand({ SecretId: secretId }));
    return out.SecretString;
  };
}

/**
 * One resolver per tick: each ref is read at most once. A missing or blank secret resolves to null;
 * a read failure rejects with the SDK error, whose message the caller must not record.
 */
export function createTokenResolver(
  env: NodeJS.ProcessEnv = process.env,
  readSecret: SecretReader = secretsManagerReader()
): ProductTokenResolver {
  const read: SecretReader =
    env.B4M_SELF_HOST === 'true'
      ? async ref => env[productTokenEnvName(ref)]
      : ref => readSecret(STATUS_PRODUCT_SECRET_PREFIX + ref);
  const cache = new Map<string, Promise<string | null>>();
  return credentialRef => {
    let token = cache.get(credentialRef);
    if (!token) {
      token = read(credentialRef).then(value => value?.trim() || null);
      cache.set(credentialRef, token);
    }
    return token;
  };
}
