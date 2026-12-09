import { describe, expect, it } from 'vitest';
import {
  defaultHysteresis,
  resolveThresholds,
  stepProbeState,
  type ProbeStateRecord,
  type StepInput,
} from './hysteresis';
import type { ProbeFailImpact, ProbeResult, VendorProbeResult } from './registry';

const T0 = Date.parse('2026-01-01T00:00:00Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

const RESULTS: Record<string, ProbeResult> = {
  o: { outcome: 'ok' },
  d: { outcome: 'degraded' },
  f: { outcome: 'fail', errorClass: 'http_500' },
  s: { outcome: 'skipped' },
};

function inputAt(
  minute: number,
  thresholds: { fail: number; recover: number },
  failImpact: ProbeFailImpact,
  kind?: 'vendorFeed'
): StepInput {
  return {
    ...(kind ? { kind } : {}),
    probeKey: 'p',
    componentKey: 'c',
    failImpact,
    thresholds,
    resultAt: at(minute),
    scheduledAt: at(minute),
  };
}

function play(
  sequence: string,
  thresholds = { fail: 3, recover: 5 },
  failImpact: ProbeFailImpact = 'major',
  start: ProbeStateRecord | null = null
): ProbeStateRecord {
  let state = start;
  [...sequence].forEach((code, index) => {
    state = stepProbeState(state, RESULTS[code], inputAt(index + 1, thresholds, failImpact));
  });
  if (!state) throw new Error('empty sequence');
  return state;
}

const counters = (s: ProbeStateRecord) => [s.fails, s.degradeds, s.passes];

describe('hysteresis, one-minute defaults (N=3, M=5)', () => {
  it.each([
    ['two fails are not enough', 'ff', 'operational', [2, 0, 0]],
    ['three fails fail the probe', 'fff', 'major_outage', [3, 0, 0]],
    ['an ok resets the fail count', 'ffoff', 'operational', [2, 0, 0]],
    ['skipped counts neither way', 'fsff', 'major_outage', [3, 0, 0]],
    ['skipped does not reset a streak', 'ffsf', 'major_outage', [3, 0, 0]],
    ['three degraded results degrade the probe', 'ddd', 'degraded', [0, 3, 0]],
    ['an ok resets the degraded count', 'ddod', 'operational', [0, 1, 0]],
    ['a fail does not reset the degraded count', 'ddfd', 'degraded', [1, 3, 0]],
    ['alternating fail and degraded fails the probe at the fifth result', 'fdfdf', 'major_outage', [3, 0, 0]],
    ['alternating fail and degraded is not failing before the fifth', 'fdfd', 'operational', [2, 2, 0]],
    ['alternating degraded and fail degrades at the fifth result', 'dfdfd', 'degraded', [2, 3, 0]],
    ['and fails on the next fail', 'dfdfdf', 'major_outage', [3, 0, 0]],
    ['a degraded result while degraded keeps it degraded', 'dddd', 'degraded', [0, 4, 0]],
    ['a degraded result while degraded clears the ok count', 'dddood', 'degraded', [0, 1, 0]],
    ['five oks recover a degraded probe', 'dddooooo', 'operational', [0, 0, 5]],
    ['four oks do not', 'dddoooo', 'degraded', [0, 0, 4]],
    ['a degraded result restarts recovery', 'dddoooodooooo', 'operational', [0, 0, 5]],
    ['a fail while degraded counts toward failing', 'dddf', 'degraded', [1, 3, 0]],
    ['three fails while degraded fail the probe', 'dddfff', 'major_outage', [3, 0, 0]],
    ['five oks leave failing', 'fffooooo', 'operational', [0, 0, 0]],
    ['four oks do not leave failing', 'fffoooo', 'major_outage', [3, 0, 4]],
    ['skipped does not advance recovery', 'fffoosoo', 'major_outage', [3, 0, 4]],
    ['a fail restarts recovery', 'fffoooofooooo', 'operational', [0, 0, 0]],
    ['a fail during recovery clears the ok count', 'fffooofoo', 'major_outage', [4, 0, 2]],
    ['recovery lands on degraded if any result was degraded', 'fffooodo', 'degraded', [0, 0, 0]],
    ['all degraded recovery lands on degraded', 'fffddddd', 'degraded', [0, 0, 0]],
    ['degraded and ok results do not reset each other while failing', 'fffodood', 'degraded', [0, 0, 0]],
  ])('%s', (_name, sequence, state, expectedCounters) => {
    const result = play(sequence);
    expect(result.state).toBe(state);
    expect(counters(result)).toEqual(expectedCounters);
  });
});

describe('hysteresis, five-minute defaults (N=2, M=2)', () => {
  it.each([
    ['one fail is not enough', 'f', 'operational'],
    ['two fails fail the probe', 'ff', 'major_outage'],
    ['two oks recover', 'ffoo', 'operational'],
    ['one ok does not', 'ffo', 'major_outage'],
    ['two degraded degrade', 'dd', 'degraded'],
    ['two oks recover a degraded probe', 'ddoo', 'operational'],
  ])('%s', (_name, sequence, state) => {
    expect(play(sequence, { fail: 2, recover: 2 }).state).toBe(state);
  });
});

describe('fail impact', () => {
  it.each([
    ['major', 'major_outage'],
    ['partial', 'partial_outage'],
  ] as const)('%s maps to %s', (impact, state) => {
    expect(play('fff', { fail: 3, recover: 5 }, impact).state).toBe(state);
    expect(play('fffooooo', { fail: 3, recover: 5 }, impact).state).toBe('operational');
  });
});

describe('1/1 thresholds', () => {
  it.each([
    ['f', 'major_outage'],
    ['fo', 'operational'],
    ['d', 'degraded'],
    ['do', 'operational'],
    ['fd', 'degraded'],
  ])('%s', (sequence, state) => {
    expect(play(sequence, { fail: 1, recover: 1 }).state).toBe(state);
  });
});

describe('bookkeeping', () => {
  it('starts a never-run probe from passing with zero counters', () => {
    const first = stepProbeState(null, RESULTS.o, inputAt(1, { fail: 3, recover: 5 }, 'major'));
    expect(first).toMatchObject({ state: 'operational', fails: 0, degradeds: 0, passes: 1 });
  });

  it('a skipped result records the scheduled time and nothing else', () => {
    const before = play('ffo');
    const after = stepProbeState(before, RESULTS.s, inputAt(30, { fail: 3, recover: 5 }, 'major'));
    expect(after).toEqual({ ...before, lastRunScheduledAt: at(30) });
    expect(after.lastResultAt).toEqual(before.lastResultAt);
  });

  it('a skipped first result leaves a record that reads stale', () => {
    const first = stepProbeState(null, RESULTS.s, inputAt(1, { fail: 3, recover: 5 }, 'major'));
    expect(first.lastResultAt.getTime()).toBe(0);
    expect(first.lastRunScheduledAt).toEqual(at(1));
  });

  it('a missed tick is invisible: counters carry across a gap', () => {
    let state = play('ff');
    state = stepProbeState(state, RESULTS.f, { ...inputAt(40, { fail: 3, recover: 5 }, 'major'), scheduledAt: at(40) });
    expect(state.state).toBe('major_outage');
  });

  it('moves lastChangeAt only when the state changes', () => {
    let state = play('f');
    expect(state.lastChangeAt).toEqual(at(1));
    state = stepProbeState(state, RESULTS.f, inputAt(2, { fail: 2, recover: 2 }, 'major'));
    expect(state.state).toBe('major_outage');
    expect(state.lastChangeAt).toEqual(at(2));
    state = stepProbeState(state, RESULTS.f, inputAt(3, { fail: 2, recover: 2 }, 'major'));
    expect(state.lastChangeAt).toEqual(at(2));
    expect(state.lastResultAt).toEqual(at(3));
  });

  it('keeps the last error class until a new one arrives', () => {
    const failed = play('f');
    expect(failed.lastErrorClass).toBe('http_500');
    const ok = stepProbeState(failed, RESULTS.o, inputAt(2, { fail: 3, recover: 5 }, 'major'));
    expect(ok.lastErrorClass).toBe('http_500');
  });

  it('a classless degraded or failed result drops the last error class', () => {
    const failed = play('f');
    const degraded = stepProbeState(failed, RESULTS.d, inputAt(2, { fail: 3, recover: 5 }, 'major'));
    expect(degraded.lastErrorClass).toBeUndefined();
    const refailed = stepProbeState(failed, { outcome: 'fail' }, inputAt(2, { fail: 3, recover: 5 }, 'major'));
    expect(refailed.lastErrorClass).toBeUndefined();
  });

  it('treats a stored unknown as passing', () => {
    const start = { ...play('o'), state: 'unknown' as const };
    expect(play('o', { fail: 3, recover: 5 }, 'major', start).state).toBe('operational');
    const afterFail = play('f', { fail: 3, recover: 5 }, 'major', start);
    expect(afterFail).toMatchObject({ state: 'operational', fails: 1 });
  });

  it('external down on app.health: one fail goes straight to the fail state', () => {
    const thresholds = resolveThresholds({
      probe: { key: 'app.health', hysteresis: { fail: 3, recover: 5 } },
      externalDown: true,
    });
    const next = stepProbeState(null, RESULTS.f, inputAt(1, thresholds, 'major'));
    expect(next.state).toBe('major_outage');
  });

  it('does not mutate the previous record', () => {
    const before = play('ff');
    const snapshot = { ...before };
    stepProbeState(before, RESULTS.f, inputAt(9, { fail: 3, recover: 5 }, 'major'));
    expect(before).toEqual(snapshot);
  });
});

describe('probes whose skip means unconfigured', () => {
  const unconfigured = (minute: number) => ({
    ...inputAt(minute, { fail: 2, recover: 2 }, 'partial'),
    skipMeansUnconfigured: true,
  });
  const notConfigured: ProbeResult = { outcome: 'skipped', errorClass: 'not_configured' };

  it('a never-configured first skip reads unknown and not configured', () => {
    const first = stepProbeState(null, notConfigured, unconfigured(1));
    expect(first).toMatchObject({ state: 'unknown', lastErrorClass: 'not_configured' });
    expect(first.lastResultAt.getTime()).toBe(0);
  });

  it('a skip after an outage resets to unknown instead of freezing the outage', () => {
    const failing = play('ff', { fail: 2, recover: 2 }, 'partial');
    expect(failing.state).toBe('partial_outage');
    const after = stepProbeState(failing, { outcome: 'skipped', errorClass: 'not_authorized' }, unconfigured(10));
    expect(after).toMatchObject({ state: 'unknown', fails: 0, degradeds: 0, passes: 0 });
    expect(after.lastErrorClass).toBe('not_authorized');
    expect(after.lastChangeAt).toEqual(at(10));
    expect(after.lastResultAt).toEqual(failing.lastResultAt);
    expect(stepProbeState(after, RESULTS.o, unconfigured(11)).state).toBe('operational');
  });

  it('a budget skip still holds the stored state', () => {
    const failing = play('ff', { fail: 2, recover: 2 }, 'partial');
    const after = stepProbeState(failing, { outcome: 'skipped', errorClass: 'budget' }, unconfigured(10));
    expect(after).toEqual({ ...failing, lastRunScheduledAt: at(10) });
  });
});

describe('vendor feed probes', () => {
  const T = { fail: 1, recover: 1 };
  const feed = (
    indicator: VendorProbeResult['indicator'],
    outcome: ProbeResult['outcome'] = 'ok'
  ): VendorProbeResult => ({ outcome, indicator });
  const step = (prev: ProbeStateRecord | null, result: ProbeResult, minute: number) =>
    stepProbeState(prev, result, inputAt(minute, T, 'partial', 'vendorFeed'));

  it.each([
    ['none', 'operational'],
    ['minor', 'degraded'],
    ['major', 'partial_outage'],
    ['critical', 'major_outage'],
    ['unknown', 'unknown'],
  ] as const)('indicator %s is stored as %s', (indicator, state) => {
    const next = step(null, feed(indicator), 1);
    expect(next.state).toBe(state);
    expect(next.lastResultAt).toEqual(at(1));
  });

  it('recovers on the next none and moves lastChangeAt on each change', () => {
    const down = step(null, feed('critical', 'fail'), 1);
    const up = step(down, feed('none'), 2);
    expect(up.state).toBe('operational');
    expect(up.lastChangeAt).toEqual(at(2));
  });

  it('a result without an indicator keeps state and lastResultAt, and never reaches the fail counters', () => {
    const good = step(null, feed('none'), 1);
    const failed = step(good, { outcome: 'fail', errorClass: 'timeout' }, 2);
    expect(failed).toEqual({ ...good, lastRunScheduledAt: at(2), lastErrorClass: 'timeout' });
    const again = step(failed, { outcome: 'fail', errorClass: 'timeout' }, 3);
    expect(again.state).toBe('operational');
    expect(again.fails).toBe(0);
  });

  it('a feed probe is chosen by kind, not by the result shape', () => {
    const next = stepProbeState(null, feed('critical', 'fail'), inputAt(1, T, 'partial'));
    expect(next.state).toBe('partial_outage');
  });

  it('a skipped feed result changes nothing', () => {
    const down = step(null, feed('major', 'fail'), 1);
    expect(step(down, { outcome: 'skipped' }, 2).state).toBe('partial_outage');
  });
});

describe('default thresholds', () => {
  it.each([
    [60, { fail: 3, recover: 5 }],
    [300, { fail: 2, recover: 2 }],
  ])('%i s probes', (interval, expected) => {
    expect(defaultHysteresis(interval)).toEqual(expected);
  });
});

describe('resolveThresholds precedence', () => {
  const appHealth = { key: 'app.health', hysteresis: { fail: 3, recover: 5 } };
  const other = { key: 'completions.health', hysteresis: { fail: 3, recover: 5 } };

  it.each([
    ['probe default', { probe: other }, { fail: 3, recover: 5 }],
    ['manual mode is 1/1', { probe: other, manualMode: true }, { fail: 1, recover: 1 }],
    [
      'an override beats the default',
      { probe: other, componentOverride: { fail: 4, recover: 7 } },
      { fail: 4, recover: 7 },
    ],
    [
      'an override beats manual mode',
      { probe: other, manualMode: true, componentOverride: { fail: 4, recover: 7 } },
      { fail: 4, recover: 7 },
    ],
    ['external down sets app.health fail to 1', { probe: appHealth, externalDown: true }, { fail: 1, recover: 5 }],
    [
      'external down beats an override for fail only',
      { probe: appHealth, externalDown: true, componentOverride: { fail: 6, recover: 9 } },
      { fail: 1, recover: 9 },
    ],
    [
      'external down beats manual mode',
      { probe: appHealth, externalDown: true, manualMode: true },
      { fail: 1, recover: 1 },
    ],
    ['external down leaves other probes alone', { probe: other, externalDown: true }, { fail: 3, recover: 5 }],
    [
      'a bad probe default is clamped',
      { probe: { key: 'x', hysteresis: { fail: 99, recover: 0 } } },
      { fail: 10, recover: 1 },
    ],
    [
      'a non-finite probe default falls back',
      { probe: { key: 'x', hysteresis: { fail: Number.NaN, recover: Number.NaN } } },
      { fail: 3, recover: 5 },
    ],
    [
      'an override is clamped to N 1-10 and M 1-20',
      { probe: other, componentOverride: { fail: 99, recover: 99 } },
      { fail: 10, recover: 20 },
    ],
    [
      'an override is clamped from below',
      { probe: other, componentOverride: { fail: 0, recover: -3 } },
      { fail: 1, recover: 1 },
    ],
    [
      'a non-finite override is ignored',
      { probe: other, componentOverride: { fail: Number.NaN, recover: 6 } },
      { fail: 3, recover: 6 },
    ],
  ])('%s', (_name, input, expected) => {
    expect(resolveThresholds(input)).toEqual(expected);
  });
});
