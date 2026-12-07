import { Logger } from '@bike4mind/observability';
import { StatusExternalTransition, type StatusExternalState } from '@bike4mind/database';
import { readCronFreshness, type CronFreshnessRow } from '@bike4mind/server-utils/status/cronHeartbeat';
import {
  OPS_SIGNAL_SOURCES,
  type AlarmSection,
  type BreakerSignal,
  type EcsServiceSignal,
  type OpsSection,
  type OpsSignalSources,
  type QueueSignal,
} from './opsSignalsSources';

export const EXTERNAL_HISTORY_ROWS = 50;
const EXTERNAL_HISTORY_DAYS = 30;

export interface ExternalTransitionRow {
  at: Date;
  state: StatusExternalState;
}

export interface OpsSignals {
  generatedAt: Date;
  queues: OpsSection<QueueSignal>;
  ecs: OpsSection<EcsServiceSignal>;
  breakers: OpsSection<BreakerSignal>;
  alarms: AlarmSection;
  crons: OpsSection<CronFreshnessRow>;
  external: OpsSection<ExternalTransitionRow>;
}

async function readExternalHistory(now: Date): Promise<OpsSection<ExternalTransitionRow>> {
  const since = new Date(now.getTime() - EXTERNAL_HISTORY_DAYS * 24 * 60 * 60_000);
  const rows = await StatusExternalTransition.find({ at: { $gte: since } })
    .sort({ at: -1 })
    .limit(EXTERNAL_HISTORY_ROWS)
    .select('at state')
    .maxTimeMS(5_000)
    .lean<{ at: Date; state: StatusExternalState }[]>();
  return { items: rows.map(({ at, state }) => ({ at, state })) };
}

/** A source that throws leaves its own section empty with an error; the others still answer. */
async function settle<S extends OpsSection<unknown>>(
  name: string,
  read: () => Promise<S>,
  fallback: Omit<S, 'items' | 'error'>
): Promise<S> {
  try {
    return await read();
  } catch (error) {
    Logger.globalInstance.warn(`Ops signals: ${name} read failed`, { error });
    return { ...fallback, items: [], error: `${name} could not be read` } as unknown as S;
  }
}

/** Live operational signals for the status page tab. Reads only: no probing, no publish, no writes. */
export async function getOpsSignals(
  sources: OpsSignalSources = OPS_SIGNAL_SOURCES,
  now: Date = new Date()
): Promise<OpsSignals> {
  const [queues, ecs, breakers, alarms, crons, external] = await Promise.all([
    settle('Queues', sources.queues, {}),
    settle('ECS services', sources.ecs, {}),
    settle('Circuit breakers', sources.breakers, {}),
    settle<AlarmSection>('Alarms', sources.alarms, { total: null }),
    settle('Scheduled jobs', async () => ({ items: await readCronFreshness(now) }), {}),
    settle('External check history', () => readExternalHistory(now), {}),
  ]);
  return { generatedAt: now, queues, ecs, breakers, alarms, crons, external };
}
