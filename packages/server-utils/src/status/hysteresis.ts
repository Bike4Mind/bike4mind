import type { DisplayState } from '@bike4mind/common/status';
import { vendorIndicatorToState } from '@bike4mind/common/status';
import type { ProbeHysteresis, ProbeFailImpact, ProbeResult, StatusProbe, VendorProbeResult } from './registry';

/** Mirrors the stored probe state document. */
export interface ProbeStateRecord {
  probeKey: string;
  componentKey: string;
  state: DisplayState;
  fails: number;
  degradeds: number;
  passes: number;
  lastResultAt: Date;
  lastRunScheduledAt: Date;
  lastChangeAt: Date;
  lastErrorClass?: string;
}

export const APP_HEALTH_PROBE_KEY = 'app.health';
export const VENDOR_FEED_HYSTERESIS: ProbeHysteresis = { fail: 1, recover: 1 };

export const FAIL_N_RANGE = { min: 1, max: 10 } as const;
export const RECOVER_M_RANGE = { min: 1, max: 20 } as const;

/** Defaults by cadence: one-minute probes 3/5, five-minute probes 2/2. */
export function defaultHysteresis(intervalSec: number): ProbeHysteresis {
  return intervalSec <= 60 ? { fail: 3, recover: 5 } : { fail: 2, recover: 2 };
}

function clampInt(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export interface ThresholdInput {
  probe: Pick<StatusProbe, 'key' | 'hysteresis'>;
  componentOverride?: { fail: number; recover: number } | null;
  manualMode?: boolean;
  externalDown?: boolean;
}

/** Precedence: external-down on app.health (fail N only), component override, manual mode 1/1, probe default. */
export function resolveThresholds(input: ThresholdInput): ProbeHysteresis {
  const override = input.componentOverride;
  const overrideFail = override ? clampInt(override.fail, FAIL_N_RANGE.min, FAIL_N_RANGE.max) : null;
  const overrideRecover = override ? clampInt(override.recover, RECOVER_M_RANGE.min, RECOVER_M_RANGE.max) : null;

  const probeDefault = {
    fail: clampInt(input.probe.hysteresis?.fail, FAIL_N_RANGE.min, FAIL_N_RANGE.max) ?? defaultHysteresis(60).fail,
    recover:
      clampInt(input.probe.hysteresis?.recover, RECOVER_M_RANGE.min, RECOVER_M_RANGE.max) ??
      defaultHysteresis(60).recover,
  };
  const base = input.manualMode ? { fail: 1, recover: 1 } : probeDefault;
  const resolved: ProbeHysteresis = {
    fail: overrideFail ?? base.fail,
    recover: overrideRecover ?? base.recover,
  };
  if (input.externalDown && input.probe.key === APP_HEALTH_PROBE_KEY) resolved.fail = 1;
  return resolved;
}

export interface StepInput {
  /** Set from the probe definition: a feed probe stores the vendor's indicator, not counters. */
  kind?: 'vendorFeed';
  /** Set from the probe definition; see StatusProbe.skipMeansUnconfigured. */
  skipMeansUnconfigured?: boolean;
  probeKey: string;
  componentKey: string;
  failImpact: ProbeFailImpact;
  thresholds: ProbeHysteresis;
  resultAt: Date;
  scheduledAt: Date;
}

type Phase = 'passing' | 'degraded' | 'failing';

function phaseOf(state: DisplayState): Phase {
  if (state === 'degraded') return 'degraded';
  if (state === 'partial_outage' || state === 'major_outage') return 'failing';
  return 'passing';
}

export function failStateFor(impact: ProbeFailImpact): DisplayState {
  return impact === 'major' ? 'major_outage' : 'partial_outage';
}

/**
 * A feed result without an indicator carries no information: state and lastResultAt stay, so
 * a feed that keeps failing turns unknown through staleness, not at the first error.
 */
export function stepProbeState(
  previous: ProbeStateRecord | null,
  result: ProbeResult | VendorProbeResult,
  input: StepInput
): ProbeStateRecord {
  const prev: ProbeStateRecord = previous ?? {
    probeKey: input.probeKey,
    componentKey: input.componentKey,
    state: 'operational',
    fails: 0,
    degradeds: 0,
    passes: 0,
    lastResultAt: new Date(0),
    lastRunScheduledAt: new Date(0),
    lastChangeAt: input.resultAt,
  };

  if (result.outcome === 'skipped') {
    // A budget skip comes from the tick, not the probe, and says nothing about the target.
    if (!input.skipMeansUnconfigured || result.errorClass === 'budget') {
      return { ...prev, lastRunScheduledAt: input.scheduledAt };
    }
    return {
      ...prev,
      state: 'unknown',
      fails: 0,
      degradeds: 0,
      passes: 0,
      lastRunScheduledAt: input.scheduledAt,
      lastChangeAt: prev.state === 'unknown' ? prev.lastChangeAt : input.resultAt,
      lastErrorClass: result.errorClass ?? 'not_configured',
    };
  }

  if (input.kind === 'vendorFeed') {
    const indicator = (result as Partial<VendorProbeResult>).indicator;
    const next: ProbeStateRecord = {
      ...prev,
      lastRunScheduledAt: input.scheduledAt,
      ...(result.errorClass === undefined ? {} : { lastErrorClass: result.errorClass }),
    };
    if (indicator === undefined) return next;
    next.state = vendorIndicatorToState(indicator);
    next.lastResultAt = input.resultAt;
    next.fails = 0;
    next.degradeds = 0;
    next.passes = 0;
    if (next.state !== prev.state) next.lastChangeAt = input.resultAt;
    return next;
  }

  const next: ProbeStateRecord = { ...prev, lastResultAt: input.resultAt, lastRunScheduledAt: input.scheduledAt };
  // A classless degraded or failed result is a new cause; an ok one keeps the class while the probe recovers.
  if (result.errorClass !== undefined) next.lastErrorClass = result.errorClass;
  else if (result.outcome !== 'ok') delete next.lastErrorClass;

  applyCounters(next, phaseOf(prev.state), result.outcome, input);

  if (next.state !== prev.state) next.lastChangeAt = input.resultAt;
  return next;
}

function applyCounters(
  next: ProbeStateRecord,
  phase: Phase,
  outcome: Exclude<ProbeResult['outcome'], 'skipped'>,
  input: StepInput
): void {
  const { fail: n, recover: m } = input.thresholds;
  const failState = failStateFor(input.failImpact);
  if (phase === 'passing') next.state = 'operational';

  if (outcome === 'fail') {
    next.fails += 1;
    next.passes = 0;
    if (phase === 'failing' || next.fails >= n) {
      next.degradeds = 0;
      next.state = failState;
    }
    return;
  }

  if (phase === 'failing') {
    if (outcome === 'ok') next.passes += 1;
    else next.degradeds += 1;
    if (next.passes + next.degradeds >= m) {
      next.state = next.degradeds > 0 ? 'degraded' : 'operational';
      next.fails = 0;
      next.passes = 0;
      next.degradeds = 0;
    } else {
      next.state = failState;
    }
    return;
  }

  if (outcome === 'degraded') {
    next.degradeds += 1;
    next.passes = 0;
    if (next.degradeds >= n) next.state = 'degraded';
    return;
  }

  next.passes += 1;
  next.fails = 0;
  next.degradeds = 0;
  if (phase === 'degraded' && next.passes >= m) next.state = 'operational';
}
