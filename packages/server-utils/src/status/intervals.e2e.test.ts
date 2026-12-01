import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import {
  StatusComponentInterval,
  StatusDailyRollup,
  StatusExternalTransition,
  StatusHistoryCorrection,
  StatusIncident,
} from '@bike4mind/database';
import { createMongoReplSet, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import { recordComponentIntervals } from './intervals';
import { recomputeDailyRollup, recomputeDailyRollups, type RollupComponent } from './rollup';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const DAY = '2026-03-10';
const at = (time: string) => new Date(`${DAY}T${time}Z`);
const KEY = 'web-app';
const tick = (
  state: 'operational' | 'major_outage',
  now: Date,
  componentKey = KEY,
  monitoring: 'probed' | 'manual' = 'probed'
) => recordComponentIntervals([{ componentKey, monitoring, state }], now);

const component = (overrides: Partial<RollupComponent> = {}): RollupComponent => ({
  key: KEY,
  monitoring: 'probed',
  externallyMonitored: false,
  createdAt: at('10:00:00'),
  ...overrides,
});

let database: Awaited<ReturnType<typeof createMongoReplSet>>;

beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
});

afterAll(async () => {
  await mongoose.disconnect();
  await database.stop();
});

beforeEach(async () => {
  await StatusComponentInterval.deleteMany({});
  await StatusDailyRollup.deleteMany({});
  await StatusExternalTransition.deleteMany({});
  await StatusHistoryCorrection.deleteMany({});
  await StatusIncident.deleteMany({});
});

const storedIntervals = () => StatusComponentInterval.find({ componentKey: KEY }).sort({ from: 1 }).lean();

describe('interval recording', () => {
  it('opens, extends and closes on a state change', async () => {
    await tick('operational', at('10:00:00'));
    await tick('operational', at('10:01:00'));
    await tick('major_outage', at('10:02:00'));

    const rows = await storedIntervals();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      state: 'operational',
      from: at('10:00:00'),
      to: at('10:02:00'),
      lastConfirmedAt: at('10:01:00'),
    });
    expect(rows[1]).toMatchObject({
      state: 'major_outage',
      from: at('10:02:00'),
      to: null,
      lastConfirmedAt: at('10:02:00'),
    });
    expect(rows[1].expiresAt).toEqual(new Date(at('10:02:00').getTime() + 400 * 86_400_000));
  });

  it('retains each interval for 400 days from the last time it was in effect', async () => {
    const year = 400 * 86_400_000;
    await tick('operational', at('10:00:00'));
    await tick('operational', at('10:01:00'));
    let rows = await storedIntervals();
    expect(rows[0].expiresAt).toEqual(new Date(at('10:01:00').getTime() + year));

    await tick('major_outage', at('10:02:00'));
    rows = await storedIntervals();
    expect(rows[0].expiresAt).toEqual(new Date(at('10:02:00').getTime() + year));

    await tick('major_outage', at('10:03:00'));
    await tick('major_outage', at('11:03:00'));
    rows = await storedIntervals();
    expect(rows[1]).toMatchObject({ to: at('10:05:30') });
    expect(rows[1].expiresAt).toEqual(new Date(at('10:05:30').getTime() + year));
    expect(rows[2].expiresAt).toEqual(new Date(at('11:03:00').getTime() + year));
  });

  it('closes at lastConfirmedAt + 150 s and opens a new interval at the tick when the state is unchanged', async () => {
    await tick('operational', at('10:00:00'));
    await tick('operational', at('10:01:00'));
    const result = await tick('operational', at('11:01:00'));

    expect(result.gaps).toBe(1);
    const rows = await storedIntervals();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ from: at('10:00:00'), to: at('10:03:30'), lastConfirmedAt: at('10:01:00') });
    expect(rows[1]).toMatchObject({ state: 'operational', from: at('11:01:00'), to: null });
  });

  it('records only probed components and keeps one open interval per component', async () => {
    await tick('operational', at('10:00:00'), 'manual-row', 'manual');
    expect(await StatusComponentInterval.countDocuments({ componentKey: 'manual-row' })).toBe(0);

    await tick('operational', at('10:00:00'));
    await tick('operational', at('10:00:30'));
    await tick('major_outage', at('10:01:00'));
    await tick('major_outage', at('10:01:30'));
    expect(await StatusComponentInterval.countDocuments({ componentKey: KEY, to: null })).toBe(1);
  });
});

describe('a one-hour gap with an unchanged state', () => {
  const recordGap = async () => {
    await tick('operational', at('10:00:00'));
    await tick('operational', at('10:01:00'));
    await tick('operational', at('11:01:00'));
    await tick('operational', at('11:02:00'));
  };

  it('reads as unknown in the rollup, never operational', async () => {
    await recordGap();
    const doc = await recomputeDailyRollup(component(), DAY, at('11:02:00'));

    expect(doc).not.toBeNull();
    expect(doc!.seconds.unknown).toBe(3450);
    expect(doc!.seconds.operational).toBe(270);
    expect(doc!.seconds.operational).toBeLessThan(3720);
    expect(doc!.uptime).toBeNull();
    expect(doc!.barState).toBe('n');
  });

  it('reads the external transitions when the component is externally monitored', async () => {
    await recordGap();
    await StatusExternalTransition.insertMany([
      { at: at('09:30:00'), state: 'up', sourceKey: 'a', expiresAt: at('23:00:00') },
      { at: at('10:30:00'), state: 'down', sourceKey: 'b', expiresAt: at('23:00:00') },
      { at: at('10:45:00'), state: 'up', sourceKey: 'c', expiresAt: at('23:00:00') },
    ]);
    const doc = await recomputeDailyRollup(component({ externallyMonitored: true }), DAY, at('11:02:00'));

    expect(doc!.seconds.major).toBe(900);
    expect(doc!.seconds.unknown).toBe(0);
    expect(doc!.seconds.operational).toBe(3720 - 900);
    expect(doc!.barState).toBe('m');
  });
});

