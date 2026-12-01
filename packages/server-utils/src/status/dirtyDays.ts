import { maintenanceEffectiveEndMs, toEpochMs, type StatusIncidentDoc } from '@bike4mind/common/status';
import { STATUS_DAILY_ROLLUP_RETENTION_DAYS } from '@bike4mind/database';
import { DUE_TOLERANCE_MS } from './schedule';
import { dayBounds, isDayKey, shiftDay, utcDayKey } from './uptime';

export const TODAY_ROLLUP_INTERVAL_MS = 10 * 60 * 1000;
export const MAX_DIRTY_DAYS_PER_TICK = 10;

export interface RollupPlanInput {
  now: Date;
  /** The stored dirty set. Entries that are not UTC days, or lie in the future, are dropped. */
  dirtyDays: readonly string[];
  /** When the previous tick ran, or null for the first ever tick. */
  previousTickAt: Date | null;
  /** When today's rollup was last recomputed, or null if never. */
  lastTodayRollupAt: Date | null;
}

export interface RollupPlan {
  today: string;
  /** Today first when due, then the dirty days to recompute, newest first and capped. */
  days: string[];
  /** Dirty days not picked this tick (beyond the cap); they stay dirty. */
  remainingDirty: string[];
  /** Days this tick newly marked dirty: the first tick of a UTC day marks every day since the previous tick. */
  marked: string[];
}

export function planRollupDays(input: RollupPlanInput): RollupPlan {
  const today = utcDayKey(input.now);
  const dirty = new Set(input.dirtyDays.filter(day => isDayKey(day) && day <= today));

  const firstTickOfDay = !input.previousTickAt || utcDayKey(input.previousTickAt) < today;
  const marked: string[] = [];
  if (firstTickOfDay) {
    const yesterday = shiftDay(today, -1);
    const missed = input.previousTickAt
      ? daysBetween(input.previousTickAt, new Date(dayBounds(today).startMs - 1), input.now)
      : [yesterday];
    for (const day of missed) {
      dirty.add(day);
      marked.push(day);
    }
  }

  const todayDue =
    dirty.has(today) ||
    !input.lastTodayRollupAt ||
    input.now.getTime() - input.lastTodayRollupAt.getTime() >= TODAY_ROLLUP_INTERVAL_MS - DUE_TOLERANCE_MS;
  dirty.delete(today);

  const ordered = [...dirty].sort().reverse();
  const picked = ordered.slice(0, MAX_DIRTY_DAYS_PER_TICK);
  return {
    today,
    days: todayDue ? [today, ...picked] : picked,
    remainingDirty: ordered.slice(MAX_DIRTY_DAYS_PER_TICK),
    marked,
  };
}

export interface DirtyDayUpdate {
  /** Picked days that recomputed successfully: `$pull` these only, never `$set` the whole array. */
  pull: string[];
  /** Newly marked days still owing a recompute (beyond the cap, or failed): `$addToSet` these. */
  add: string[];
}

export function settleDirtyDays(plan: RollupPlan, failedDays: readonly string[]): DirtyDayUpdate {
  const failed = new Set(failedDays);
  const pull = plan.days.filter(day => !failed.has(day));
  const pulled = new Set(pull);
  return { pull, add: plan.marked.filter(day => !pulled.has(day)) };
}

/** Every UTC day from `from` to `to`, inclusive, never before the rollup retention horizon or after `now`. */
export function daysBetween(from: Date, to: Date, now: Date): string[] {
  const oldest = utcDayKey(new Date(now.getTime() - STATUS_DAILY_ROLLUP_RETENTION_DAYS * 86_400_000));
  const first = utcDayKey(from) < oldest ? oldest : utcDayKey(from);
  const last = utcDayKey(to.getTime() > now.getTime() ? now : to);
  const days: string[] = [];
  for (let day = first; day <= last; day = shiftDay(day, 1)) days.push(day);
  return days;
}

type IncidentSpanFields = Pick<
  StatusIncidentDoc,
  'kind' | 'startedAt' | 'resolvedAt' | 'scheduledStartAt' | 'scheduledEndAt' | 'completedEarlyAt'
>;

function incidentDays(incident: IncidentSpanFields, now: Date): string[] {
  if (incident.kind === 'maintenance') {
    const start = toEpochMs(incident.scheduledStartAt);
    const end = maintenanceEffectiveEndMs(incident);
    if (start === null || end === null) return [];
    return daysBetween(new Date(start), new Date(Math.max(start, end)), now);
  }
  const start = toEpochMs(incident.startedAt);
  if (start === null) return [];
  const end = toEpochMs(incident.resolvedAt) ?? now.getTime();
  return daysBetween(new Date(start), new Date(Math.max(start, end)), now);
}

/**
 * Days an incident create, edit, backdate confirmation, resolve or retract can change: the union over
 * the document before and after, each from its start to its end (or now while open).
 */
export function daysTouchedByIncidentChange(
  before: IncidentSpanFields | null,
  after: IncidentSpanFields | null,
  now: Date
): string[] {
  const days = new Set<string>();
  for (const incident of [before, after]) {
    if (incident) for (const day of incidentDays(incident, now)) days.add(day);
  }
  return [...days].sort();
}

export function daysTouchedByCorrection(correction: { from: Date; to: Date }, now: Date): string[] {
  return daysBetween(correction.from, correction.to, now);
}

/** A transition changes the state it fills from its own time until the next transition, so every day from the earliest one to `now`. */
export function daysTouchedByExternalImport(transitions: readonly { at: Date }[], now: Date): string[] {
  if (transitions.length === 0) return [];
  const earliest = transitions.reduce((min, t) => (t.at.getTime() < min.getTime() ? t.at : min), transitions[0].at);
  return daysBetween(earliest, now, now);
}
