import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { User, UserApiKey } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import {
  clearCohortCache,
  getSignupTimeseries,
  getSignupVerdicts,
  TIMESERIES_KEY_SCAN_LIMIT,
  TIMESERIES_SCAN_LIMIT,
} from './signupTimeseries';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const NOW = new Date('2026-03-10T12:30:00Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri());
  await Promise.all([User.syncIndexes(), UserApiKey.syncIndexes()]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  clearCohortCache();
  await Promise.all([User.collection.deleteMany({}), UserApiKey.collection.deleteMany({})]);
});

// Raw inserts: the classifier only reads these fields, and the full User schema's required fields are
// irrelevant to the time series.
const insertUsers = (
  rows: { email: string; createdAt: Date; lastActiveAt?: Date; signupMeta?: Record<string, unknown> }[]
) =>
  User.collection.insertMany(
    rows.map(row => {
      const _id = new mongoose.Types.ObjectId();
      return { _id, username: `u${String(_id)}`, ...row };
    })
  );

describe('getSignupTimeseries', () => {
  it('buckets hourly, splits a cadence farm from human webmail signups, and counts early API keys', async () => {
    const farm = Array.from({ length: 30 }, (_, i) => ({
      email: `zz-${100 + i}-${i}@farm.test`,
      createdAt: new Date(NOW.getTime() - 5 * HOUR + i * 138 * 1000),
    }));
    const humans = [7, 19, 41, 88, 133, 170, 260].map((minutes, i) => ({
      email: `someone${'abcdefg'[i]}@gmail.com`,
      createdAt: new Date(NOW.getTime() - minutes * MIN),
    }));
    const inserted = await insertUsers([...farm, ...humans]);
    const farmIds = Object.values(inserted.insertedIds).slice(0, farm.length);
    await UserApiKey.collection.insertMany(
      farmIds.map((id, i) => ({
        userId: String(id),
        keyPrefix: `k${i}`,
        createdAt: new Date(farm[i].createdAt.getTime() + MIN),
      }))
    );

    const result = await getSignupTimeseries({ range: '24h' }, NOW);

    expect(result.bucket).toBe('hour');
    expect(result.buckets).toHaveLength(24);
    expect(result.buckets[23].start).toBe('2026-03-10T12:00:00.000Z');
    expect(result.totals).toMatchObject({ total: 37, suspected: 30, likelyLegit: 0, tooNew: 7, unclassified: 0 });
    expect(result.totals.bySignal.domainCadence).toBe(30);
    expect(result.totals.bySignal.earlyApiKey).toBe(30);
    expect(result.truncated).toBe(false);
    for (const bucket of result.buckets)
      expect(bucket.suspected + bucket.likelyLegit + bucket.tooNew + bucket.unclassified).toBe(bucket.total);
  });

  it('treats accounts without signup metadata as no signal', async () => {
    await insertUsers([{ email: 'old@company.test', createdAt: new Date(NOW.getTime() - HOUR) }]);
    const result = await getSignupTimeseries({ range: '24h' }, NOW);
    expect(result.totals).toMatchObject({ total: 1, suspected: 0, tooNew: 1 });
  });

  it('calls a quiet account likely legit only once it is 24 hours old', async () => {
    await insertUsers([
      { email: 'older@company.test', createdAt: new Date(NOW.getTime() - 24 * HOUR) },
      { email: 'younger@company.test', createdAt: new Date(NOW.getTime() - 24 * HOUR + MIN) },
    ]);
    const result = await getSignupTimeseries({ range: '7d' }, NOW);
    expect(result.totals).toMatchObject({ total: 2, suspected: 0, likelyLegit: 1, tooNew: 1, unclassified: 0 });
  });

  it('judges a Gmail spike against hours before the range, splitting never-active accounts from real ones', async () => {
    const spikeHour = new Date('2026-03-08T09:00:00Z').getTime();
    const quiet = Array.from({ length: 20 }, (_, i) => ({
      email: `earlier${i}@gmail.com`,
      createdAt: new Date(NOW.getTime() - 20 * 24 * HOUR + i * 17 * HOUR),
      lastActiveAt: new Date(NOW.getTime() - 20 * 24 * HOUR + i * 17 * HOUR + 3 * 24 * HOUR),
    }));
    const wave = Array.from({ length: 30 }, (_, i) => ({
      email: `wave${i}@gmail.com`,
      createdAt: new Date(spikeHour + i * MIN),
    }));
    const real = Array.from({ length: 3 }, (_, i) => ({
      email: `real${i}@gmail.com`,
      createdAt: new Date(spikeHour + (40 + i) * MIN),
      lastActiveAt: new Date(spikeHour + 30 * HOUR),
    }));
    await insertUsers([...quiet, ...wave, ...real]);

    const result = await getSignupTimeseries({ range: '7d' }, NOW);

    expect(result.totals.bySignal.signupSpike).toBe(33);
    expect(result.totals.bySignal.dormantAfterSignup).toBe(30);
    expect(result.totals.suspected).toBe(30);
  });

  it('flags a WAF bot label from signup metadata', async () => {
    await insertUsers([
      { email: 'a@company.test', createdAt: new Date(NOW.getTime() - HOUR), signupMeta: { wafBotSignal: true } },
    ]);
    const result = await getSignupTimeseries({ range: '24h' }, NOW);
    expect(result.totals).toMatchObject({ suspected: 1, likelyLegit: 0 });
    expect(result.totals.bySignal.wafBotSignal).toBe(1);
  });

  it('buckets daily at the viewer offset and computes a trailing baseline from earlier days', async () => {
    const DAY = 24 * HOUR;
    // Two signups a day for the four weeks before the range, then a spike today.
    const history = Array.from({ length: 28 * 2 }, (_, i) => ({
      email: `p${'abcdefghij'[i % 10]}${'klmnopqrst'[Math.floor(i / 10)]}@gmail.com`,
      createdAt: new Date(NOW.getTime() - 31 * DAY + Math.floor(i / 2) * DAY + (i % 2) * HOUR),
    }));
    const spike = Array.from({ length: 9 }, (_, i) => ({
      email: `today${'abcdefghi'[i]}@gmail.com`,
      createdAt: new Date(NOW.getTime() - (i + 1) * MIN),
    }));
    await insertUsers([...history, ...spike]);

    const result = await getSignupTimeseries({ range: '30d', tzOffsetMinutes: 540 }, NOW);

    expect(result.bucket).toBe('day');
    expect(result.buckets).toHaveLength(30);
    // 12:30Z is 21:30 at +09:00, so the last bucket starts at local midnight, 15:00Z the day before.
    expect(result.buckets[29].start).toBe('2026-03-09T15:00:00.000Z');
    expect(result.buckets[29].total).toBe(9);
    expect(result.buckets[29].baseline?.median).toBeLessThanOrEqual(2);
  });

  it('reads the per-bucket counts from the createdAt index', async () => {
    const explain = (await User.aggregate([
      { $match: { createdAt: { $gte: new Date(0), $lt: NOW } } },
      { $group: { _id: { $dateTrunc: { date: '$createdAt', unit: 'day' } }, count: { $sum: 1 } } },
    ])
      .hint({ createdAt: 1 })
      .explain()) as unknown;
    const plan = JSON.stringify(explain);
    expect(plan).toContain('IXSCAN');
    expect(plan).not.toContain('COLLSCAN');
  });
  it('leaves signups past the scan cap unclassified instead of calling them legit', async () => {
    const extra = 2;
    await insertUsers(
      Array.from({ length: TIMESERIES_SCAN_LIMIT + extra }, (_, i) => ({
        email: `person${i}@gmail.com`,
        createdAt: new Date(NOW.getTime() - 10 * MIN - (i % 30) * 1000),
      }))
    );
    const result = await getSignupTimeseries({ range: '24h' }, NOW);
    expect(result.truncated).toBe(true);
    expect(result.totals).toMatchObject({ total: TIMESERIES_SCAN_LIMIT + extra, unclassified: extra });
    // Twenty thousand signups in one hour is itself a spike, so only the classified total is pinned here.
    expect(result.totals.likelyLegit + result.totals.tooNew + result.totals.suspected).toBe(TIMESERIES_SCAN_LIMIT);
    for (const bucket of result.buckets)
      expect(bucket.suspected + bucket.likelyLegit + bucket.tooNew + bucket.unclassified).toBe(bucket.total);
  });

  it('reports truncated API key reads', async () => {
    const [{ insertedIds }] = [
      await insertUsers([{ email: 'keyed@company.test', createdAt: new Date(NOW.getTime() - HOUR) }]),
    ];
    const userId = String(insertedIds[0]);
    await UserApiKey.collection.insertMany(
      Array.from({ length: TIMESERIES_KEY_SCAN_LIMIT + 1 }, (_, i) => ({
        userId,
        keyPrefix: `k${i}`,
        createdAt: new Date(NOW.getTime() - 30 * MIN),
      }))
    );
    const result = await getSignupTimeseries({ range: '24h' }, NOW);
    expect(result.keysTruncated).toBe(true);
    expect(result.truncated).toBe(false);
  });
});

