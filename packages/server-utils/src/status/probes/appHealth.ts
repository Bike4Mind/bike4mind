import type { ProbeContext, ProbeResult, StatusProbe } from '../registry';
import { describeError } from './shared';

export const APP_HEALTH_DEGRADED_LATENCY_MS = 3_000;
export const APP_HEALTH_RETRY_DELAY_MS = 2_000;

async function attempt(ctx: ProbeContext, url: string): Promise<ProbeResult> {
  const start = ctx.nowMs();
  try {
    const response = await ctx.fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: ctx.signal,
    });
    const latencyMs = ctx.nowMs() - start;
    if (response.status !== 200) {
      return { outcome: 'fail', latencyMs, statusCode: response.status, errorClass: `http_${response.status}` };
    }
    const body = (await response.json().catch(() => null)) as { status?: unknown } | null;
    if (!body || body.status !== 'ok') {
      return { outcome: 'fail', latencyMs, statusCode: 200, errorClass: 'bad_body' };
    }
    return {
      outcome: latencyMs > APP_HEALTH_DEGRADED_LATENCY_MS ? 'degraded' : 'ok',
      latencyMs,
      statusCode: 200,
    };
  } catch (error) {
    return { outcome: 'fail', ...describeError(error) };
  }
}

export const appHealthProbe: StatusProbe = {
  key: 'app.health',
  componentKey: 'web-app',
  tier: 'public',
  intervalSec: 60,
  hysteresis: { fail: 3, recover: 5 },
  failImpact: 'major',
  async run(ctx) {
    if (!ctx.appHealthUrl) return { outcome: 'skipped', errorClass: 'not_configured' };
    const first = await attempt(ctx, ctx.appHealthUrl);
    if (first.outcome !== 'fail' || ctx.signal?.aborted) return first;
    await ctx.sleep(APP_HEALTH_RETRY_DELAY_MS);
    return attempt(ctx, ctx.appHealthUrl);
  },
};
