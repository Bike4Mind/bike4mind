export const ERROR_DETAIL_MAX = 500;

export function boundedDetail(value: string): string {
  return value.length > ERROR_DETAIL_MAX ? value.slice(0, ERROR_DETAIL_MAX) : value;
}

export function networkErrorClass(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  return name === 'AbortError' || name === 'TimeoutError' ? 'timeout' : 'network';
}

/** Error class and a bounded message; the message of a thrown error, never a response body. */
export function describeError(error: unknown): { errorClass: string; errorDetail: string } {
  return {
    errorClass: networkErrorClass(error),
    errorDetail: boundedDetail(error instanceof Error ? error.message : 'request failed'),
  };
}