describe('getSignupVerdicts', () => {
  const insertMixedCohort = async () => {
    const farm = Array.from({ length: 30 }, (_, i) => ({
      email: `zz-${100 + i}-${i}@farm.test`,
      createdAt: new Date(NOW.getTime() - 5 * HOUR + i * 138 * 1000),
    }));
    const humans = [7, 19, 41].map((minutes, i) => ({
      email: `someone${'abc'[i]}@gmail.com`,
      createdAt: new Date(NOW.getTime() - minutes * MIN),
    }));
    const { insertedIds } = await insertUsers([...farm, ...humans]);
    const ids = Object.values(insertedIds).map(String);
    return { farmIds: ids.slice(0, farm.length), humanIds: ids.slice(farm.length) };
  };

  it.each([
    ['24h', 0],
    ['7d', 330],
    ['30d', -480],
  ] as const)('gives each account the verdict the %s chart counted it under at offset %i', async (range, tzOffset) => {
    const { farmIds, humanIds } = await insertMixedCohort();
    const userIds = [...farmIds, ...humanIds];

    const series = await getSignupTimeseries({ range, tzOffsetMinutes: tzOffset }, NOW);
    const { verdicts } = await getSignupVerdicts({ range, tzOffsetMinutes: tzOffset, userIds }, new Date(series.until));

    const suspected = userIds.filter(id => verdicts[id]?.suspected).length;
    expect(suspected).toBe(series.totals.suspected);
    expect(userIds.filter(id => verdicts[id]?.tooNew).length).toBe(series.totals.tooNew);
    expect(userIds.length - suspected - series.totals.tooNew).toBe(series.totals.likelyLegit);
    expect(verdicts[farmIds[0]]).toEqual({
      suspected: true,
      tooNew: false,
      signals: expect.arrayContaining(['domainCadence']),
    });
    expect(verdicts[humanIds[0]]).toMatchObject({ suspected: false, tooNew: true });
  });

  it('classifies at the instant it is given, so a later signup is outside the chart it matches', async () => {
    const { humanIds } = await insertMixedCohort();
    const { insertedIds } = await insertUsers([
      { email: 'later@company.test', createdAt: new Date(NOW.getTime() + MIN) },
    ]);
    const laterId = String(insertedIds[0]);
    const { verdicts } = await getSignupVerdicts({ range: '24h', userIds: [humanIds[0], laterId] }, NOW);
    expect(verdicts[humanIds[0]]).not.toBeNull();
    expect(verdicts[laterId]).toBeNull();
  });

  it('returns null for accounts outside the range and ids that match no account', async () => {
    const { humanIds } = await insertMixedCohort();
    const { insertedIds } = await insertUsers([
      { email: 'old@company.test', createdAt: new Date(NOW.getTime() - 3 * 24 * HOUR) },
    ]);
    const oldId = String(insertedIds[0]);
    const missingId = String(new mongoose.Types.ObjectId());

    const { verdicts } = await getSignupVerdicts({ range: '24h', userIds: [humanIds[0], oldId, missingId] }, NOW);

    expect(verdicts[humanIds[0]]).not.toBeNull();
    expect(verdicts[oldId]).toBeNull();
    expect(verdicts[missingId]).toBeNull();
  });

  it('answers a page of accounts that are all outside the range with nulls', async () => {
    const { insertedIds } = await insertUsers([
      { email: 'old@company.test', createdAt: new Date(NOW.getTime() - 3 * 24 * HOUR) },
    ]);
    const oldId = String(insertedIds[0]);
    expect(await getSignupVerdicts({ range: '24h', userIds: [oldId] }, NOW)).toEqual({ verdicts: { [oldId]: null } });
  });
});
