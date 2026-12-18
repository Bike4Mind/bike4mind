import type { ProbeContext, SiteKey, StatusProbe } from '../registry';
import { describeError } from './shared';

export const SITE_DEGRADED_LATENCY_MS = 3_000;
/** The marker belongs near the top of the page; reading stops here so a huge page cannot hold the tick. */
export const SITE_BODY_MAX_BYTES = 512 * 1024;

export const siteProbeKey = (site: SiteKey) => `site.${site}`;

async function bodyContains(response: Response, marker: string, maxBytes: number): Promise<boolean> {
  const reader = response.body?.getReader();
  if (!reader) return false;
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (text.includes(marker)) return true;
    }
    text += decoder.decode();
    return text.includes(marker);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * GETs the configured page with redirects off and looks for the configured marker in its body. A redirect, an
 * error status or a missing marker all fail: the site answering with the wrong page is an outage of that site.
 */
export function createSiteMarkerProbe(site: SiteKey): StatusProbe {
  return {
    key: siteProbeKey(site),
    componentKey: site,
    tier: 'public',
    intervalSec: 300,
    hysteresis: { fail: 2, recover: 2 },
    failImpact: 'major',
    async run(ctx: ProbeContext) {
      const target = ctx.sites[site];
      if (!target) return { outcome: 'skipped', errorClass: 'not_configured' };
      try {
        const start = ctx.nowMs();
        const response = await ctx.vendorFetch(target.url, {
          method: 'GET',
          redirect: 'manual',
          headers: { accept: 'text/html' },
          signal: ctx.signal,
        });
        const latencyMs = ctx.nowMs() - start;
        const statusCode = response.status;
        if (statusCode < 200 || statusCode >= 300) {
          await response.body?.cancel().catch(() => undefined);
          return { outcome: 'fail', latencyMs, statusCode, errorClass: `http_${statusCode}` };
        }
        if (!(await bodyContains(response, target.marker, SITE_BODY_MAX_BYTES))) {
          return { outcome: 'fail', latencyMs, statusCode, errorClass: 'marker_missing' };
        }
        return { outcome: latencyMs > SITE_DEGRADED_LATENCY_MS ? 'degraded' : 'ok', latencyMs, statusCode };
      } catch (error) {
        return { outcome: 'fail', ...describeError(error) };
      }
    },
  };
}
