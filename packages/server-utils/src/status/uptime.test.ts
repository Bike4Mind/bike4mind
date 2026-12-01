import { describe, expect, it } from 'vitest';
import { formatUptimePercent, type DisplayState } from '@bike4mind/common/status';
import {
  aggregateUptime,
  computeDayUptime,
  dayBounds,
  incidentEffectiveStartMs,
  isDayKey,
  shiftDay,
  utcDayKey,
  type DayUptime,
  type DayUptimeInput,
  type UptimeIncident,
} from './uptime';

const DAY = '2026-03-10';
const at = (time: string, day = DAY) => new Date(`${day}T${time}Z`);
const HOUR = 3600;
const FULL_DAY = 86_400;

const END = at('00:00:00', '2026-03-11');

/** A closed interval; `to` defaults to the end of the day. */
const closed = (state: DisplayState, from: string, to?: string) => {
  const end = to ? at(to) : END;
  return { state, from: at(from), to: end, lastConfirmedAt: end };
};

const wholeDay = (state: DisplayState = 'operational') => [
  { state, from: at('00:00:00', '2026-03-09'), to: END, lastConfirmedAt: END },
];

const incident = (overrides: Partial<UptimeIncident> = {}): UptimeIncident => ({
  publicId: 'abcdefghij',
  kind: 'incident',
  published: true,
  status: 'resolved',
  components: [{ componentKey: 'web-app', impact: 'major_outage' }],
  startedAt: at('10:00:00'),
  resolvedAt: at('11:00:00'),
  ...overrides,
});

const maintenance = (overrides: Partial<UptimeIncident> = {}): UptimeIncident => ({
  publicId: 'mmmmmmmmmm',
  kind: 'maintenance',
  published: true,
  status: 'scheduled',
  components: [{ componentKey: 'web-app', impact: 'major_outage' }],
  startedAt: at('10:00:00'),
  scheduledStartAt: at('10:00:00'),
  scheduledEndAt: at('11:00:00'),
  announcedAt: at('09:00:00', '2026-03-08'),
  ...overrides,
});

function compute(overrides: Partial<DayUptimeInput> = {}): DayUptime {
  const result = computeDayUptime({
    componentKey: 'web-app',
    day: DAY,
    monitoring: 'probed',
    externallyMonitored: false,
    createdAt: at('00:00:00', '2026-01-01'),
    now: at('00:00:00', '2026-03-11'),
    intervals: wholeDay(),
    externalTransitions: [],
    corrections: [],
    incidents: [],
    ...overrides,
  });
  if (!result) throw new Error('expected a result');
  return result;
}

describe('day helpers', () => {
  it('validates, shifts and bounds UTC days', () => {
    expect(isDayKey('2026-03-10')).toBe(true);
    expect(isDayKey('2026-02-30')).toBe(false);
    expect(isDayKey('2026-3-10')).toBe(false);
    expect(shiftDay('2026-03-01', -1)).toBe('2026-02-28');
    expect(utcDayKey(new Date('2026-03-10T23:59:59Z'))).toBe('2026-03-10');
    const { startMs, endMs } = dayBounds(DAY);
    expect(endMs - startMs).toBe(FULL_DAY * 1000);
    expect(() => dayBounds('nope')).toThrow();
  });
});

