import {
  barCodeForState,
  isComponentState,
  maintenanceEffectiveEndMs,
  STATE_SEVERITY,
  toEpochMs,
  uptimeFraction,
  worstState,
  type BarCode,
  type ComponentMonitoring,
  type ComponentState,
  type DisplayState,
  type StatusIncidentDoc,
} from '@bike4mind/common/status';

export const INTERVAL_GAP_SECONDS = 150;
export const MAINTENANCE_NOTICE_MS = 24 * 60 * 60 * 1000;
export const PARTIAL_OUTAGE_WEIGHT = 0.3;
export const BAR_MIN_STATE_SECONDS = 300;
export const COVERAGE_MIN_FRACTION = 0.5;

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface UptimeInterval {
  state: DisplayState;
  from: Date;
  /** Null while open: an open interval covers at most `INTERVAL_GAP_SECONDS` past its last confirmation. */
  to: Date | null;
  lastConfirmedAt: Date;
}

export interface UptimeExternalTransition {
  at: Date;
  state: 'up' | 'down' | 'unknown';
}

export interface UptimeCorrection {
  from: Date;
  to: Date;
}

export type UptimeIncident = Pick<StatusIncidentDoc, 'publicId' | 'kind' | 'published' | 'status' | 'components'> &
  Partial<
    Pick<
      StatusIncidentDoc,
      | 'startedAt'
      | 'resolvedAt'
      | 'scheduledStartAt'
      | 'scheduledEndAt'
      | 'completedEarlyAt'
      | 'cancelledAt'
      | 'announcedAt'
      | 'retracted'
      | 'breakGlass'
    >
  >;

export interface DayUptimeInput {
  componentKey: string;
  /** UTC day, YYYY-MM-DD. */
  day: string;
  monitoring: ComponentMonitoring;
  externallyMonitored: boolean;
  createdAt: Date;
  now: Date;
  intervals: readonly UptimeInterval[];
  /** Must include the latest transition before the day starts, so a gap at midnight reads its state. */
  externalTransitions: readonly UptimeExternalTransition[];
  corrections: readonly UptimeCorrection[];
  incidents: readonly UptimeIncident[];
}

export interface DayUptimeSeconds {
  operational: number;
  degraded: number;
  partial: number;
  major: number;
  maintenanceExcluded: number;
  unknown: number;
}

export interface DayUptime {
  day: string;
  seconds: DayUptimeSeconds;
  /** Seconds of the day inside the component's life and before `now`. */
  elapsedSeconds: number;
  observedSeconds: number;
  downtimeSeconds: number;
  /** Fraction in [0, 1], null when the day has no data. */
  uptime: number | null;
  barState: BarCode;
  incidentIds: string[];
}

