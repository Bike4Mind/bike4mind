import type { StatusProbe } from '../registry';
import { describeError } from './shared';

export const selfhostWsProbe: StatusProbe = {
  key: 'realtime.ws',
  componentKey: 'realtime',
  tier: 'public',
  intervalSec: 60,
  hysteresis: { fail: 3, recover: 5 },
  failImpact: 'major',
  async run(ctx) {
    if (!ctx.wsGatewayHealthUrl) return { outcome: 'skipped', errorClass: 'not_configured' };
    const start = ctx.nowMs();
    try {
      const response = await ctx.fetch(ctx.wsGatewayHealthUrl, { method: 'GET', signal: ctx.signal });
      const latencyMs = ctx.nowMs() - start;
      if (!response.ok) {
        return { outcome: 'fail', latencyMs, statusCode: response.status, errorClass: `http_${response.status}` };
      }
      return { outcome: 'ok', latencyMs, statusCode: response.status };
    } catch (error) {
      return { outcome: 'fail', ...describeError(error) };
    }
  },
};
