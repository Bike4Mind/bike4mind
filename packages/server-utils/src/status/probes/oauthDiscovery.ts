import type { ProbeContext, StatusProbe } from '../registry';
import { describeError } from './shared';

export const DISCOVERY_DEGRADED_LATENCY_MS = 3_000;

/** Sign-in strategies whose provider publishes an OIDC discovery document; GitHub does not. */
const OIDC_DISCOVERY_URLS: Readonly<Record<string, string>> = {
  google: 'https://accounts.google.com/.well-known/openid-configuration',
  apple: 'https://appleid.apple.com/.well-known/openid-configuration',
};

export const oauthProbeKey = (strategy: string) => `oauth.${strategy}`;

export function hasDiscoveryDocument(strategy: string): boolean {
  return Object.hasOwn(OIDC_DISCOVERY_URLS, strategy);
}

/** Anonymous GET through the address-checked fetch with redirects off; the caller reads or cancels the body. */
async function fetchDiscoveryDocument(
  ctx: Pick<ProbeContext, 'vendorFetch' | 'nowMs' | 'signal'>,
  url: string
): Promise<{ response: Response; latencyMs: number }> {
  const start = ctx.nowMs();
  const response = await ctx.vendorFetch(url, {
    method: 'GET',
    redirect: 'manual',
    headers: { accept: 'application/json' },
    signal: ctx.signal,
  });
  return { response, latencyMs: ctx.nowMs() - start };
}

export function createOauthDiscoveryProbe(strategy: string): StatusProbe {
  return {
    key: oauthProbeKey(strategy),
    componentKey: `sign-in-${strategy}`,
    tier: 'public',
    intervalSec: 300,
    hysteresis: { fail: 2, recover: 2 },
    failImpact: 'partial',
    async run(ctx) {
      const url = OIDC_DISCOVERY_URLS[strategy];
      if (!url) return { outcome: 'skipped', errorClass: 'no_discovery' };
      try {
        const { response, latencyMs } = await fetchDiscoveryDocument(ctx, url);
        await response.body?.cancel().catch(() => undefined);
        // Reachability only: a 4xx is still the provider answering, and may be about this caller, not the provider.
        if (response.status >= 500) {
          return { outcome: 'fail', latencyMs, statusCode: response.status, errorClass: `http_${response.status}` };
        }
        return {
          outcome: latencyMs > DISCOVERY_DEGRADED_LATENCY_MS ? 'degraded' : 'ok',
          latencyMs,
          statusCode: response.status,
        };
      } catch (error) {
        return { outcome: 'fail', ...describeError(error) };
      }
    },
  };
}