describe('computeDayUptime basics', () => {
  it('a fully operational day is exactly 1 with bar o', () => {
    const result = compute();
    expect(result.seconds.operational).toBe(FULL_DAY);
    expect(result.observedSeconds).toBe(FULL_DAY);
    expect(result.downtimeSeconds).toBe(0);
    expect(result.uptime).toBe(1);
    expect(result.barState).toBe('o');
  });

  it('returns null for manual and vendor rows', () => {
    expect(computeDayUptime({ ...baseInput(), monitoring: 'manual' })).toBeNull();
    expect(computeDayUptime({ ...baseInput(), monitoring: 'vendor' })).toBeNull();
  });

  it('degraded counts as up, with its own bar', () => {
    const result = compute({
      intervals: [
        closed('operational', '00:00:00', '10:00:00'),
        closed('degraded', '10:00:00', '11:00:00'),
        closed('operational', '11:00:00'),
      ],
    });
    expect(result.seconds.degraded).toBe(HOUR);
    expect(result.downtimeSeconds).toBe(0);
    expect(result.uptime).toBe(1);
    expect(result.barState).toBe('d');
  });

  it('weighs a partial outage at 0.3 and a major outage at 1', () => {
    const result = compute({
      intervals: [
        closed('operational', '00:00:00', '08:00:00'),
        closed('partial_outage', '08:00:00', '09:00:00'),
        closed('major_outage', '09:00:00', '09:30:00'),
        closed('operational', '09:30:00'),
      ],
    });
    expect(result.seconds.partial).toBe(HOUR);
    expect(result.seconds.major).toBe(1800);
    expect(result.observedSeconds).toBe(FULL_DAY);
    expect(result.downtimeSeconds).toBeCloseTo(1800 + 0.3 * HOUR, 6);
    expect(result.uptime).toBeCloseTo(1 - (1800 + 1080) / FULL_DAY, 4);
    expect(result.barState).toBe('m');
  });

  it('an open interval covers at most 150 s past its last confirmation', () => {
    const result = compute({
      now: at('10:10:00'),
      intervals: [
        closed('operational', '00:00:00', '10:00:00'),
        { state: 'operational', from: at('10:00:00'), to: null, lastConfirmedAt: at('10:05:00') },
      ],
    });
    expect(result.elapsedSeconds).toBe(10 * HOUR + 600);
    expect(result.seconds.operational).toBe(10 * HOUR + 300 + 150);
    expect(result.seconds.unknown).toBe(600 - 300 - 150);
  });
});

describe('gaps', () => {
  const gapIntervals = [closed('operational', '00:00:00', '10:00:00'), closed('operational', '11:00:00')];

  it('a one-hour gap with the same state on both sides is unknown, never operational', () => {
    const result = compute({ intervals: gapIntervals });
    expect(result.seconds.unknown).toBe(HOUR);
    expect(result.seconds.operational).toBe(FULL_DAY - HOUR);
    expect(result.observedSeconds).toBe(FULL_DAY - HOUR);
  });

  it('an externally monitored gap reads the external transitions', () => {
    const result = compute({
      externallyMonitored: true,
      intervals: gapIntervals,
      externalTransitions: [
        { at: at('20:00:00', '2026-03-09'), state: 'up' },
        { at: at('10:20:00'), state: 'down' },
        { at: at('10:35:00'), state: 'up' },
      ],
    });
    expect(result.seconds.major).toBe(15 * 60);
    expect(result.seconds.operational).toBe(FULL_DAY - 15 * 60);
    expect(result.seconds.unknown).toBe(0);
  });

  it('an external transition of unknown, or none before the gap, leaves the gap unknown', () => {
    const base = { externallyMonitored: true, intervals: gapIntervals };
    const withUnknown = compute({
      ...base,
      externalTransitions: [{ at: at('09:00:00'), state: 'unknown' }],
    });
    expect(withUnknown.seconds.unknown).toBe(HOUR);
    const none = compute({ ...base, externalTransitions: [] });
    expect(none.seconds.unknown).toBe(HOUR);
  });

  it('external transitions are ignored for a component that is not externally monitored', () => {
    const result = compute({
      externallyMonitored: false,
      intervals: gapIntervals,
      externalTransitions: [{ at: at('09:00:00'), state: 'up' }],
    });
    expect(result.seconds.unknown).toBe(HOUR);
  });

  it('external transitions never override an interval that covers the second', () => {
    const result = compute({
      externallyMonitored: true,
      externalTransitions: [{ at: at('09:00:00'), state: 'down' }],
    });
    expect(result.seconds.major).toBe(0);
    expect(result.seconds.operational).toBe(FULL_DAY);
  });
});

