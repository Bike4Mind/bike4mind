import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { ExploreEvents, type ExplorePublicMetric } from '@bike4mind/common';
import { CounterLog, ExploreDailyTotal, exploreDailyTotalRepository, User } from '@bike4mind/database';
import { analyticsOverviewQuerySchema } from '@client/app/utils/analyticsOverview';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import { getExploreUsage } from './exploreUsage';

vi.mock('@bike4mind/server-utils/analytics/signupCohort', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/server-utils/analytics/signupCohort')>();
  return { ...actual, loadCountingContext: async () => ({ staffRegex: /@staff\.example$/, testDomains: [] }) };
});
const publicExplore = vi.hoisted(() => ({ open: false }));
vi.mock('@server/services/publish/exploreAccess', () => ({ isExplorePublicOpen: async () => publicExplore.open }));
vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

// A Wednesday. The 28d range is 2027-03-04..2027-03-31, its complete days end 2027-03-30.
const NOW = new Date('2027-03-31T12:00:00Z');
const newId = () => String(new mongoose.Types.ObjectId());
const [ann, ben, cat, staff] = [newId(), newId(), newId(), newId()];

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  publicExplore.open = false;
  await Promise.all([CounterLog, User, ExploreDailyTotal].map(({ collection }) => collection.deleteMany({})));
  await User.collection.insertMany([
    ...[ann, ben, cat].map(id => ({ _id: new mongoose.Types.ObjectId(id), email: `${id}@example.com` })),
    { _id: new mongoose.Types.ObjectId(staff), email: 'dev@staff.example' },
  ]);
});

type Seed = [type: ExploreEvents, userId: string, at: string, metadata?: Record<string, unknown>];
const seed = (...events: Seed[]) =>
  CounterLog.collection.insertMany(
    events.map(([counterName, userId, at, metadata = {}]) => ({
      counterName,
      userId,
      metadata,
      userName: 'x',
      userLevel: 'x',
      counterValue: 1,
      datetime: new Date(at.length === 10 ? `${at}T10:00:00Z` : at),
    }))
  );
const { EXPLORE_VIEWED, EXPLORE_PAGE_OPENED, EXPLORE_SEARCHED, EXPLORE_LISTING_CHANGED } = ExploreEvents;
const added = (publicId: string, reason = 'owner') => ({ publicId, change: 'added', reason });
const usage = (query: Record<string, string> = {}, now = NOW) =>
  getExploreUsage(analyticsOverviewQuerySchema.parse(query), now);
// Puts the start of recording before both periods.
const recordedSince: Seed = [EXPLORE_VIEWED, cat, '2027-01-10'];

const count = async (metric: ExplorePublicMetric, ...days: string[]) => {
  for (const day of days) await exploreDailyTotalRepository.increment(metric, new Date(`${day}T10:00:00Z`));
};

describe('getExploreUsage signed-out totals', () => {
  it('sums the complete days of both periods, whatever the Accounts filter', async () => {
    publicExplore.open = true;
    // The previous period is 2027-02-05..2027-03-03; today is left out of the table.
    await count(
      'visit',
      '2027-02-04',
      '2027-02-05',
      '2027-03-03',
      '2027-03-04',
      '2027-03-30',
      '2027-03-30',
      '2027-03-31'
    );
    await count('page_open', '2027-03-10');
    const { signedOut, hasActivity } = await usage();
    expect(signedOut).toEqual({
      open: true,
      hasTotals: true,
      recordingStarted: '2027-02-04',
      reachesBeforeRecording: false,
      visits: { value: 3, previous: 2 },
      pageOpens: { value: 1, previous: 0 },
      signUpClicks: { value: 0, previous: 0 },
    });
    expect(hasActivity).toBe(true);
    expect((await usage({ accounts: 'internal' })).signedOut).toEqual(signedOut);
  });

  it('never shows days before counting started as 0, though signed-in events are older', async () => {
    await seed([EXPLORE_VIEWED, cat, '2027-01-10']);
    await count('visit', '2027-03-20');
    const report = await usage();
    expect(report.signedOut).toMatchObject({
      recordingStarted: '2027-03-20',
      reachesBeforeRecording: true,
      visits: { value: 1, previous: null },
    });
    expect(report).toMatchObject({ recordingStarted: '2027-01-10', reachesBeforeRecording: false });
  });

  it('has no numbers and no activity before the first count', async () => {
    const { signedOut, hasActivity } = await usage();
    expect(signedOut).toMatchObject({ open: false, hasTotals: false, recordingStarted: null });
    expect(signedOut.visits).toEqual({ value: null, previous: null });
    expect(hasActivity).toBe(false);
  });
});

