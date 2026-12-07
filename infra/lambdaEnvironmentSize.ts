/**
 * AWS rejects a function update whose environment variables exceed 4 KB, measured over the variables
 * as a JSON object (the deploy fails with "exceeded the 4KB limit. Measured size: N bytes"). SST adds
 * its own variables (SST_KEY, SST_RESOURCE_App, the OpenNext cache settings) on top of ours, so a
 * check must read the function's final environment, not the `environment` arg.
 */
export const LAMBDA_ENVIRONMENT_LIMIT_BYTES = 4096;

/** Past this the deploy log warns, so the next few variables do not land as a failed deploy. */
export const LAMBDA_ENVIRONMENT_WARN_BYTES = 3584;

export const lambdaEnvironmentBytes = (variables: Record<string, string>): number =>
  Buffer.byteLength(JSON.stringify(variables), 'utf8');

/**
 * Drops the variables whose value is the empty string. Only for an environment whose readers treat an
 * empty variable and an unset one alike (see the call site): the drop is invisible to them and saves
 * the key's bytes against the 4 KB limit.
 */
export const withoutEmptyValues = (variables: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(variables).filter(([, value]) => value !== ''));

const largest = (variables: Record<string, string>, count: number): string =>
  Object.entries(variables)
    .map(([key, value]) => ({ key, bytes: lambdaEnvironmentBytes({ [key]: value }) - 2 }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, count)
    .map(({ key, bytes }) => `${key} (${bytes} B)`)
    .join(', ');

export type EnvironmentSizeVerdict =
  { status: 'ok'; bytes: number } | { status: 'near-limit' | 'over-limit'; bytes: number; message: string };

/** Sizes a function's final environment against the limit, naming the largest variables when it is close. */
export function checkLambdaEnvironmentSize(
  functionLabel: string,
  variables: Record<string, string>
): EnvironmentSizeVerdict {
  const bytes = lambdaEnvironmentBytes(variables);
  if (bytes <= LAMBDA_ENVIRONMENT_WARN_BYTES) return { status: 'ok', bytes };
  const status = bytes > LAMBDA_ENVIRONMENT_LIMIT_BYTES ? 'over-limit' : 'near-limit';
  const message =
    `${functionLabel} environment is ${bytes} of ${LAMBDA_ENVIRONMENT_LIMIT_BYTES} bytes ` +
    `(warns past ${LAMBDA_ENVIRONMENT_WARN_BYTES}). Largest: ${largest(variables, 8)}. ` +
    'Move large or rarely read values to a linked resource (sst.Linkable) instead of the environment.';
  return { status, bytes, message };
}
