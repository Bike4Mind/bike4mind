import type { PipelineStage } from 'mongoose';
import { ExploreEvents, type ExplorePublicMetric, type ExploreSuggestionAnswer } from '@bike4mind/common';
import {
  ExploreDailyTotal,
  type IExploreDailyTotal,
} from '@bike4mind/database/models/analytics/ExploreDailyTotalModel';
import { CounterLog } from '@bike4mind/database/models/infra/ops/CounterLogModel';
import type { AnalyticsAccounts, AnalyticsOverviewQuery, AnalyticsStat } from '@client/app/utils/analyticsOverview';
import type { ExploreUsage } from '@client/app/utils/analyticsExplore';
import { withinBudget } from '@bike4mind/server-utils/analytics/activationFunnel';
import { formatDay, shiftDay } from '@bike4mind/server-utils/analytics/analyticsRollup';
import { isCountedUser, loadCountingContext, loadUserFlags } from '@bike4mind/server-utils/analytics/signupCohort';
import { isExplorePublicOpen } from '@server/services/publish/exploreAccess';
import { mondayOf, resolveOverviewWindow, type OverviewWindow } from './analyticsOverview';

const QUERY_DEADLINE_MS = 15_000;
// ms. The whole request, kept well inside the 60s API Lambda so a slow report fails with a handled 504.
const REPORT_BUDGET_MS = 40_000;
const NEW_PAGE_WINDOW_DAYS = 7;
const NEW_PAGE_WINDOW_MS = NEW_PAGE_WINDOW_DAYS * 86_400_000;

/** No Explore event is older than this, so no query scans the years of other events before it. */
export const EXPLORE_EVENTS_EPOCH = '2026-12-28';

type Days = { from: string; to: string };
type UserDay = { userId: string; day: string };
type SearchDay = UserDay & { searches: number; empty: number };
type ListingChange = { userId: string; publicId: string; change: 'added' | 'removed'; at: Date };
type SuggestionAnswer = UserDay & { answer: ExploreSuggestionAnswer; count: number };
type PageOpen = { userId: string; publicId: string; at: Date };

const startOfDay = (day: string) => new Date(`${day}T00:00:00.000Z`);
const later = (a: string, b: string) => (a > b ? a : b);
const earlier = (a: string, b: string) => (a < b ? a : b);
const within = (day: string, { from, to }: Days) => day >= from && day <= to;
const distinct = <T>(values: Iterable<T>) => new Set(values).size;
const percent = (part: number, whole: number) => (whole === 0 ? null : (part / whole) * 100);

const DAY_OF_EVENT = { $dateToString: { format: '%Y-%m-%d', date: '$datetime' } };

const between = ({ from, to }: Days) => ({ $gte: startOfDay(from), $lt: startOfDay(shiftDay(to, 1)) });

const aggregate = <T>(pipeline: PipelineStage[]) =>
  CounterLog.aggregate<T>(pipeline).option({
    maxTimeMS: QUERY_DEADLINE_MS,
  });

const loadUserDays = (type: ExploreEvents, days: Days) =>
  aggregate<UserDay>([
    { $match: { datetime: between(days), counterName: type } },
    { $group: { _id: { userId: '$userId', day: DAY_OF_EVENT } } },
    { $project: { _id: 0, userId: '$_id.userId', day: '$_id.day' } },
  ]);

const loadSearchDays = (days: Days) =>
  aggregate<SearchDay>([
    { $match: { datetime: between(days), counterName: ExploreEvents.EXPLORE_SEARCHED } },
    {
      $group: {
        _id: { userId: '$userId', day: DAY_OF_EVENT },
        searches: { $sum: 1 },
        empty: { $sum: { $cond: [{ $eq: ['$metadata.resultCount', 0] }, 1, 0] } },
      },
    },
    { $project: { _id: 0, userId: '$_id.userId', day: '$_id.day', searches: 1, empty: 1 } },
  ]);

const loadSuggestionAnswers = (days: Days) =>
  aggregate<SuggestionAnswer>([
    { $match: { datetime: between(days), counterName: ExploreEvents.EXPLORE_SUGGESTION_ANSWERED } },
    { $group: { _id: { userId: '$userId', day: DAY_OF_EVENT, answer: '$metadata.answer' }, count: { $sum: 1 } } },
    { $project: { _id: 0, userId: '$_id.userId', day: '$_id.day', answer: '$_id.answer', count: 1 } },
  ]);

