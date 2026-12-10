import type { DisplayState, StatusProductDoc } from '@bike4mind/common/status';
import { parseStatusResponse } from '@bike4mind/status-kit';
import {
  assertUrlAllowed,
  fetchPinned,
  isResponseTooLargeError,
  makeAllowedHostChecker,
} from '../../utils/ssrfProtection';
import type { ProductCheckContext, ProductCheckRow, ProductFetch, ProductProbeResult } from '../productProbes';
import { networkErrorClass } from './shared';

export const PRODUCT_BODY_MAX_BYTES = 256 * 1024;
const MAX_CHECK_ROWS = 100;
const SUPPORTED_SCHEMA_VERSION = 1;

/** Validates the address (DNS included) first, then connects only to the address that passed. */
export const pinnedProductFetch: ProductFetch = async (url, init, options) => {
  await assertUrlAllowed(url);
  return fetchPinned(
    url,
    init,
    options?.discardBody ? { discardBody: true } : { maxBodyBytes: PRODUCT_BODY_MAX_BYTES }
  );
};

export const unknown = (errorClass: string, extra: Partial<ProductProbeResult> = {}): ProductProbeResult => ({
  outcome: 'skipped',
  unknown: true,
  errorClass,
  ...extra,
});

export const isSsrfError = (error: unknown) => error instanceof Error && error.name === 'SsrfError';

/** Null when the body is larger than the cap; a fetch the caller injects is capped here too. */
async function readBounded(response: Response, maxBytes: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) return null;
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const OVERALL: Record<string, Pick<ProductProbeResult, 'outcome' | 'failImpact' | 'errorClass'>> = {
  operational: { outcome: 'ok' },
  degraded: { outcome: 'degraded', errorClass: 'reported_degraded' },
  partial_outage: { outcome: 'fail', failImpact: 'partial', errorClass: 'reported_partial_outage' },
  major_outage: { outcome: 'fail', failImpact: 'major', errorClass: 'reported_major_outage' },
};

function checkState(status: 'ok' | 'degraded' | 'down', critical: boolean): DisplayState {
  if (status === 'ok') return 'operational';
  if (status === 'degraded') return 'degraded';
  return critical ? 'major_outage' : 'partial_outage';
}

/** The product's https check URL when its host is on the product's own allow-list, else null. */
export function egressCheckUrl(product: Pick<StatusProductDoc, 'egress'>): URL | null {
  const egress = product.egress;
  if (!egress?.checkUrl) return null;
  let url: URL;
  try {
    url = new URL(egress.checkUrl);
  } catch {
    return null;
  }
  return url.protocol === 'https:' && makeAllowedHostChecker(egress.allowedHosts)(url.toString()) ? url : null;
}

/**
 * GETs the product's status-kit endpoint with redirects off. Only the host-authored parts of the reply are
 * kept (overall status, check names and states): check messages, the body and the token are never stored.
 */
export async function checkProductContract(
  product: Pick<StatusProductDoc, 'egress'>,
  ctx: ProductCheckContext
): Promise<ProductProbeResult> {
  const url = egressCheckUrl(product);
  if (!url) return unknown('host_not_allowed');

  const headers: Record<string, string> = { accept: 'application/json' };
  if (ctx.token) headers.authorization = `Bearer ${ctx.token}`;
  const started = ctx.nowMs();
  let response: Response;
  try {
    response = await ctx.fetch(url.toString(), { method: 'GET', redirect: 'manual', headers, signal: ctx.signal });
  } catch (error) {
    if (isSsrfError(error)) return unknown('blocked_address');
    if (isResponseTooLargeError(error)) return unknown('schema_mismatch', { errorDetail: 'body over the size cap' });
    return { outcome: 'fail', errorClass: networkErrorClass(error), latencyMs: ctx.nowMs() - started };
  }
  const statusCode = response.status;
  const timing = { latencyMs: ctx.nowMs() - started, statusCode };

  if (statusCode !== 200 && statusCode !== 503) {
    await response.body?.cancel().catch(() => undefined);
    if (statusCode >= 300 && statusCode < 400) return { outcome: 'fail', errorClass: 'http_3xx', ...timing };
    if (statusCode === 401 && ctx.token) return unknown('token_rejected', timing);
    return { outcome: 'fail', errorClass: `http_${statusCode}`, ...timing };
  }

  let text: string | null;
  try {
    text = await readBounded(response, PRODUCT_BODY_MAX_BYTES);
  } catch (error) {
    if (isResponseTooLargeError(error))
      return unknown('schema_mismatch', { ...timing, errorDetail: 'body over the size cap' });
    return { outcome: 'fail', errorClass: networkErrorClass(error), ...timing };
  }
  if (text === null) return unknown('schema_mismatch', { ...timing, errorDetail: 'body over the size cap' });

  // A 503 that is not a status-kit reply (e.g. a host's HTML error page while the app is down)
  // fails like a 500, so it reads as down per CONTRACT.md; on a 200 it is a config problem.
  const notStatusKit = (errorDetail: string): ProductProbeResult =>
    statusCode === 503
      ? { outcome: 'fail', errorClass: 'http_503', ...timing }
      : unknown('schema_mismatch', { ...timing, errorDetail });

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return notStatusKit('body is not JSON');
  }
  const parsed = parseStatusResponse(body);
  if (!parsed.ok) return notStatusKit(parsed.error);
  const { tier, value } = parsed.status;
  if (value.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    return unknown('schema_mismatch', { ...timing, errorDetail: `unsupported schemaVersion ${value.schemaVersion}` });
  }
  if (ctx.token && tier !== 'detailed') {
    return unknown('schema_mismatch', { ...timing, errorDetail: 'anonymous reply to a detail token' });
  }
  if (statusCode === 503 && value.status !== 'major_outage') {
    return unknown('schema_mismatch', { ...timing, errorDetail: '503 without major_outage' });
  }

  const checks: ProductCheckRow[] | undefined =
    parsed.status.tier === 'detailed'
      ? parsed.status.value.checks
          .map(check => ({ name: check.name, state: checkState(check.status, check.critical) }))
          .sort((a, b) => a.name.localeCompare(b.name))
          .slice(0, MAX_CHECK_ROWS)
      : undefined;
  return { ...OVERALL[value.status], ...timing, ...(checks ? { checks } : {}) };
}
