import type { ProbeResult, StatusProbe } from '../registry';

/** Offline is a notice on the page, not a component state. */
export type ServerStatusProbeResult = ProbeResult & { pageNotice?: 'offline' };

export const serverStatusProbe: StatusProbe<ServerStatusProbeResult> = {
  key: 'server.status',
  componentKey: 'web-app',
  tier: 'public',
  intervalSec: 60,
  hysteresis: { fail: 3, recover: 5 },
  failImpact: 'major',
  async run(ctx) {
    switch (ctx.serverStatus) {
      case 'maintenance':
        return { outcome: 'fail', errorClass: 'maintenance' };
      case 'offline':
        return { outcome: 'ok', pageNotice: 'offline' };
      case 'live':
        return { outcome: 'ok' };
      default:
        return { outcome: 'skipped', errorClass: 'not_configured' };
    }
  },
};
