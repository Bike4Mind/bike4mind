/**
 * The `request.fetch` option for an Octokit client that stops each request after `timeoutMs`.
 *
 * `@octokit/request` v10 does not read `request.timeout`; it only stops a request through
 * `request.signal`. A signal made once at client creation would already have expired for every
 * later call on that client, so a fresh timeout signal is made here per request. A signal the
 * caller passes still aborts the request too. Because Octokit hands the same request defaults to
 * its auth strategy, App installation-token requests are bounded as well.
 *
 * A request that times out rejects with a status-500 `RequestError` ("The operation was aborted
 * due to timeout"), the same shape Octokit gives any other network failure.
 */
export function createOctokitTimeoutFetch(timeoutMs: number, baseFetch?: typeof fetch): typeof fetch {
  return (input, init) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    // Resolved per call so a fetch installed after client creation (tests, polyfills) is used.
    return (baseFetch ?? globalThis.fetch)(input, { ...init, signal });
  };
}