describe('getExploreUsage', () => {
  it('counts distinct people per period and per week, and leaves staff out under External', async () => {
    await seed(
      recordedSince,
      [EXPLORE_PAGE_OPENED, ann, '2027-02-10', { publicId: 'p' }],
      [EXPLORE_PAGE_OPENED, ann, '2027-03-09', { publicId: 'p' }],
      [EXPLORE_PAGE_OPENED, ann, '2027-03-10', { publicId: 'q' }],
      [EXPLORE_PAGE_OPENED, ben, '2027-03-16', { publicId: 'p' }],
      [EXPLORE_PAGE_OPENED, staff, '2027-03-16', { publicId: 'p' }],
      // Today: in the current week's bar, not in the table.
      [EXPLORE_PAGE_OPENED, cat, '2027-03-31', { publicId: 'p' }]
    );
    const external = await usage();
    expect(external.signedIn.openers).toEqual({ value: 2, previous: 1 });
    expect(external.weeks).toEqual([
      { start: '2027-03-01', people: 0, partial: false },
      { start: '2027-03-08', people: 1, partial: false },
      { start: '2027-03-15', people: 1, partial: false },
      { start: '2027-03-22', people: 0, partial: false },
      { start: '2027-03-29', people: 1, partial: true },
    ]);
    expect((await usage({ accounts: 'all' })).signedIn.openers.value).toBe(3);
    expect((await usage({ accounts: 'internal' })).signedIn.openers.value).toBe(1);
    expect((await usage({ compare: 'off' })).signedIn.openers.previous).toBeNull();
  });

  it('counts the team view and pages opened from the team section like any other', async () => {
    await seed(
      recordedSince,
      [EXPLORE_VIEWED, ann, '2027-03-16', { tab: 'team' }],
      [EXPLORE_PAGE_OPENED, ben, '2027-03-16', { publicId: 'p', tab: 'trending', source: 'team_shelf' }]
    );
    const { signedIn } = await usage();
    expect(signedIn.visitors.value).toBe(1);
    expect(signedIn.openers.value).toBe(1);
  });

  it('counts who came back only over full pairs of weeks', async () => {
    await seed(
      recordedSince,
      [EXPLORE_VIEWED, ann, '2027-03-09'],
      [EXPLORE_VIEWED, ben, '2027-03-10'],
      [EXPLORE_VIEWED, ann, '2027-03-17'],
      // The week of Mar 22 is followed by one that is not over, so it is not judged.
      [EXPLORE_VIEWED, cat, '2027-03-23']
    );
    // Week of Mar 8: ann of two. Week of Mar 15: ann did not return.
    expect((await usage()).signedIn.cameBack.value).toBeCloseTo((1 / 3) * 100);
    expect((await usage({ range: '7d' })).signedIn.cameBack).toMatchObject({ value: null, hasFullWeeks: false });
  });

  it('tells full weeks without visitors apart from a range too short to judge', async () => {
    await seed(recordedSince);
    expect((await usage()).signedIn.cameBack).toMatchObject({ value: null, hasFullWeeks: true });
  });

  it('judges new pages once they are 7 days old, on opens by someone else within 7 days', async () => {
    await seed(
      recordedSince,
      [EXPLORE_LISTING_CHANGED, ann, '2027-03-08', added('opened')],
      [EXPLORE_PAGE_OPENED, ben, '2027-03-12', { publicId: 'opened' }],
      [EXPLORE_LISTING_CHANGED, ann, '2027-03-08', added('late')],
      [EXPLORE_PAGE_OPENED, ben, '2027-03-16', { publicId: 'late' }],
      [EXPLORE_LISTING_CHANGED, ben, '2027-03-08', added('own-only')],
      [EXPLORE_PAGE_OPENED, ben, '2027-03-09', { publicId: 'own-only' }],
      [EXPLORE_LISTING_CHANGED, ben, '2027-03-08', added('staff-only')],
      [EXPLORE_PAGE_OPENED, staff, '2027-03-09', { publicId: 'staff-only' }],
      [EXPLORE_LISTING_CHANGED, ben, '2027-03-27', added('too-new')],
      // Not the owner's choice.
      [EXPLORE_LISTING_CHANGED, ben, '2027-03-09', added('managed', 'manager')],
      [EXPLORE_LISTING_CHANGED, ann, '2027-03-20', { publicId: 'late', change: 'removed', reason: 'owner' }]
    );
    const { signedIn } = await usage();
    expect(signedIn.pagesAdded).toEqual({ value: 5, previous: 0, owners: 2 });
    expect(signedIn.pagesRemoved).toEqual({ value: 1, previous: 0, owners: 1 });
    expect(signedIn.openedWithin7Days).toEqual({ value: 25, previous: null, tooNew: 1 });
  });

  it('counts people shown and reviewing a suggestion, and the answers with undone dismissals taken off', async () => {
    const { EXPLORE_SUGGESTION_SHOWN, EXPLORE_SUGGESTION_REVIEWED, EXPLORE_SUGGESTION_ANSWERED } = ExploreEvents;
    const surface = { surface: 'explore' };
    await seed(
      recordedSince,
      [EXPLORE_SUGGESTION_SHOWN, ann, '2027-03-08', surface],
      [EXPLORE_SUGGESTION_SHOWN, ann, '2027-03-09', { surface: 'artifact' }],
      [EXPLORE_SUGGESTION_SHOWN, ben, '2027-03-09', surface],
      [EXPLORE_SUGGESTION_SHOWN, staff, '2027-03-09', surface],
      [EXPLORE_SUGGESTION_REVIEWED, ben, '2027-03-09', surface],
      [EXPLORE_SUGGESTION_ANSWERED, ben, '2027-03-09', { answer: 'published' }],
      [EXPLORE_SUGGESTION_ANSWERED, ann, '2027-03-09', { answer: 'dismissed' }],
      [EXPLORE_SUGGESTION_ANSWERED, ann, '2027-03-09', { answer: 'dismissed' }],
      [EXPLORE_SUGGESTION_ANSWERED, ann, '2027-03-09', { answer: 'undone' }]
    );
    expect((await usage()).signedIn.suggestions).toEqual({
      shown: { value: 2, previous: 0 },
      reviewed: { value: 1, previous: 0 },
      published: { value: 1, previous: 0 },
      dismissed: { value: 1, previous: 0 },
    });
  });

  it('reports the share of searches with no results', async () => {
    await seed(
      recordedSince,
      [EXPLORE_SEARCHED, ann, '2027-03-08', { resultCount: 0 }],
      [EXPLORE_SEARCHED, ann, '2027-03-08', { resultCount: 4 }],
      [EXPLORE_SEARCHED, ben, '2027-03-09', { resultCount: 1 }],
      [EXPLORE_SEARCHED, ben, '2027-03-09', { resultCount: 2 }]
    );
    expect((await usage()).signedIn.emptySearches).toEqual({ value: 25, previous: null });
  });

  it('never shows days before recording started as zero', async () => {
    await seed([EXPLORE_PAGE_OPENED, ann, '2027-03-17', { publicId: 'p' }]);
    const report = await usage();
    expect(report).toMatchObject({ recordingStarted: '2027-03-17', reachesBeforeRecording: true, hasActivity: true });
    expect(report.weeks.map(week => week.people)).toEqual([null, null, 1, 0, 0]);
    expect(report.signedIn.openers).toEqual({ value: 1, previous: null });
    expect(report.signedIn.cameBack.value).toBeNull();
  });

  it('has no numbers on the first day, only the current week', async () => {
    await seed([EXPLORE_PAGE_OPENED, ann, '2027-03-31T09:00:00Z', { publicId: 'p' }]);
    const report = await usage();
    expect(report.signedIn.openers).toEqual({ value: null, previous: null });
    expect(report.weeks.at(-1)).toEqual({ start: '2027-03-29', people: 1, partial: true });
    expect(report.hasActivity).toBe(true);
  });

  it('is empty before anything was recorded, and for a past range before the first event could exist', async () => {
    expect(await usage()).toMatchObject({ recordingStarted: null, hasActivity: false });
    await seed(recordedSince);
    const past = await usage({ range: 'custom', from: '2026-06-01', to: '2026-06-30' });
    expect(past).toMatchObject({ hasActivity: false, reachesBeforeRecording: true });
    expect(past.weeks.every(week => week.people === null)).toBe(true);
  });
});
