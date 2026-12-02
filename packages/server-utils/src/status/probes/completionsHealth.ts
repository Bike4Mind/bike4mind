import type { StatusProbe } from '../registry';
import { describeError } from './shared';

export const completionsHealthProbe: StatusProbe = {
  key: 'completions.health',
  componentKey: 'chat',
  tier: 'public',
  intervalSec: 60,
  hysteresis: { fail: 3, recover: 5 },
  failImpact: 'major',
  async run(ctx) {
    if (!ctx.chatCompletionBaseUrl) return { outcome: 'skipped', errorClass: 'not_configured' };
    const url = `${ctx.chatCompletionBaseUrl.replace(/\/+$/, '')}/health`;
    const start = ctx.nowMs();
    try {
      const response = await ctx.fetch(url, { method: 'GET', signal: ctx.signal });
      const latencyMs = ctx.nowMs() - start;
      if (response.status !== 200) {
        return { outcome: 'fail', latencyMs, statusCode: response.status, errorClass: `http_${response.status}` };
      }
      return { outcome: 'ok', latencyMs, statusCode: 200 };
    } catch (error) {
      return { outcome: 'fail', ...describeError(error) };
    }
  },
};