const loadOwnerChanges = (days: Days) =>
  aggregate<ListingChange>([
    {
      $match: {
        datetime: between(days),
        counterName: ExploreEvents.EXPLORE_LISTING_CHANGED,
        'metadata.reason': 'owner',
      },
    },
    { $sort: { datetime: 1 } },
    {
      $project: {
        _id: 0,
        userId: 1,
        publicId: '$metadata.publicId',
        change: '$metadata.change',
        at: '$datetime',
      },
    },
  ]);

const loadPageOpens = (publicIds: string[], days: Days) =>
  aggregate<PageOpen>([
    {
      $match: {
        datetime: between(days),
        counterName: ExploreEvents.EXPLORE_PAGE_OPENED,
        'metadata.publicId': { $in: publicIds },
      },
    },
    { $project: { _id: 0, userId: 1, publicId: '$metadata.publicId', at: '$datetime' } },
  ]);

async function loadRecordingStart(): Promise<string | null> {
  const first = await CounterLog.findOne({
    datetime: { $gte: startOfDay(EXPLORE_EVENTS_EPOCH) },
    counterName: { $in: Object.values(ExploreEvents) },
  })
    .sort({ datetime: 1 })
    .select({ datetime: 1 })
    .maxTimeMS(QUERY_DEADLINE_MS)
    .lean<{ datetime: Date }>();
  return first ? formatDay(first.datetime) : null;
}

/**
 * The recorded days of the tables' two periods. Days before recording are unknown, not zero, so the current
 * period is cut to the recorded days or dropped, and a partly recorded previous one is dropped: it would
 * make every change look like growth.
 */
function recordedPeriods(window: OverviewWindow, recordingStarted: string | null) {
  const recorded = ({ from, to }: Days): Days | null => {
    if (!recordingStarted || to < recordingStarted || from > to) return null;
    return { from: later(from, recordingStarted), to };
  };
  return {
    recorded,
    current: recorded({ from: window.from, to: window.partialDay ? shiftDay(window.to, -1) : window.to }),
    previous: window.previous && recordingStarted && window.previous.from >= recordingStarted ? window.previous : null,
    reachesBeforeRecording: recordingStarted !== null && (window.previous?.from ?? window.from) < recordingStarted,
  };
}

const statOf = (
  { current, previous }: { current: Days | null; previous: Days | null },
  measure: (days: Days) => number | null
): AnalyticsStat => ({ value: current && measure(current), previous: previous && measure(previous) });

async function loadSignedOut(window: OverviewWindow): Promise<ExploreUsage['signedOut']> {
  const [open, first, totals] = await Promise.all([
    isExplorePublicOpen(),
    ExploreDailyTotal.findOne()
      .sort({ day: 1 })
      .select({ day: 1 })
      .maxTimeMS(QUERY_DEADLINE_MS)
      .lean<Pick<IExploreDailyTotal, 'day'>>(),
    ExploreDailyTotal.find({ day: { $gte: window.previous?.from ?? window.from, $lte: window.to } })
      .maxTimeMS(QUERY_DEADLINE_MS)
      .lean<IExploreDailyTotal[]>(),
  ]);
  const recordingStarted = first?.day ?? null;
  const { reachesBeforeRecording, ...periods } = recordedPeriods(window, recordingStarted);
  const sumOf = (metric: ExplorePublicMetric) =>
    statOf(periods, days =>
      totals.reduce((sum, row) => (row.metric === metric && within(row.day, days) ? sum + row.count : sum), 0)
    );
  return {
    open,
    hasTotals: totals.some(({ day }) => within(day, window)),
    recordingStarted,
    reachesBeforeRecording,
    visits: sumOf('visit'),
    pageOpens: sumOf('page_open'),
    signUpClicks: sumOf('signup_click'),
  };
}