export function isDayKey(value: string): boolean {
  if (!DAY_PATTERN.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

export function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function dayBounds(day: string): { startMs: number; endMs: number } {
  if (!isDayKey(day)) throw new Error(`Invalid UTC day: ${day}`);
  const startMs = Date.parse(`${day}T00:00:00.000Z`);
  return { startMs, endMs: startMs + DAY_MS };
}

export function shiftDay(day: string, days: number): string {
  return utcDayKey(new Date(dayBounds(day).startMs + days * DAY_MS));
}

interface Span {
  start: number;
  end: number;
}

interface IncidentSpan extends Span {
  /** The incident's own startedAt, used for which days it touches; `start` is the effective start. */
  ownStart: number;
  impact: ComponentState;
  publicId: string;
}

function listsComponent(incident: UptimeIncident, componentKey: string): ComponentState | null {
  let worst: ComponentState | null = null;
  for (const entry of incident.components) {
    if (entry.componentKey !== componentKey) continue;
    if (worst === null || STATE_SEVERITY[entry.impact] > STATE_SEVERITY[worst]) worst = entry.impact;
  }
  return worst;
}

/** startedAt, except a break-glass incident starts no earlier than its first write until a full admin confirms the backdate. */
export function incidentEffectiveStartMs(incident: Pick<UptimeIncident, 'startedAt' | 'breakGlass'>): number | null {
  const started = toEpochMs(incident.startedAt);
  if (started === null) return null;
  const breakGlass = incident.breakGlass;
  if (!breakGlass || breakGlass.backdateConfirmedBy) return started;
  const written = toEpochMs(breakGlass.firstWrittenAt);
  return written === null ? started : Math.max(started, written);
}

function incidentSpans(input: DayUptimeInput): IncidentSpan[] {
  const spans: IncidentSpan[] = [];
  for (const incident of input.incidents) {
    if (incident.kind !== 'incident' || !incident.published || incident.retracted) continue;
    const impact = listsComponent(incident, input.componentKey);
    const start = incidentEffectiveStartMs(incident);
    if (impact === null || start === null) continue;
    spans.push({
      start,
      ownStart: toEpochMs(incident.startedAt) ?? start,
      end: toEpochMs(incident.resolvedAt) ?? input.now.getTime(),
      impact,
      publicId: incident.publicId,
    });
  }
  return spans;
}

function maintenanceSpans(input: DayUptimeInput): Span[] {
  const spans: Span[] = [];
  for (const maintenance of input.incidents) {
    if (maintenance.kind !== 'maintenance' || !maintenance.published || maintenance.retracted) continue;
    if (maintenance.status === 'cancelled' || toEpochMs(maintenance.cancelledAt) !== null) continue;
    if (listsComponent(maintenance, input.componentKey) === null) continue;
    const start = toEpochMs(maintenance.scheduledStartAt);
    const announced = toEpochMs(maintenance.announcedAt);
    const end = maintenanceEffectiveEndMs(maintenance);
    if (start === null || announced === null || end === null) continue;
    if (start - announced < MAINTENANCE_NOTICE_MS) continue;
    spans.push({ start, end });
  }
  return spans;
}

function lastAtOrBefore<T>(sorted: readonly T[], key: (item: T) => number, ms: number): T | null {
  let low = 0;
  let high = sorted.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (key(sorted[mid]) <= ms) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found === -1 ? null : sorted[found];
}

function covers(spans: readonly Span[], ms: number): boolean {
  return spans.some(span => span.start <= ms && ms < span.end);
}

const EXTERNAL_STATE: Record<UptimeExternalTransition['state'], DisplayState> = {
  up: 'operational',
  down: 'major_outage',
  unknown: 'unknown',
};

function emptySeconds(): DayUptimeSeconds {
  return { operational: 0, degraded: 0, partial: 0, major: 0, maintenanceExcluded: 0, unknown: 0 };
}

function barFor(seconds: DayUptimeSeconds, uptime: number | null, incidentImpacts: readonly ComponentState[]): BarCode {
  const onlyExcluded =
    seconds.maintenanceExcluded > 0 &&
    seconds.degraded === 0 &&
    seconds.partial === 0 &&
    seconds.major === 0 &&
    seconds.unknown === 0;
  if (uptime === null && incidentImpacts.length === 0) return onlyExcluded ? 'x' : 'n';

  const qualifying: ComponentState[] = [];
  if (seconds.operational >= BAR_MIN_STATE_SECONDS) qualifying.push('operational');
  if (seconds.degraded >= BAR_MIN_STATE_SECONDS) qualifying.push('degraded');
  if (seconds.partial >= BAR_MIN_STATE_SECONDS) qualifying.push('partial_outage');
  if (seconds.major >= BAR_MIN_STATE_SECONDS) qualifying.push('major_outage');
  const worst = worstState([...qualifying, ...incidentImpacts]);
  if (isComponentState(worst) && worst !== 'operational') return barCodeForState(worst);
  if (onlyExcluded) return 'x';
  return uptime === null ? 'n' : 'o';
}

/** Null for manual and vendor rows, which have no uptime and no bars. */
export function computeDayUptime(input: DayUptimeInput): DayUptime | null {
  if (input.monitoring !== 'probed') return null;
  const { startMs: dayStart, endMs: dayEnd } = dayBounds(input.day);
  const nowMs = input.now.getTime();
  const lo = Math.max(dayStart, input.createdAt.getTime());
  const hi = Math.min(dayEnd, nowMs);
  const seconds = emptySeconds();
  if (hi <= lo) {
    return {
      day: input.day,
      seconds,
      elapsedSeconds: 0,
      observedSeconds: 0,
      downtimeSeconds: 0,
      uptime: null,
      barState: 'n',
      incidentIds: [],
    };
  }

  const gapMs = INTERVAL_GAP_SECONDS * 1000;
  const intervals = input.intervals
    .map(interval => ({
      from: interval.from.getTime(),
      to: interval.to ? interval.to.getTime() : interval.lastConfirmedAt.getTime() + gapMs,
      state: interval.state,
    }))
    .sort((a, b) => a.from - b.from);
  const external = input.externallyMonitored
    ? input.externalTransitions.map(t => ({ at: t.at.getTime(), state: t.state })).sort((a, b) => a.at - b.at)
    : [];
  const corrections: Span[] = input.corrections.map(c => ({ start: c.from.getTime(), end: c.to.getTime() }));
  const incidents = incidentSpans(input);
  const maintenance = maintenanceSpans(input);

  const edges = new Set<number>([lo, hi]);
  const addEdge = (ms: number) => {
    if (ms > lo && ms < hi) edges.add(ms);
  };
  for (const interval of intervals) {
    addEdge(interval.from);
    addEdge(interval.to);
  }
  for (const transition of external) addEdge(transition.at);
  for (const span of [...corrections, ...incidents, ...maintenance]) {
    addEdge(span.start);
    addEdge(span.end);
  }
  const points = [...edges].sort((a, b) => a - b);

  const autoAt = (ms: number): DisplayState => {
    if (covers(corrections, ms)) return 'unknown';
    const interval = lastAtOrBefore(intervals, i => i.from, ms);
    if (interval && ms < interval.to) return interval.state;
    if (!input.externallyMonitored) return 'unknown';
    const transition = lastAtOrBefore(external, t => t.at, ms);
    return transition ? EXTERNAL_STATE[transition.state] : 'unknown';
  };

  const ms = { operational: 0, degraded: 0, partial: 0, major: 0, maintenanceExcluded: 0, unknown: 0 };
  for (let i = 0; i < points.length - 1; i += 1) {
    const at = points[i];
    const length = points[i + 1] - at;
    const active = incidents.filter(span => span.start <= at && at < span.end);
    const floor = active.length === 0 ? null : worstState(active.map(span => span.impact));
    const real = worstState([autoAt(at), floor]);
    if (
      (real === 'partial_outage' || real === 'major_outage' || real === 'unknown') &&
      active.length === 0 &&
      covers(maintenance, at)
    ) {
      ms.maintenanceExcluded += length;
      continue;
    }
    if (real === 'operational') ms.operational += length;
    else if (real === 'degraded') ms.degraded += length;
    else if (real === 'partial_outage') ms.partial += length;
    else if (real === 'major_outage') ms.major += length;
    else ms.unknown += length;
  }

  seconds.operational = ms.operational / 1000;
  seconds.degraded = ms.degraded / 1000;
  seconds.partial = ms.partial / 1000;
  seconds.major = ms.major / 1000;
  seconds.maintenanceExcluded = ms.maintenanceExcluded / 1000;
  seconds.unknown = ms.unknown / 1000;

  const elapsedSeconds = (hi - lo) / 1000;
  const observedSeconds = seconds.operational + seconds.degraded + seconds.partial + seconds.major;
  const downtimeSeconds = seconds.major + PARTIAL_OUTAGE_WEIGHT * seconds.partial;
  const hasData =
    observedSeconds > 0 && observedSeconds >= COVERAGE_MIN_FRACTION * (elapsedSeconds - seconds.maintenanceExcluded);
  const uptime = hasData ? uptimeFraction(downtimeSeconds, observedSeconds) : null;

  const touching = incidents.filter(
    span =>
      span.ownStart <= nowMs && span.ownStart < dayEnd && touchesDay({ start: span.ownStart, end: span.end }, dayStart)
  );
  return {
    day: input.day,
    seconds,
    elapsedSeconds,
    observedSeconds,
    downtimeSeconds,
    uptime,
    barState: barFor(
      seconds,
      uptime,
      touching.map(span => span.impact)
    ),
    incidentIds: [...new Set(touching.map(span => span.publicId))].sort(),
  };
}

function touchesDay(span: Span, dayStart: number): boolean {
  return span.end > dayStart || (span.end === span.start && span.start >= dayStart);
}

/** 1 - sum(downtime) / sum(observed) over the days that have data, or null when none do. */
export function aggregateUptime(
  days: readonly { uptime: number | null; observedSeconds: number; downtimeSeconds: number }[]
): number | null {
  let observed = 0;
  let downtime = 0;
  for (const day of days) {
    if (day.uptime === null) continue;
    observed += day.observedSeconds;
    downtime += day.downtimeSeconds;
  }
  return uptimeFraction(downtime, observed);
}
