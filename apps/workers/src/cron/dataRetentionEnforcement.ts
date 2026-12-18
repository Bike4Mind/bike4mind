import { DATA_RETENTION_ENFORCEMENT_MODES, type DataRetentionEnforcementMode } from '@bike4mind/common';
import { connectDB, adminSettingsRepository } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import {
  enforceRetention,
  type RetentionEnforcementResult,
} from '@bike4mind/server-utils/dataSubject/retentionEnforcement';
import { emitMetrics } from '@bike4mind/server-utils/utils/cloudwatch';
import { Config } from '@bike4mind/server-utils/utils/config';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils';
import { Resource } from 'sst';

export const DATA_RETENTION_METRIC_NAMESPACE = 'Lumina5/DataRetention';
// Leaves headroom under the Lambda's 10-minute timeout for the metric write.
const RUN_BUDGET_MS = 8 * 60_000;

const logger = new Logger({ metadata: { service: 'dataRetentionEnforcement' } });

function isMode(value: unknown): value is DataRetentionEnforcementMode {
  return DATA_RETENTION_ENFORCEMENT_MODES.some(mode => mode === value);
}

async function readMode(): Promise<DataRetentionEnforcementMode> {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { skipCache: true, names: ['dataRetentionEnforcementMode'] }
  );
  const mode = getSettingsValue('dataRetentionEnforcementMode', settings);
  if (!isMode(mode))
    throw new Error(`Setting dataRetentionEnforcementMode resolved to an unknown mode: ${String(mode)}`);
  return mode;
}

export function retentionMetrics(result: RetentionEnforcementResult) {
  const sum = (key: 'expired' | 'anonymized' | 'heldByLivingAccount') =>
    result.targets.reduce((total, target) => total + target[key], 0);
  return [
    { name: 'ExpiredReferences', value: sum('expired') },
    { name: 'AnonymizedReferences', value: sum('anonymized') },
    { name: 'HeldByLivingAccount', value: sum('heldByLivingAccount') },
    { name: 'UnenforcedReferences', value: result.gaps.length },
    { name: 'Failures', value: result.failures.length },
    { name: 'Incomplete', value: result.incomplete ? 1 : 0 },
  ];
}

export async function runDataRetentionEnforcement(
  options: { now?: Date; deadline?: number } = {}
): Promise<RetentionEnforcementResult | { mode: 'off' }> {
  const mode = await readMode();
  if (mode === 'off') {
    logger.info('Data retention enforcement is off');
    return { mode };
  }
  const result = await enforceRetention({
    mode,
    now: options.now,
    deadline: options.deadline ?? Date.now() + RUN_BUDGET_MS,
  });
  const dimensions = { Stage: Resource.App.stage };
  await emitMetrics(
    DATA_RETENTION_METRIC_NAMESPACE,
    retentionMetrics(result).map(metric => ({ ...metric, dimensions, unit: 'Count' as const }))
  );
  logger.info('Data retention enforcement run', {
    mode,
    incomplete: result.incomplete,
    targets: result.targets.filter(target => target.expired || target.anonymized || target.heldByLivingAccount),
    gaps: result.gaps,
  });
  if (result.failures.length) {
    for (const failure of result.failures) logger.error('Data retention enforcement failed', failure);
    throw new Error(`Data retention enforcement failed for ${result.failures.length} reference(s)`);
  }
  return result;
}

export async function handler() {
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage));
  return runDataRetentionEnforcement();
}
