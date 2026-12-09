import { Logger } from '@bike4mind/observability';
import type { DisplayState } from '@bike4mind/common/status';
import {
  StatusComponentInterval,
  StatusExternalTransition,
  StatusRunState,
  STATUS_RUN_STATE_ID,
  type IStatusRunStateDoc,
  type StatusExternalState,
} from '@bike4mind/database';
import { readExternalReachability } from '@bike4mind/server-utils/status/probes/externalInput';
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

export interface ExternalNowSignal {
  /** Unknown when the tick has no reading or the watcher's file is older than 180 s. */
  reading: StatusExternalState;
  checkedAt: Date | null;
  since: Date | null;
  /** The web app's probed state, before overrides. */
  webAppState: DisplayState | null;
  disagrees: boolean;
  error?: string;
}

export interface OpsSignals {
  generatedAt: Date;
  queues: OpsSection<QueueSignal>;
  ecs: OpsSection<EcsServiceSignal>;
  breakers: OpsSection<BreakerSignal>;
  alarms: AlarmSection;
  crons: OpsSection<CronFreshnessRow>;
  external: OpsSection<ExternalTransitionRow>;
  externalNow: ExternalNowSignal;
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

const EXTERNAL_COMPONENT_KEY = 'web-app';

/** Admin-only: a disagreement is a hint for support and never reaches a public file. */
export function externalDisagrees(reading: StatusExternalState, webAppState: DisplayState | null): boolean {
  if (reading === 'down') return webAppState === 'operational' || webAppState === 'degraded';
  if (reading === 'up') return webAppState === 'major_outage';
  return false;
}

async function readExternalNow(now: Date): Promise<ExternalNowSignal> {
  try {
    const [runState, interval] = await Promise.all([
      StatusRunState.findById(STATUS_RUN_STATE_ID)
        .select('externalReading')
        .maxTimeMS(5_000)
        .lean<Pick<IStatusRunStateDoc, 'externalReading'>>(),
      StatusComponentInterval.findOne({ componentKey: EXTERNAL_COMPONENT_KEY, to: null })
        .sort({ from: -1 })
        .select('state')
        .maxTimeMS(5_000)
        .lean<{ state: DisplayState }>(),
    ]);
    const stored = runState?.externalReading;
    const reading = readExternalReachability(
      stored ? { state: stored.state, checkedAt: stored.checkedAt?.toISOString() } : null,
      now.getTime()
    );
    const webAppState = interval?.state ?? null;
    return {
      reading,
      checkedAt: stored?.checkedAt ?? null,
      since: stored?.since ?? null,
      webAppState,
      disagrees: externalDisagrees(reading, webAppState),
    };
  } catch (error) {
    Logger.globalInstance.warn('Ops signals: External check read failed', { error });
    return {
      reading: 'unknown',
      checkedAt: null,
      since: null,
      webAppState: null,
      disagrees: false,
      error: 'External check could not be read',
    };
  }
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
  const [queues, ecs, breakers, alarms, crons, external, externalNow] = await Promise.all([
    settle('Queues', sources.queues, {}),
    settle('ECS services', sources.ecs, {}),
    settle('Circuit breakers', sources.breakers, {}),
    settle<AlarmSection>('Alarms', sources.alarms, { total: null }),
    settle('Scheduled jobs', async () => ({ items: await readCronFreshness(now) }), {}),
    settle('External check history', () => readExternalHistory(now), {}),
    readExternalNow(now),
  ]);
  return { generatedAt: now, queues, ecs, breakers, alarms, crons, external, externalNow };
}