describe('history corrections', () => {
  it('replace the automatic state with unknown, including a recorded outage', () => {
    const result = compute({
      intervals: [
        closed('operational', '00:00:00', '10:00:00'),
        closed('major_outage', '10:00:00', '11:00:00'),
        closed('operational', '11:00:00'),
      ],
      corrections: [{ from: at('10:00:00'), to: at('11:00:00') }],
    });
    expect(result.seconds.major).toBe(0);
    expect(result.seconds.unknown).toBe(HOUR);
    expect(result.uptime).toBe(1);
  });

  it('an incident floor still applies inside a corrected window', () => {
    const result = compute({
      corrections: [{ from: at('10:00:00'), to: at('11:00:00') }],
      incidents: [incident({ components: [{ componentKey: 'web-app', impact: 'partial_outage' }] })],
    });
    expect(result.seconds.partial).toBe(HOUR);
    expect(result.seconds.unknown).toBe(0);
  });
});

describe('incident floors', () => {
  it('raise an operational interval to the incident impact for its span', () => {
    const result = compute({ incidents: [incident()] });
    expect(result.seconds.major).toBe(HOUR);
    expect(result.incidentIds).toEqual(['abcdefghij']);
    expect(result.barState).toBe('m');
  });

  it('turn an unknown second into the incident state, and stay unknown elsewhere', () => {
    const result = compute({ intervals: [], incidents: [incident()] });
    expect(result.seconds.major).toBe(HOUR);
    expect(result.seconds.unknown).toBe(FULL_DAY - HOUR);
  });

  it('ignore drafts, retracted incidents and other components', () => {
    const result = compute({
      incidents: [
        incident({ published: false }),
        incident({ retracted: { at: at('12:00:00'), by: 'a', reason: 'r' } }),
        incident({ components: [{ componentKey: 'other', impact: 'major_outage' }] }),
      ],
    });
    expect(result.seconds.major).toBe(0);
    expect(result.incidentIds).toEqual([]);
    expect(result.barState).toBe('o');
  });

  it('run to now while unresolved', () => {
    const result = compute({
      now: at('12:00:00'),
      intervals: [{ state: 'operational', from: at('00:00:00'), to: null, lastConfirmedAt: at('11:59:30') }],
      incidents: [incident({ resolvedAt: undefined, status: 'investigating', startedAt: at('11:00:00') })],
    });
    expect(result.seconds.major).toBe(HOUR);
  });

  it('maintenance-kind entries never act as a floor or an incident id', () => {
    const result = compute({ incidents: [maintenance({ announcedAt: undefined })] });
    expect(result.seconds.major).toBe(0);
    expect(result.incidentIds).toEqual([]);
  });
});

describe('break-glass effective start', () => {
  const breakGlass = (backdateConfirmedBy?: string) => ({
    journalKeys: [],
    actorIds: [],
    firstWrittenAt: at('10:00:00'),
    backdateConfirmedBy,
  });

  it('starts no earlier than the first write until a full admin confirms', () => {
    const unconfirmed = compute({
      incidents: [incident({ startedAt: at('08:00:00'), resolvedAt: at('11:00:00'), breakGlass: breakGlass() })],
    });
    expect(unconfirmed.seconds.major).toBe(HOUR);
  });

  it('uses the stated start once confirmed', () => {
    const confirmed = compute({
      incidents: [
        incident({ startedAt: at('08:00:00'), resolvedAt: at('11:00:00'), breakGlass: breakGlass('admin-1') }),
      ],
    });
    expect(confirmed.seconds.major).toBe(3 * HOUR);
  });

  it('an unconfirmed incident resolved before its first write still lists and colours its days without lowering seconds', () => {
    const early = incident({
      startedAt: at('10:00:00'),
      resolvedAt: at('12:00:00'),
      breakGlass: { journalKeys: [], actorIds: [], firstWrittenAt: new Date('2026-03-11T09:00:00Z') },
    });
    const onDay10 = compute({ incidents: [early] });
    expect(onDay10.incidentIds).toEqual(['abcdefghij']);
    expect(onDay10.barState).toBe('m');
    expect(onDay10.seconds.major).toBe(0);
    expect(onDay10.uptime).toBe(1);

    const onDay11 = compute({
      day: '2026-03-11',
      now: new Date('2026-03-12T00:00:00Z'),
      intervals: [
        {
          state: 'operational',
          from: END,
          to: new Date('2026-03-12T00:00:00Z'),
          lastConfirmedAt: new Date('2026-03-12T00:00:00Z'),
        },
      ],
      incidents: [early],
    });
    expect(onDay11.incidentIds).toEqual([]);
    expect(onDay11.barState).toBe('o');
  });

  it('keeps a stated start later than the first write', () => {
    expect(incidentEffectiveStartMs({ startedAt: at('12:00:00'), breakGlass: breakGlass() })).toBe(
      at('12:00:00').getTime()
    );
    expect(incidentEffectiveStartMs({ startedAt: undefined })).toBeNull();
  });
});

