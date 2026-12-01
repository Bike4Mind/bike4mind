import { describe, expect, it } from 'vitest';
import { computeDayUptime } from './uptime';
import {
  daysBetween,
  daysTouchedByCorrection,
  daysTouchedByExternalImport,
  daysTouchedByIncidentChange,
  MAX_DIRTY_DAYS_PER_TICK,
  planRollupDays,
  settleDirtyDays,
} from './dirtyDays';

const NOW = new Date('2026-03-10T12:00:00Z');
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

const plan = (overrides: Partial<Parameters<typeof planRollupDays>[0]> = {}) =>
  planRollupDays({
    now: NOW,
    dirtyDays: [],
    previousTickAt: minutesAgo(1),
    lastTodayRollupAt: minutesAgo(1),
    ...overrides,
  });

describe('planRollupDays', () => {
  it('recomputes today every 10 minutes and not before', () => {
    expect(plan({ lastTodayRollupAt: minutesAgo(5) }).days).toEqual([]);
    expect(plan({ lastTodayRollupAt: minutesAgo(9) }).days).toEqual([]);
    expect(plan({ lastTodayRollupAt: minutesAgo(10) }).days).toEqual(['2026-03-10']);
    expect(plan({ lastTodayRollupAt: null }).days).toEqual(['2026-03-10']);
  });

  it('the first tick of a UTC day marks yesterday dirty', () => {
    const result = plan({ previousTickAt: new Date('2026-03-09T23:59:00Z'), lastTodayRollupAt: minutesAgo(1) });
    expect(result.marked).toEqual(['2026-03-09']);
    expect(result.days).toEqual(['2026-03-09']);
    expect(plan({ previousTickAt: null }).marked).toEqual(['2026-03-09']);
  });

  it('a later tick of the same day does not', () => {
    const result = plan({ previousTickAt: new Date('2026-03-10T00:01:00Z') });
    expect(result.marked).toEqual([]);
    expect(result.days).toEqual([]);
  });

  it('marking yesterday works across a month boundary', () => {
    const result = planRollupDays({
      now: new Date('2026-03-01T00:00:30Z'),
      dirtyDays: [],
      previousTickAt: new Date('2026-02-28T23:59:30Z'),
      lastTodayRollupAt: new Date('2026-02-28T23:59:30Z'),
    });
    expect(result.days).toEqual(['2026-02-28']);
  });

  it('handles at most 10 dirty days per tick, newest first, and keeps the rest dirty', () => {
    const dirty = Array.from({ length: 14 }, (_, i) => `2026-02-${String(i + 1).padStart(2, '0')}`);
    const result = plan({ dirtyDays: dirty });
    expect(result.days).toHaveLength(MAX_DIRTY_DAYS_PER_TICK);
    expect(result.days[0]).toBe('2026-02-14');
    expect(result.remainingDirty).toEqual(['2026-02-04', '2026-02-03', '2026-02-02', '2026-02-01']);
  });

  it('today is on top of the dirty-day cap and goes first', () => {
    const dirty = Array.from({ length: 12 }, (_, i) => `2026-02-${String(i + 1).padStart(2, '0')}`);
    const result = plan({ dirtyDays: dirty, lastTodayRollupAt: null });
    expect(result.days).toHaveLength(MAX_DIRTY_DAYS_PER_TICK + 1);
    expect(result.days[0]).toBe('2026-03-10');
  });

  it('a dirty today is recomputed at once, outside the timer', () => {
    const result = plan({ dirtyDays: ['2026-03-10'], lastTodayRollupAt: minutesAgo(1) });
    expect(result.days).toEqual(['2026-03-10']);
    expect(result.remainingDirty).toEqual([]);
  });

  it('drops malformed and future days and de-duplicates', () => {
    const result = plan({ dirtyDays: ['nope', '2026-03-11', '2026-02-30', '2026-03-05', '2026-03-05'] });
    expect(result.days).toEqual(['2026-03-05']);
  });
});

describe('settleDirtyDays', () => {
  it('pulls the picked days that succeeded and leaves failed ones in the stored set', () => {
    const picked = plan({ dirtyDays: ['2026-03-01', '2026-03-02'], lastTodayRollupAt: null });
    expect(settleDirtyDays(picked, []).pull.sort()).toEqual(['2026-03-01', '2026-03-02', '2026-03-10']);
    expect(settleDirtyDays(picked, ['2026-03-02']).pull.sort()).toEqual(['2026-03-01', '2026-03-10']);
  });

  it('adds newly marked days that were not recomputed successfully', () => {
    const missed = planRollupDays({
      now: NOW,
      dirtyDays: [],
      previousTickAt: new Date('2026-02-20T10:00:00Z'),
      lastTodayRollupAt: minutesAgo(1),
    });
    expect(missed.marked).toHaveLength(18);
    expect(missed.days).toHaveLength(MAX_DIRTY_DAYS_PER_TICK);
    const update = settleDirtyDays(missed, ['2026-03-09']);
    expect(update.pull).toHaveLength(MAX_DIRTY_DAYS_PER_TICK - 1);
    expect(update.add).toContain('2026-03-09');
    expect(update.add).toContain('2026-02-20');
    expect(update.add).toHaveLength(18 - (MAX_DIRTY_DAYS_PER_TICK - 1));
  });
});