/** Which user ids the Accounts filter keeps. */
async function loadAccountFilter(userIds: string[], accounts: AnalyticsAccounts): Promise<(userId: string) => boolean> {
  if (accounts === 'all') return () => true;
  const [context, users] = await Promise.all([loadCountingContext(), loadUserFlags(userIds, QUERY_DEADLINE_MS)]);
  return userId => isCountedUser(users.get(userId), context) === (accounts === 'external');
}

/** The Mondays of the full weeks inside `days` that a second full week follows. */
function weeksWithNext(days: Days): string[] {
  const mondays: string[] = [];
  for (let week = mondayOf(shiftDay(days.from, 6)); shiftDay(week, 13) <= days.to; week = shiftDay(week, 7)) {
    mondays.push(week);
  }
  return mondays;
}

/**
 * Of the people who visited in a week, the share who visited again the week after, over every pair of
 * full weeks inside `days`. Null when there is no such pair, or nobody visited in the first week of one.
 */
function cameBackShare(visits: readonly UserDay[], days: Days): number | null {
  const byWeek = new Map<string, Set<string>>();
  for (const { userId, day } of visits) {
    const week = mondayOf(day);
    byWeek.set(week, (byWeek.get(week) ?? new Set()).add(userId));
  }
  let visitors = 0;
  let returned = 0;
  for (const week of weeksWithNext(days)) {
    const next = byWeek.get(shiftDay(week, 7));
    for (const userId of byWeek.get(week) ?? []) {
      visitors++;
      if (next?.has(userId)) returned++;
    }
  }
  return percent(returned, visitors);
}

/** The first time an owner added each page in the period. */
function firstAdditions(changes: readonly ListingChange[], days: Days): ListingChange[] {
  const first = new Map<string, ListingChange>();
  for (const change of changes) {
    if (change.change !== 'added' || !within(formatDay(change.at), days)) continue;
    if (!first.has(change.publicId)) first.set(change.publicId, change);
  }
  return [...first.values()];
}

function openedShare(additions: readonly ListingChange[], opens: ReadonlyMap<string, PageOpen[]>, now: Date) {
  const judged = additions.filter(({ at }) => now.getTime() - at.getTime() >= NEW_PAGE_WINDOW_MS);
  const opened = judged.filter(page =>
    opens.get(page.publicId)?.some(open => {
      const age = open.at.getTime() - page.at.getTime();
      return open.userId !== page.userId && age >= 0 && age < NEW_PAGE_WINDOW_MS;
    })
  );
  return { share: percent(opened.length, judged.length), tooNew: additions.length - judged.length };
}

/**
 * How people use Explore, signed in and signed out. The tables cover complete days, like the page's tiles;
 * the weekly bars cover every whole week the range touches, today included.
 */
export async function getExploreUsage(query: AnalyticsOverviewQuery, now: Date): Promise<ExploreUsage> {
  return withinBudget(
    buildExploreUsage(query, now),
    Date.now() + REPORT_BUDGET_MS,
    'The Explore report took too long.'
  );
}