describe('maintenance exclusion', () => {
  const outage = [
    closed('operational', '00:00:00', '10:00:00'),
    closed('major_outage', '10:00:00', '11:00:00'),
    closed('operational', '11:00:00'),
  ];

  it('excludes outage seconds inside an announced window (rules a to c)', () => {
    const result = compute({ intervals: outage, incidents: [maintenance()] });
    expect(result.seconds.maintenanceExcluded).toBe(HOUR);
    expect(result.seconds.major).toBe(0);
    expect(result.observedSeconds).toBe(FULL_DAY - HOUR);
    expect(result.downtimeSeconds).toBe(0);
    expect(result.uptime).toBe(1);
    expect(result.barState).toBe('x');
  });

  it('rule a: notice of 24 h exactly counts, less than 24 h excludes nothing', () => {
    const exact = compute({
      intervals: outage,
      incidents: [maintenance({ announcedAt: at('10:00:00', '2026-03-09') })],
    });
    expect(exact.seconds.maintenanceExcluded).toBe(HOUR);
    const short = compute({
      intervals: outage,
      incidents: [maintenance({ announcedAt: at('10:00:01', '2026-03-09') })],
    });
    expect(short.seconds.maintenanceExcluded).toBe(0);
    expect(short.seconds.major).toBe(HOUR);
  });

  it('rule a: unannounced, cancelled, retracted, draft or other-component maintenance excludes nothing', () => {
    for (const variant of [
      { announcedAt: undefined },
      { status: 'cancelled' as const },
      { cancelledAt: at('09:00:00') },
      { retracted: { at: at('09:00:00'), by: 'a', reason: 'r' } },
      { published: false },
      { components: [{ componentKey: 'other', impact: 'major_outage' as const }] },
    ]) {
      const result = compute({ intervals: outage, incidents: [maintenance(variant)] });
      expect(result.seconds.maintenanceExcluded).toBe(0);
      expect(result.seconds.major).toBe(HOUR);
    }
  });

  it('rule b: only seconds inside the window are excluded, so an overrun counts', () => {
    const result = compute({
      intervals: outage,
      incidents: [maintenance({ scheduledEndAt: at('10:30:00') })],
    });
    expect(result.seconds.maintenanceExcluded).toBe(1800);
    expect(result.seconds.major).toBe(1800);
    expect(result.downtimeSeconds).toBe(1800);
  });

  it('rule b: completing early ends the window early', () => {
    const early = compute({
      intervals: outage,
      incidents: [maintenance({ completedEarlyAt: at('10:15:00'), status: 'completed' })],
    });
    expect(early.seconds.maintenanceExcluded).toBe(900);
    expect(early.seconds.major).toBe(2700);
  });

  it('rule c: operational and degraded seconds in the window count as up', () => {
    const result = compute({
      intervals: [
        closed('operational', '00:00:00', '10:00:00'),
        closed('degraded', '10:00:00', '10:30:00'),
        closed('operational', '10:30:00'),
      ],
      incidents: [maintenance()],
    });
    expect(result.seconds.maintenanceExcluded).toBe(0);
    expect(result.seconds.degraded).toBe(1800);
    expect(result.observedSeconds).toBe(FULL_DAY);
  });

  it('rule c: partial outage and unknown seconds in the window are excluded too', () => {
    const partial = compute({
      intervals: [
        closed('operational', '00:00:00', '10:00:00'),
        closed('partial_outage', '10:00:00', '10:30:00'),
        closed('operational', '10:30:00'),
      ],
      incidents: [maintenance()],
    });
    expect(partial.seconds.maintenanceExcluded).toBe(1800);
    const unknown = compute({
      intervals: [closed('operational', '00:00:00', '10:00:00'), closed('operational', '11:00:00')],
      incidents: [maintenance()],
    });
    expect(unknown.seconds.maintenanceExcluded).toBe(HOUR);
    expect(unknown.seconds.unknown).toBe(0);
  });

  it('rule d: an incident-kind incident listing the component voids the exclusion for its span', () => {
    const result = compute({
      intervals: outage,
      incidents: [
        maintenance(),
        incident({
          startedAt: at('10:20:00'),
          resolvedAt: at('10:40:00'),
          components: [{ componentKey: 'web-app', impact: 'degraded' }],
        }),
      ],
    });
    expect(result.seconds.maintenanceExcluded).toBe(HOUR - 1200);
    expect(result.seconds.major).toBe(1200);
  });

  it('rule d: a retracted or draft incident does not void it', () => {
    const retracted = incident({ retracted: { at: at('12:00:00'), by: 'admin', reason: 'test' } });
    for (const voider of [incident({ published: false }), retracted]) {
      const result = compute({ intervals: outage, incidents: [maintenance(), voider] });
      expect(result.seconds.maintenanceExcluded).toBe(HOUR);
      expect(result.seconds.major).toBe(0);
    }
  });
});

