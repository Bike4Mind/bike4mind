const stringField = (value: unknown, key: string): string | null => {
  if (typeof value !== 'object' || value === null) return null;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' && field ? field : null;
};

/** The server's own words for a scan start it refused or failed, else the transport error. */
export function scanStartErrorText(error: unknown): string {
  const body: unknown =
    typeof error === 'object' && error !== null
      ? (error as { response?: { data?: unknown } }).response?.data
      : undefined;
  const message = stringField(body, 'error') ?? stringField(body, 'message');
  if (message) return message;
  // The scan routes answer a cooldown with fields rather than a sentence.
  if (stringField(body, 'reason') === 'cooldown') {
    const hours = (body as { hoursRemaining?: unknown }).hoursRemaining;
    return typeof hours === 'number'
      ? `Cooldown active, ${hours} ${hours === 1 ? 'hour' : 'hours'} remaining`
      : 'Cooldown active';
  }
  return error instanceof Error ? error.message : 'Unknown error';
}

export const scanStartFailure = (scanName: string, error: unknown): string =>
  `${scanName} could not be started: ${scanStartErrorText(error)}`;