async function buildExploreUsage(query: AnalyticsOverviewQuery, now: Date): Promise<ExploreUsage> {
  const window = resolveOverviewWindow(query, now);
  const { today } = window;
  const [recordingStarted, signedOut] = await Promise.all([loadRecordingStart(), loadSignedOut(window)]);
  const { recorded, current, previous, reachesBeforeRecording } = recordedPeriods(window, recordingStarted);

  const firstWeek = mondayOf(window.from);
  const loadFrom = later(earlier(window.previous?.from ?? firstWeek, firstWeek), EXPLORE_EVENTS_EPOCH);
  const loadTo = earlier(shiftDay(mondayOf(window.to), 6), today);
  const load: Days = { from: loadFrom, to: loadTo };
  const hasDays = recordingStarted !== null && loadFrom <= loadTo;

  const [allVisits, allOpenDays, allSearches, allChanges, allShown, allReviewed, allAnswers] = hasDays
    ? await Promise.all([
        loadUserDays(ExploreEvents.EXPLORE_VIEWED, load),
        loadUserDays(ExploreEvents.EXPLORE_PAGE_OPENED, load),
        loadSearchDays(load),
        loadOwnerChanges(load),
        loadUserDays(ExploreEvents.EXPLORE_SUGGESTION_SHOWN, load),
        loadUserDays(ExploreEvents.EXPLORE_SUGGESTION_REVIEWED, load),
        loadSuggestionAnswers(load),
      ])
    : [[], [], [], [], [], [], []];
  const addedIds = [...new Set(allChanges.filter(({ change }) => change === 'added').map(({ publicId }) => publicId))];
  const allPageOpens = addedIds.length
    ? await loadPageOpens(addedIds, { from: loadFrom, to: earlier(shiftDay(loadTo, NEW_PAGE_WINDOW_DAYS), today) })
    : [];

  const everyRow = [
    allVisits,
    allOpenDays,
    allSearches,
    allChanges,
    allPageOpens,
    allShown,
    allReviewed,
    allAnswers,
  ].flat();
  const keeps = await loadAccountFilter([...new Set(everyRow.map(({ userId }) => userId))], query.accounts);
  const kept = <T extends { userId: string }>(rows: T[]) => rows.filter(({ userId }) => keeps(userId));
  const visits = kept(allVisits);
  const openDays = kept(allOpenDays);
  const searches = kept(allSearches);
  const changes = kept(allChanges);
  const shown = kept(allShown);
  const reviewed = kept(allReviewed);
  const answers = kept(allAnswers);
  const pageOpens = new Map<string, PageOpen[]>();
  for (const open of kept(allPageOpens)) {
    pageOpens.set(open.publicId, [...(pageOpens.get(open.publicId) ?? []), open]);
  }

  const stat = (measure: (days: Days) => number | null) => statOf({ current, previous }, measure);
  const people = (rows: readonly UserDay[]) => (days: Days) =>
    distinct(rows.filter(({ day }) => within(day, days)).map(({ userId }) => userId));
  const changed = (kind: ListingChange['change'], days: Days) =>
    changes.filter(({ change, at }) => change === kind && within(formatDay(at), days));
  const pagesChanged = (kind: ListingChange['change']) => ({
    ...stat(days => distinct(changed(kind, days).map(({ publicId }) => publicId))),
    owners: current ? distinct(changed(kind, current).map(({ userId }) => userId)) : 0,
  });
  const newPages = (days: Days) => openedShare(firstAdditions(changes, days), pageOpens, now);
  const emptyShare = (days: Days) => {
    const inPeriod = searches.filter(({ day }) => within(day, days));
    const total = (key: 'searches' | 'empty') => inPeriod.reduce((sum, row) => sum + row[key], 0);
    return percent(total('empty'), total('searches'));
  };

  const answered = (answer: ExploreSuggestionAnswer, days: Days) =>
    answers.reduce((sum, row) => (row.answer === answer && within(row.day, days) ? sum + row.count : sum), 0);

  const weeks: ExploreUsage['weeks'] = [];
  for (let start = firstWeek; start <= window.to; start = shiftDay(start, 7)) {
    const end = shiftDay(start, 6);
    const known = recorded({ from: start, to: end });
    weeks.push({ start, people: known && people(openDays)(known), partial: end >= today });
  }

  const range: Days = { from: window.from, to: window.to };
  const hasActivity =
    signedOut.hasTotals ||
    [visits, openDays, searches, shown, reviewed, answers].some(rows => rows.some(({ day }) => within(day, range))) ||
    changes.some(({ at }) => within(formatDay(at), range));

  return {
    accounts: query.accounts,
    recordingStarted,
    reachesBeforeRecording,
    hasActivity,
    weeks,
    signedIn: {
      visitors: stat(people(visits)),
      openers: stat(people(openDays)),
      cameBack: {
        ...stat(days => cameBackShare(visits, days)),
        hasFullWeeks: current !== null && weeksWithNext(current).length > 0,
      },
      pagesAdded: pagesChanged('added'),
      pagesRemoved: pagesChanged('removed'),
      openedWithin7Days: { ...stat(days => newPages(days).share), tooNew: current ? newPages(current).tooNew : 0 },
      emptySearches: stat(emptyShare),
      suggestions: {
        shown: stat(people(shown)),
        reviewed: stat(people(reviewed)),
        published: stat(days => answered('published', days)),
        // One taken back with Undo is not a dismissal, whichever day that was.
        dismissed: stat(days => Math.max(0, answered('dismissed', days) - answered('undone', days))),
      },
    },
    signedOut,
  };
}
