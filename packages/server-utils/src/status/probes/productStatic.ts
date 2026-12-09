import type { StatusProductDoc } from '@bike4mind/common/status';
import type { ProductCheckContext, ProductProbeResult } from '../productProbes';
import { egressCheckUrl, isSsrfError, unknown } from './productContract';
import { networkErrorClass } from './shared';

/** A plain page check: a 2xx from the product's check URL is up. The body is never read and no token is sent. */
export async function checkProductStatic(
  product: Pick<StatusProductDoc, 'egress'>,
  ctx: ProductCheckContext
): Promise<ProductProbeResult> {
  const url = egressCheckUrl(product);
  if (!url) return unknown('host_not_allowed');

  const started = ctx.nowMs();
  let response: Response;
  try {
    response = await ctx.fetch(
      url.toString(),
      { method: 'GET', redirect: 'manual', headers: { accept: 'text/html,*/*;q=0.8' }, signal: ctx.signal },
      { discardBody: true }
    );
  } catch (error) {
    if (isSsrfError(error)) return unknown('blocked_address');
    return { outcome: 'fail', errorClass: networkErrorClass(error), latencyMs: ctx.nowMs() - started };
  }
  const statusCode = response.status;
  await response.body?.cancel().catch(() => undefined);
  const timing = { latencyMs: ctx.nowMs() - started, statusCode };
  if (statusCode >= 200 && statusCode < 300) return { outcome: 'ok', ...timing };
  if (statusCode >= 300 && statusCode < 400) return { outcome: 'fail', errorClass: 'http_3xx', ...timing };
  return { outcome: 'fail', errorClass: `http_${statusCode}`, ...timing };
}