describe('a tick that was down across several midnights', () => {
  it('marks every day from the last tick through yesterday, and the first one reads No data', () => {
    const previousTickAt = new Date('2026-03-07T10:00:00Z');
    const result = plan({ previousTickAt, lastTodayRollupAt: minutesAgo(1) });
    expect(result.marked).toEqual(['2026-03-07', '2026-03-08', '2026-03-09']);
    expect(result.days).toEqual(['2026-03-09', '2026-03-08', '2026-03-07']);

    const first = computeDayUptime({
      componentKey: 'web-app',
      day: '2026-03-07',
      monitoring: 'probed',
      externallyMonitored: false,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      now: NOW,
      intervals: [
        {
          state: 'operational',
          from: new Date('2026-03-06T00:00:00Z'),
          to: null,
          lastConfirmedAt: previousTickAt,
        },
      ],
      externalTransitions: [],
      corrections: [],
      incidents: [],
    });
    expect(first!.uptime).toBeNull();
    expect(first!.barState).toBe('n');
    expect(first!.seconds.unknown).toBeGreaterThan(first!.seconds.operational);
  });

  it('never reaches back past the retention horizon', () => {
    const result = plan({ previousTickAt: new Date('2020-01-01T00:00:00Z') });
    expect(result.marked).toHaveLength(400);
  });
});

describe('daysBetween', () => {
  it('spans inclusive UTC days and never passes now', () => {
    expect(daysBetween(new Date('2026-03-08T23:00:00Z'), new Date('2026-03-09T01:00:00Z'), NOW)).toEqual([
      '2026-03-08',
      '2026-03-09',
    ]);
    expect(daysBetween(new Date('2026-03-09T01:00:00Z'), new Date('2026-04-01T00:00:00Z'), NOW)).toEqual([
      '2026-03-09',
      '2026-03-10',
    ]);
  });

  it('does not reach back past the retention horizon', () => {
    const days = daysBetween(new Date('2020-01-01T00:00:00Z'), NOW, NOW);
    expect(days).toHaveLength(401);
  });
});

describe('days touched by a change', () => {
  const incident = (overrides = {}) => ({
    kind: 'incident' as const,
    startedAt: new Date('2026-03-08T22:00:00Z'),
    resolvedAt: new Date('2026-03-09T02:00:00Z'),
    ...overrides,
  });

  it('an incident touches every day from its start to its end, or to now while open', () => {
    expect(daysTouchedByIncidentChange(null, incident(), NOW)).toEqual(['2026-03-08', '2026-03-09']);
    expect(daysTouchedByIncidentChange(null, incident({ resolvedAt: undefined }), NOW)).toEqual([
      '2026-03-08',
      '2026-03-09',
      '2026-03-10',
    ]);
  });

  it('an edit touches the union of the days before and after', () => {
    const before = incident({
      startedAt: new Date('2026-03-05T10:00:00Z'),
      resolvedAt: new Date('2026-03-05T11:00:00Z'),
    });
    expect(daysTouchedByIncidentChange(before, incident(), NOW)).toEqual(['2026-03-05', '2026-03-08', '2026-03-09']);
  });

  it('a retract (after is gone) still touches the old days', () => {
    expect(daysTouchedByIncidentChange(incident(), null, NOW)).toEqual(['2026-03-08', '2026-03-09']);
  });

  it('maintenance touches its window, ending at completion when completed early', () => {
    const maintenance = {
      kind: 'maintenance' as const,
      startedAt: new Date('2026-03-08T22:00:00Z'),
      scheduledStartAt: new Date('2026-03-08T22:00:00Z'),
      scheduledEndAt: new Date('2026-03-09T23:00:00Z'),
    };
    expect(daysTouchedByIncidentChange(null, maintenance, NOW)).toEqual(['2026-03-08', '2026-03-09']);
    expect(
      daysTouchedByIncidentChange(null, { ...maintenance, completedEarlyAt: new Date('2026-03-08T23:00:00Z') }, NOW)
    ).toEqual(['2026-03-08']);
  });

  it('a future maintenance touches no rolled-up day', () => {
    expect(
      daysTouchedByIncidentChange(
        null,
        {
          kind: 'maintenance',
          startedAt: new Date('2026-03-20T22:00:00Z'),
          scheduledStartAt: new Date('2026-03-20T22:00:00Z'),
          scheduledEndAt: new Date('2026-03-20T23:00:00Z'),
        },
        NOW
      )
    ).toEqual([]);
  });

  it('a history correction touches the days it covers', () => {
    expect(
      daysTouchedByCorrection({ from: new Date('2026-03-07T23:00:00Z'), to: new Date('2026-03-08T01:00:00Z') }, NOW)
    ).toEqual(['2026-03-07', '2026-03-08']);
  });

  it('an external import touches every day from the earliest transition to now', () => {
    expect(
      daysTouchedByExternalImport(
        [{ at: new Date('2026-03-09T05:00:00Z') }, { at: new Date('2026-03-09T03:00:00Z') }],
        NOW
      )
    ).toEqual(['2026-03-09', '2026-03-10']);
    expect(daysTouchedByExternalImport([], NOW)).toEqual([]);
  });
});
