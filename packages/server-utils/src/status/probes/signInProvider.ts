import type { ProbeContext, StatusProbe } from '../registry';
import { describeError } from './shared';

export const SIGN_IN_PROVIDER_DEGRADED_LATENCY_MS = 3_000;
export const SIGN_IN_PROVIDER_COMPONENT_KEY = 'sign-in-provider';

/** The hub's own OIDC discovery document: what products that sign users in through the hub read first. */
export const signInProviderProbe: StatusProbe = {
  key: 'oauth.issuer',
  componentKey: SIGN_IN_PROVIDER_COMPONENT_KEY,
  tier: 'public',
  intervalSec: 60,
  hysteresis: { fail: 3, recover: 3 },
  failImpact: 'major',
  async run(ctx: ProbeContext) {
    if (!ctx.oidcDiscoveryUrl) return { outcome: 'skipped', errorClass: 'not_configured' };
    const start = ctx.nowMs();
    try {
      const response = await ctx.fetch(ctx.oidcDiscoveryUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: ctx.signal,
      });
      const latencyMs = ctx.nowMs() - start;
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        return { outcome: 'fail', latencyMs, statusCode: response.status, errorClass: `http_${response.status}` };
      }
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      const complete =
        !!body &&
        typeof body.issuer === 'string' &&
        typeof body.authorization_endpoint === 'string' &&
        typeof body.token_endpoint === 'string' &&
        typeof body.jwks_uri === 'string';
      if (!complete) return { outcome: 'fail', latencyMs, statusCode: 200, errorClass: 'bad_body' };
      return {
        outcome: latencyMs > SIGN_IN_PROVIDER_DEGRADED_LATENCY_MS ? 'degraded' : 'ok',
        latencyMs,
        statusCode: 200,
      };
    } catch (error) {
      return { outcome: 'fail', ...describeError(error) };
    }
  },
};