describe('gap fill from a transition before the day starts', () => {
  it('reads the latest earlier transition', async () => {
    await tick('operational', at('10:00:00'));
    await tick('operational', at('10:01:00'));
    await tick('operational', at('11:01:00'));
    await tick('operational', at('11:02:00'));
    await StatusExternalTransition.insertMany([
      { at: new Date('2026-03-08T12:00:00Z'), state: 'up', sourceKey: 'old', expiresAt: at('23:00:00') },
      { at: new Date('2026-03-09T22:00:00Z'), state: 'down', sourceKey: 'prior', expiresAt: at('23:00:00') },
    ]);
    const doc = await recomputeDailyRollup(component({ externallyMonitored: true }), DAY, at('11:02:00'));

    expect(doc!.seconds.major).toBe(3450);
    expect(doc!.seconds.operational).toBe(270);
    expect(doc!.seconds.unknown).toBe(0);
  });
});

describe('midnight', () => {
  it('an interval last confirmed before midnight covers 150 s past that confirmation into the next day', async () => {
    await tick('operational', at('23:58:00'));
    await tick('operational', at('23:59:00'));
    const next = new Date('2026-03-11T00:10:00Z');
    const doc = await recomputeDailyRollup(
      component({ createdAt: new Date('2026-03-01T00:00:00Z') }),
      '2026-03-11',
      next
    );

    expect(doc!.seconds.operational).toBe(90);
    expect(doc!.seconds.unknown).toBe(510);
  });
});

describe('recomputeDailyRollup', () => {
  it('counts an unresolved incident whose resolvedAt is stored as null', async () => {
    await tick('operational', at('10:00:00'));
    await tick('operational', at('10:02:00'));
    await StatusIncident.collection.insertOne({
      publicId: 'nnnnnnnnnn',
      kind: 'incident',
      published: true,
      status: 'investigating',
      components: [{ componentKey: KEY, impact: 'major_outage' }],
      startedAt: at('10:01:00'),
      resolvedAt: null,
    });
    const doc = await recomputeDailyRollup(component(), DAY, at('10:03:00'));

    expect(doc!.seconds.major).toBe(120);
    expect(doc!.incidentIds).toEqual(['nnnnnnnnnn']);
  });

  it('reports a failure by component, day and error class without the message', async () => {
    const result = await recomputeDailyRollups([component()], ['not-a-day', DAY], at('11:00:00'));

    expect(result.failedDays).toEqual(['not-a-day']);
    expect(result.failures).toEqual([{ componentKey: KEY, day: 'not-a-day', errorClass: 'Error' }]);
  });

  it('is recomputed in place, never incremented, and folds in incidents and corrections', async () => {
    await tick('operational', at('10:00:00'));
    await tick('operational', at('10:02:00'));
    const now = at('10:03:00');

    const first = await recomputeDailyRollup(component(), DAY, now);
    const second = await recomputeDailyRollup(component(), DAY, now);
    expect(second!.seconds.operational).toBe(first!.seconds.operational);
    expect(await StatusDailyRollup.countDocuments({ componentKey: KEY, day: DAY })).toBe(1);

    await StatusHistoryCorrection.create({
      componentKey: KEY,
      from: at('10:00:00'),
      to: at('10:01:00'),
      treatAs: 'unknown',
      reason: 'test',
      actorId: 'admin',
    });
    await StatusIncident.collection.insertOne({
      publicId: 'abcdefghij',
      kind: 'incident',
      published: true,
      status: 'resolved',
      components: [{ componentKey: KEY, impact: 'major_outage' }],
      startedAt: at('10:01:00'),
      resolvedAt: at('10:02:00'),
    });
    await StatusIncident.collection.insertOne({
      publicId: 'zzzzzzzzzz',
      kind: 'incident',
      published: true,
      status: 'resolved',
      components: [{ componentKey: KEY, impact: 'major_outage' }],
      startedAt: at('10:01:00'),
      resolvedAt: at('10:02:00'),
      retracted: { at: at('10:02:30'), by: 'admin', reason: 'test' },
    });
    const third = await recomputeDailyRollup(component(), DAY, now);

    expect(third!.seconds.unknown).toBe(60);
    expect(third!.seconds.major).toBe(60);
    expect(third!.incidentIds).toEqual(['abcdefghij']);
    const stored = await StatusDailyRollup.findOne({ componentKey: KEY, day: DAY }).lean();
    expect(stored!.seconds.major).toBe(60);
    expect(stored!.expiresAt).toEqual(new Date(Date.parse(`${DAY}T00:00:00Z`) + 400 * 86_400_000));
  });

  it('writes nothing for manual rows and for days outside the component life', async () => {
    expect(await recomputeDailyRollup(component({ monitoring: 'manual' }), DAY, at('11:00:00'))).toBeNull();
    expect(
      await recomputeDailyRollup(component({ createdAt: new Date('2026-03-12T00:00:00Z') }), DAY, at('11:00:00'))
    ).toBeNull();
    expect(await StatusDailyRollup.countDocuments({})).toBe(0);
  });
});