describe('uptime, coverage and flooring', () => {
  it('floors to 2 decimals and shows 100% only for zero downtime', () => {
    const result = compute({
      intervals: [
        closed('operational', '00:00:00', '12:00:00'),
        closed('major_outage', '12:00:00', '12:00:01'),
        closed('operational', '12:00:01'),
      ],
    });
    expect(result.downtimeSeconds).toBe(1);
    expect(result.uptime).toBeLessThan(1);
    expect(formatUptimePercent(result.uptime)).toBe('99.99%');
  });

  it('is No data below half coverage and measured at exactly half', () => {
    const half = FULL_DAY / 2;
    const exactlyHalf = compute({
      intervals: [closed('operational', '00:00:00', '12:00:00')],
    });
    expect(exactlyHalf.observedSeconds).toBe(half);
    expect(exactlyHalf.uptime).toBe(1);

    const below = compute({
      intervals: [closed('operational', '00:00:00', '11:59:59')],
    });
    expect(below.uptime).toBeNull();
    expect(formatUptimePercent(below.uptime)).toBe('No data');
    expect(below.barState).toBe('n');
  });

  describe('coverage against elapsed time minus excluded maintenance', () => {
    const window = maintenance({
      scheduledStartAt: at('06:00:00'),
      scheduledEndAt: at('18:00:00'),
      announcedAt: at('00:00:00', '2026-03-01'),
    });

    it('has data at 8 h observed, 12 h excluded and 4 h unknown (needs 6 h, not 12 h)', () => {
      const result = compute({
        intervals: [closed('operational', '00:00:00', '08:00:00')],
        incidents: [{ ...window, scheduledStartAt: at('08:00:00'), scheduledEndAt: at('20:00:00') }],
      });
      expect(result.seconds.maintenanceExcluded).toBe(12 * HOUR);
      expect(result.seconds.unknown).toBe(4 * HOUR);
      expect(result.observedSeconds).toBe(8 * HOUR);
      expect(result.uptime).toBe(1);
    });

    it('has no data one second under half of the non-excluded time', () => {
      const result = compute({
        intervals: [closed('operational', '00:00:00', '05:59:59')],
        incidents: [window],
      });
      expect(result.seconds.maintenanceExcluded).toBe(12 * HOUR);
      expect(result.observedSeconds).toBe(6 * HOUR - 1);
      expect(result.uptime).toBeNull();
    });
  });

  it('clips elapsed time to the component creation and to now', () => {
    const created = compute({
      createdAt: at('12:00:00'),
      intervals: [closed('operational', '12:00:00')],
    });
    expect(created.elapsedSeconds).toBe(12 * HOUR);
    expect(created.uptime).toBe(1);

    const inProgress = compute({
      now: at('06:00:00'),
      intervals: [closed('operational', '00:00:00', '06:00:00')],
    });
    expect(inProgress.elapsedSeconds).toBe(6 * HOUR);
    expect(inProgress.uptime).toBe(1);
  });

  it('a day outside the component life has no data and no bar', () => {
    const before = compute({ createdAt: at('00:00:00', '2026-03-12') });
    expect(before.elapsedSeconds).toBe(0);
    expect(before.uptime).toBeNull();
    expect(before.barState).toBe('n');
    const future = compute({ now: at('00:00:00', '2026-03-09') });
    expect(future.elapsedSeconds).toBe(0);
  });

  it('all-excluded days read as maintenance, not No data', () => {
    const result = compute({
      intervals: [],
      incidents: [maintenance({ scheduledStartAt: at('00:00:00'), scheduledEndAt: at('00:00:00', '2026-03-11') })],
    });
    expect(result.seconds.maintenanceExcluded).toBe(FULL_DAY);
    expect(result.uptime).toBeNull();
    expect(result.barState).toBe('x');
  });
});

