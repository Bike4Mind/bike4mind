import { describe, expect, it } from 'vitest';
import { effectiveScheduledAt, isProbeDue, selectDueProbes } from './schedule';

const T0 = Date.parse('2026-01-01T00:00:00Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000);

describe('isProbeDue', () => {
  it('runs a probe that has no state', () => {
    expect(isProbeDue({ intervalSec: 60 }, null, at(0))).toBe(true);
  });

  it.each([
    ['60 s probe, 60 s later', 60, 60, true],
    ['60 s probe, early by 14 s jitter', 60, 46, true],
    ['60 s probe, early by exactly 15 s', 60, 45, true],
    ['60 s probe, early by 16 s', 60, 44, false],
    ['60 s probe, late by 20 s', 60, 80, true],
    ['60 s probe, the same tick again', 60, 0, false],
    ['300 s probe, one tick later', 300, 60, false],
    ['300 s probe, four ticks later', 300, 240, false],
    ['300 s probe, five ticks later', 300, 300, true],
    ['300 s probe, 285 s later', 300, 285, true],
    ['300 s probe, 284 s later', 300, 284, false],
    ['300 s probe, after a long gap', 300, 3600, true],
    ['a clock step backwards', 60, -30, false],
  ])('%s', (_name, interval, elapsed, due) => {
    expect(isProbeDue({ intervalSec: interval }, { lastRunScheduledAt: at(0) }, at(elapsed))).toBe(due);
  });

  it('measures from scheduled times, so a slow run never skips the next tick', () => {
    let last = at(0);
    const runs: number[] = [];
    for (let tick = 1; tick <= 10; tick++) {
      const scheduled = at(tick * 60 + (tick % 2 === 0 ? 7 : -7));
      if (isProbeDue({ intervalSec: 60 }, { lastRunScheduledAt: last }, scheduled)) {
        runs.push(tick);
        last = scheduled;
      }
    }
    expect(runs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('runs a 300 s probe every fifth jittered tick', () => {
    let last = at(0);
    const runs: number[] = [];
    for (let tick = 1; tick <= 15; tick++) {
      const scheduled = at(tick * 60 + (tick % 3) * 6 - 6);
      if (isProbeDue({ intervalSec: 300 }, { lastRunScheduledAt: last }, scheduled)) {
        runs.push(tick);
        last = scheduled;
      }
    }
    expect(runs).toEqual([5, 10, 15]);
  });
});

describe('manual mode then scheduled ticks', () => {
  it('a manual run uses now, and the next scheduled tick is judged against it', () => {
    const manualAt = effectiveScheduledAt('manual', at(0), at(100));
    const state = { lastRunScheduledAt: manualAt };
    expect(isProbeDue({ intervalSec: 60 }, state, at(120))).toBe(false);
    expect(isProbeDue({ intervalSec: 60 }, state, at(145))).toBe(true);
    expect(isProbeDue({ intervalSec: 300 }, state, at(360))).toBe(false);
    expect(isProbeDue({ intervalSec: 300 }, state, at(385))).toBe(true);
  });
});

describe('selectDueProbes', () => {
  const probes = [
    { key: 'a', intervalSec: 60 },
    { key: 'b', intervalSec: 300 },
    { key: 'c', intervalSec: 300 },
  ];

  it('selects by each probe own interval and runs new probes', () => {
    const states = new Map([
      ['a', { lastRunScheduledAt: at(0) }],
      ['b', { lastRunScheduledAt: at(0) }],
    ]);
    expect(selectDueProbes(probes, states, at(60)).map(p => p.key)).toEqual(['a', 'c']);
    expect(selectDueProbes(probes, states, at(300)).map(p => p.key)).toEqual(['a', 'b', 'c']);
  });
});

describe('effectiveScheduledAt', () => {
  const now = at(500);
  it.each([
    ['scheduled mode uses the event time', 'scheduled', at(480), at(480)],
    ['scheduled mode without an event time falls back to now', 'scheduled', null, now],
    ['manual mode always uses now', 'manual', at(480), now],
  ] as const)('%s', (_name, mode, scheduled, expected) => {
    expect(effectiveScheduledAt(mode, scheduled, now)).toEqual(expected);
  });
});
