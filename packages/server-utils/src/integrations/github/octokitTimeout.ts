/**
 * The `request.fetch` option for an Octokit client that stops each request whose response headers
 * have not arrived within `timeoutMs`.
 *
 * `@octokit/request` v10 does not read `request.timeout`; it only stops a request through
 * `request.signal`. A signal made once at client creation would already have expired for every
 * later call on that client, so a fresh timer is started per request. A signal the caller passes
 * still aborts the request too. Because Octokit hands the same request defaults to its auth
 * strategy, App installation-token requests are bounded as well.
 *
 * The timer stops once the headers arrive. Octokit reads the body in `getResponseData`, which
 * catches every read error and returns empty data: an abort during the body read would resolve
 * the call as a `200` with no data instead of failing it. The body read is therefore unbounded,
 * as it was before this timeout existed.
 *
 * A request that times out rejects with a status-500 `RequestError` ("The operation was aborted
 * due to timeout"), the same shape Octokit gives any other network failure.
 */
export function createOctokitTimeoutFetch(timeoutMs: number, baseFetch?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      timeoutMs
    );
    const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    try {
      // Resolved per call so a fetch installed after client creation (tests, polyfills) is used.
      return await (baseFetch ?? globalThis.fetch)(input, { ...init, signal });
    } finally {
      clearTimeout(timer);
    }
  };
}
