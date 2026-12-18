import type { ProbeResult, StatusProbe } from '../registry';
import { boundedDetail, describeError } from './shared';

export type IntegrationProbeResult = ProbeResult & { rowId?: string };

/** Reads the latest stored health row; it never calls the integration itself. */
export function createIntegrationProbe(name: string): StatusProbe<IntegrationProbeResult> {
  return {
    key: `integration.${name}`,
    componentKey: `integration-${name}`,
    tier: 'admin',
    intervalSec: 300,
    hysteresis: { fail: 2, recover: 2 },
    failImpact: 'partial',
    async run(ctx) {
      let row;
      try {
        row = await ctx.integrationHealth.latest(name);
      } catch (error) {
        return { outcome: 'fail', ...describeError(error), errorClass: 'read_error' };
      }
      if (!row) return { outcome: 'skipped', errorClass: 'no_data' };
      if (row.id === ctx.integrationHealth.lastSeenRowId(name)) {
        return { outcome: 'skipped', errorClass: 'already_seen', rowId: row.id };
      }
      if (row.configMissing) return { outcome: 'skipped', errorClass: 'config_missing', rowId: row.id };
      const base = {
        rowId: row.id,
        latencyMs: row.latencyMs,
        ...(row.statusCode === null ? {} : { statusCode: row.statusCode }),
      };
      if (row.status === 'healthy') return { outcome: 'ok', ...base };
      return {
        outcome: row.status === 'degraded' ? 'degraded' : 'fail',
        ...base,
        errorClass: row.status,
        ...(row.error ? { errorDetail: boundedDetail(row.error) } : {}),
      };
    },
  };
}