describe('bar state', () => {
  const blip = (state: DisplayState, seconds: number) => [
    closed('operational', '00:00:00', '12:00:00'),
    {
      state,
      from: at('12:00:00'),
      to: new Date(at('12:00:00').getTime() + seconds * 1000),
      lastConfirmedAt: at('12:00:00'),
    },
    {
      state: 'operational' as const,
      from: new Date(at('12:00:00').getTime() + seconds * 1000),
      to: at('00:00:00', '2026-03-11'),
      lastConfirmedAt: at('00:00:00', '2026-03-11'),
    },
  ];

  it('needs 5 minutes in a state before it colours the bar', () => {
    expect(compute({ intervals: blip('major_outage', 299) }).barState).toBe('o');
    expect(compute({ intervals: blip('major_outage', 300) }).barState).toBe('m');
    expect(compute({ intervals: blip('partial_outage', 300) }).barState).toBe('p');
    expect(compute({ intervals: blip('degraded', 300) }).barState).toBe('d');
  });

  it('takes the worse of the qualifying states and the impact of any incident that touched the day', () => {
    const shortOutageWithIncident = compute({
      intervals: blip('major_outage', 120),
      incidents: [
        incident({
          startedAt: at('12:00:00'),
          resolvedAt: at('12:02:00'),
          components: [{ componentKey: 'web-app', impact: 'degraded' }],
        }),
      ],
    });
    expect(shortOutageWithIncident.barState).toBe('d');
    const incidentOnly = compute({
      incidents: [
        incident({
          startedAt: at('12:00:00'),
          resolvedAt: at('12:02:00'),
          components: [{ componentKey: 'web-app', impact: 'degraded' }],
        }),
      ],
    });
    expect(incidentOnly.barState).toBe('d');
    const shortMajorIncident = compute({
      incidents: [incident({ startedAt: at('12:00:00'), resolvedAt: at('12:02:00') })],
    });
    expect(shortMajorIncident.seconds.major).toBe(120);
    expect(shortMajorIncident.barState).toBe('m');
  });
});

describe('aggregateUptime', () => {
  it('sums downtime over observed across days with data only', () => {
    expect(
      aggregateUptime([
        { uptime: 0.5, observedSeconds: 100, downtimeSeconds: 50 },
        { uptime: 1, observedSeconds: 300, downtimeSeconds: 0 },
        { uptime: null, observedSeconds: 10, downtimeSeconds: 10 },
      ])
    ).toBe(0.875);
  });

  it('is null with no data and exactly 1 only with zero downtime', () => {
    expect(aggregateUptime([])).toBeNull();
    expect(aggregateUptime([{ uptime: null, observedSeconds: 0, downtimeSeconds: 0 }])).toBeNull();
    expect(aggregateUptime([{ uptime: 1, observedSeconds: 86_400, downtimeSeconds: 0 }])).toBe(1);
    expect(aggregateUptime([{ uptime: 0.99999, observedSeconds: 1e9, downtimeSeconds: 1 }])).toBeLessThan(1);
  });
});

function baseInput(): DayUptimeInput {
  return {
    componentKey: 'web-app',
    day: DAY,
    monitoring: 'probed',
    externallyMonitored: false,
    createdAt: at('00:00:00', '2026-01-01'),
    now: at('00:00:00', '2026-03-11'),
    intervals: wholeDay(),
    externalTransitions: [],
    corrections: [],
    incidents: [],
  };
}
