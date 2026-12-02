import type { ExternalCheckFile, StatusProbe } from '../registry';

export const EXTERNAL_STALE_AFTER_MS = 180_000;
export const EXTERNAL_FUTURE_TOLERANCE_MS = 60_000;

export type ExternalReachability = 'up' | 'down' | 'unknown';

/** A file older than 180 s, or one that does not parse, reads unknown and is ignored. */
export function readExternalReachability(
  external: ExternalCheckFile | null | undefined,
  nowMs: number
): ExternalReachability {
  if (!external || typeof external.checkedAt !== 'string') return 'unknown';
  const checkedAt = Date.parse(external.checkedAt);
  if (!Number.isFinite(checkedAt)) return 'unknown';
  const age = nowMs - checkedAt;
  if (age > EXTERNAL_STALE_AFTER_MS || age < -EXTERNAL_FUTURE_TOLERANCE_MS) return 'unknown';
  return external.state === 'up' || external.state === 'down' ? external.state : 'unknown';
}

export const externalReachabilityProbe: StatusProbe = {
  key: 'external.reachability',
  componentKey: 'web-app',
  tier: 'admin',
  intervalSec: 60,
  hysteresis: { fail: 1, recover: 1 },
  failImpact: 'major',
  async run(ctx) {
    const reading = readExternalReachability(ctx.external, ctx.nowMs());
    if (reading === 'unknown') return { outcome: 'skipped', errorClass: 'unknown' };
    return reading === 'down' ? { outcome: 'fail', errorClass: 'external_down' } : { outcome: 'ok' };
  },
};
