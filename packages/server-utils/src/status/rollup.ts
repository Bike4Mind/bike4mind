import {
  uptimeToBasisPoints,
  STATUS_UPTIME_WINDOW_DAYS,
  type StatusComponentDoc,
  type UptimeComponentInput,
} from '@bike4mind/common/status';
import {
  StatusDailyRollup,
  StatusExternalTransition,
  StatusHistoryCorrection,
  StatusIncident,
  StatusComponentInterval,
  STATUS_DAILY_ROLLUP_RETENTION_DAYS,
  type IStatusDailyRollupDoc,
} from '@bike4mind/database';
import {
  aggregateUptime,
  computeDayUptime,
  dayBounds,
  shiftDay,
  INTERVAL_GAP_SECONDS,
  type DayUptime,
  type UptimeCorrection,
  type UptimeExternalTransition,
  type UptimeIncident,
  type UptimeInterval,
} from './uptime';

const DAY_MS = 24 * 60 * 60 * 1000;

export type RollupComponent = Pick<StatusComponentDoc, 'key' | 'monitoring' | 'externallyMonitored' | 'createdAt'>;

export function toRollupDoc(componentKey: string, result: DayUptime, now: Date): IStatusDailyRollupDoc {
  return {
    componentKey,
    day: result.day,
    seconds: { ...result.seconds },
    observedSeconds: result.observedSeconds,
    downtimeSeconds: result.downtimeSeconds,
    uptime: result.uptime,
    barState: result.barState,
    incidentIds: [...result.incidentIds],
    computedAt: now,
    expiresAt: new Date(dayBounds(result.day).startMs + STATUS_DAILY_ROLLUP_RETENTION_DAYS * DAY_MS),
  };
}

/** The projection's per-component uptime input: the trailing window ending `today`, with its aggregate. */
export function toUptimeComponentInput(
  componentKey: string,
  rows: readonly Pick<
    IStatusDailyRollupDoc,
    'day' | 'barState' | 'uptime' | 'observedSeconds' | 'downtimeSeconds' | 'incidentIds'
  >[],
  today: string
): UptimeComponentInput {
  const first = shiftDay(today, -(STATUS_UPTIME_WINDOW_DAYS - 1));
  const inWindow = rows.filter(row => row.day >= first && row.day <= today).sort((a, b) => (a.day < b.day ? -1 : 1));
  return {
    componentKey,
    uptime: aggregateUptime(inWindow),
    days: inWindow.map(row => ({
      day: row.day,
      barCode: row.barState,
      uptimeBp: uptimeToBasisPoints(row.uptime),
      downtimeMinutes: row.downtimeSeconds / 60,
      incidentIds: [...row.incidentIds],
    })),
  };
}

async function loadIncidents(componentKey: string, startMs: number, endMs: number): Promise<UptimeIncident[]> {
  const dayStart = new Date(startMs);
  const dayEnd = new Date(endMs);
  return StatusIncident.find({
    published: true,
    'retracted.at': { $exists: false },
    'components.componentKey': componentKey,
    $or: [
      {
        kind: 'incident',
        startedAt: { $lt: dayEnd },
        $or: [{ resolvedAt: null }, { resolvedAt: { $gte: dayStart } }],
      },
      { kind: 'maintenance', scheduledStartAt: { $lt: dayEnd }, scheduledEndAt: { $gt: dayStart } },
    ],
  })
    .select(
      'publicId kind published status components startedAt resolvedAt scheduledStartAt scheduledEndAt completedEarlyAt cancelledAt announcedAt breakGlass'
    )
    .lean<UptimeIncident[]>();
}

async function loadExternalTransitions(startMs: number, endMs: number): Promise<UptimeExternalTransition[]> {
  const [before, within] = await Promise.all([
    StatusExternalTransition.findOne({ at: { $lt: new Date(startMs) } })
      .sort({ at: -1 })
      .lean<UptimeExternalTransition>(),
    StatusExternalTransition.find({ at: { $gte: new Date(startMs), $lt: new Date(endMs) } })
      .sort({ at: 1 })
      .lean<UptimeExternalTransition[]>(),
  ]);
  return before ? [before, ...within] : within;
}

/**
 * Recomputes and upserts one component's rollup for a UTC day. Returns null, writing nothing, for a
 * row that is not probed and for a day with no time inside the component's life.
 */
export async function recomputeDailyRollup(
  component: RollupComponent,
  day: string,
  now: Date
): Promise<IStatusDailyRollupDoc | null> {
  if (component.monitoring !== 'probed') return null;
  const { startMs, endMs } = dayBounds(day);
  // An interval confirmed before the day began can still cover its first seconds, never past the gap limit.
  const intervalFloor = new Date(startMs - INTERVAL_GAP_SECONDS * 1000);

  const [intervals, corrections, incidents, externalTransitions] = await Promise.all([
    StatusComponentInterval.find({
      componentKey: component.key,
      from: { $lt: new Date(endMs) },
      $or: [{ to: null, lastConfirmedAt: { $gt: intervalFloor } }, { to: { $gt: new Date(startMs) } }],
    }).lean<UptimeInterval[]>(),
    StatusHistoryCorrection.find({
      componentKey: component.key,
      from: { $lt: new Date(endMs) },
      to: { $gt: new Date(startMs) },
    }).lean<UptimeCorrection[]>(),
    loadIncidents(component.key, startMs, endMs),
    component.externallyMonitored ? loadExternalTransitions(startMs, endMs) : Promise.resolve([]),
  ]);

  const result = computeDayUptime({
    componentKey: component.key,
    day,
    monitoring: component.monitoring,
    externallyMonitored: component.externallyMonitored,
    createdAt: component.createdAt,
    now,
    intervals,
    externalTransitions,
    corrections,
    incidents,
  });
  if (!result || result.elapsedSeconds === 0) return null;

  const doc = toRollupDoc(component.key, result, now);
  await StatusDailyRollup.updateOne(
    { componentKey: component.key, day },
    { $set: doc },
    { upsert: true, runValidators: true }
  );
  return doc;
}

export interface RollupFailure {
  componentKey: string;
  day: string;
  /** The error's name, never its message. */
  errorClass: string;
}

export interface RollupRunResult {
  recomputed: number;
  /** Days that threw, so the caller keeps them dirty. */
  failedDays: string[];
  failures: RollupFailure[];
}

export async function recomputeDailyRollups(
  components: readonly RollupComponent[],
  days: readonly string[],
  now: Date
): Promise<RollupRunResult> {
  const failures: RollupFailure[] = [];
  let recomputed = 0;
  for (const day of days) {
    for (const component of components) {
      try {
        if (await recomputeDailyRollup(component, day, now)) recomputed += 1;
      } catch (error) {
        failures.push({
          componentKey: component.key,
          day,
          errorClass: error instanceof Error ? error.name : 'UnknownError',
        });
      }
    }
  }
  return { recomputed, failedDays: [...new Set(failures.map(f => f.day))].sort(), failures };
}
