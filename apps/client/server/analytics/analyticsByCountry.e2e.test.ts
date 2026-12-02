import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { AnalyticsDaily, AnalyticsUserDay, AuthEventModel, UsageEvent, User, UserApiKey } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import { reevaluateRecentSignups, rollupDay } from '@bike4mind/server-utils/analytics/analyticsRollup';
import { getAnalyticsOverview } from './analyticsOverview';
import { getAnalyticsByCountry } from './analyticsByCountry';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongod: MongoMemoryServer;
const originalDomains = process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS;
const DAY = '2026-06-01';
const NOW = new Date('2026-06-05T04:00:00.000Z');

const oid = () => new mongoose.Types.ObjectId();
const users = {
  loginJp: oid(),
  loginAfterDay: oid(),
  loginTooOld: oid(),
  loginUnplaced: oid(),
  noCountry: oid(),
  staff: oid(),
  newLegit: oid(),
  newSuspected: oid(),
};

const seedUser = (id: mongoose.Types.ObjectId, extra: Record<string, unknown> = {}) =>
  mongoose.connection.collection('users').insertOne({
    _id: id,
    username: String(id),
    email: `${id}@customer.example.com`,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  });

const seedLogin = (userId: mongoose.Types.ObjectId, at: string, country: string | null) =>
  AuthEventModel.collection.insertOne({
    userId: String(userId),
    type: 'login',
    method: 'password',
    country,
    createdAt: new Date(at),
  });

const seedEvent = (userId: mongoose.Types.ObjectId, at: string) =>
  UsageEvent.collection.insertOne({
    requestId: String(oid()),
    userId: String(userId),
    ownerId: String(userId),
    ownerType: 'User',
    feature: 'chat',
    provider: 'p',
    model: 'gpt-4.1',
    costUsd: 0.01,
    creditsCharged: 2,
    status: 'ok',
    source: 'web',
    createdAt: new Date(at),
  });

const range = { range: 'custom', from: DAY, to: DAY, compare: 'off' } as const;

beforeAll(async () => {
  mongod = await createMongoServer();
  await mongoose.connect(mongod.getUri());
  await AnalyticsUserDay.createIndexes();
  await AnalyticsDaily.createIndexes();
  await User.createIndexes();
  await UserApiKey.createIndexes();
  // The fixtures are dated relative to DAY, not the wall clock, so AuthEvent's 90-day TTL must not reap them.
  await AuthEventModel.init();
  await AuthEventModel.collection.dropIndexes();
  process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS = 'staff.example.com';
});

afterAll(async () => {
  if (originalDomains === undefined) delete process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS;
  else process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS = originalDomains;
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    mongoose.connection.collection('users').deleteMany({}),
    AuthEventModel.deleteMany({}),
    UsageEvent.deleteMany({}),
    AnalyticsUserDay.deleteMany({}),
    AnalyticsDaily.deleteMany({}),
  ]);
  await seedUser(users.loginJp, { signupMeta: { country: 'US' } });
  await seedLogin(users.loginJp, '2026-05-20T09:00:00Z', 'JP');
  await seedLogin(users.loginJp, '2026-05-25T09:00:00Z', null);
  // Signed in elsewhere only after the day ended: as of the day, the signup country still applies.
  await seedUser(users.loginAfterDay, { signupMeta: { country: 'us' } });
  await seedLogin(users.loginAfterDay, '2026-06-03T09:00:00Z', 'FR');
  // A sign-in more than 90 days before the day no longer counts, and there is no signup country.
  await seedUser(users.loginTooOld, { signupMeta: { country: null } });
  await seedLogin(users.loginTooOld, '2026-02-01T09:00:00Z', 'DE');
  // CloudFront's XX is not a country, so the signup country applies.
  await seedUser(users.loginUnplaced, { signupMeta: { country: 'CA' } });
  await seedLogin(users.loginUnplaced, '2026-05-30T09:00:00Z', 'XX');
  await seedUser(users.noCountry);
  await seedUser(users.staff, { email: 'dev@staff.example.com', signupMeta: { country: 'GB' } });
  await seedUser(users.newLegit, {
    createdAt: new Date(`${DAY}T08:00:00Z`),
    emailVerified: true,
    signupMeta: { country: 'BR' },
  });
  await seedUser(users.newSuspected, { createdAt: new Date(`${DAY}T09:00:00Z`), signupMeta: { country: 'IN' } });
  for (const id of [
    users.loginJp,
    users.loginAfterDay,
    users.loginTooOld,
    users.loginUnplaced,
    users.noCountry,
    users.staff,
    users.newLegit,
  ]) {
    await seedEvent(id, `${DAY}T11:00:00Z`);
  }
});

describe('country rollup', () => {
  it('places each counted user by last sign-in, then signup country, else unknown', async () => {
    await rollupDay(DAY, { now: NOW });
    const row = await AnalyticsDaily.findOne({ day: DAY }).lean();
    expect(row?.byCountry?.mau).toEqual({ unknown: 2, BR: 1, CA: 1, JP: 1, US: 1 });
    expect(row?.byCountry?.signups).toEqual({ BR: { legit: 1, suspected: 0 }, IN: { legit: 0, suspected: 1 } });
    // Staff (GB) is outside the counted population, exactly as for the MAU total.
    expect(Object.values(row?.byCountry?.mau ?? {}).reduce((a, b) => a + b, 0)).toBe(row?.mau);
  });

  it('refreshes the country split when recent signups are re-evaluated', async () => {
    await rollupDay(DAY, { now: NOW });
    await AnalyticsDaily.updateOne({ day: DAY }, { $unset: { 'byCountry.signups': 1 } });
    await reevaluateRecentSignups('2026-06-02', { now: NOW });
    const row = await AnalyticsDaily.findOne({ day: DAY }).lean();
    expect(row?.byCountry?.signups).toEqual({ BR: { legit: 1, suspected: 0 }, IN: { legit: 0, suspected: 1 } });
  });
});

describe('by-country totals reconcile with the overview tiles', () => {
  it.each(['legit', 'all'] as const)('for active users and %s signups', async signups => {
    await rollupDay(DAY, { now: NOW });
    const overview = await getAnalyticsOverview({ ...range, signups, accounts: 'external' }, NOW);
    const active = await getAnalyticsByCountry({ ...range, signups, measure: 'active' }, NOW);
    const signupSplit = await getAnalyticsByCountry({ ...range, signups, measure: 'signups' }, NOW);

    expect(active.total).toBe(overview.stats.mau.value);
    expect(active.asOfDay).toBe(DAY);
    expect(active.unknown).toMatchObject({ country: 'unknown', value: 2 });
    expect(signupSplit.total).toBe(overview.stats.newSignups.value);
    expect(signupSplit.total).toBe(signups === 'legit' ? 1 : 2);
  });

  it('reports a day rolled up before country counts as missing rather than zero', async () => {
    await rollupDay(DAY, { now: NOW });
    await AnalyticsDaily.updateOne({ day: DAY }, { $unset: { byCountry: 1 } });
    const active = await getAnalyticsByCountry({ ...range, signups: 'legit', measure: 'active' }, NOW);
    expect(active.total).toBeNull();
    expect(active.missingDays).toEqual([DAY]);
  });
});
