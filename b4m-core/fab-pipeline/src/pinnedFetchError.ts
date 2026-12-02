export type PinnedFetchErrorCode =
  'ssrf_blocked' | 'scheme_blocked' | 'redirect_blocked' | 'too_many_redirects' | 'size_cap' | 'timeout';

export class PinnedFetchError extends Error {
  readonly code: PinnedFetchErrorCode;

  constructor(code: PinnedFetchErrorCode, message: string) {
    super(message);
    this.name = 'PinnedFetchError';
    this.code = code;
  }
}
