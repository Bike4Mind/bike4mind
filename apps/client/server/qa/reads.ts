import { QaRun, QaTestResult } from '@bike4mind/database';
import {
  computeFlakeRate,
  QA_FLAKY_THRESHOLD,
  QA_FLAKY_WINDOW,
  QA_MEDIA_RETENTION_DAYS,
  QaMetricSchema,
  type IQaRun,
  type IQaTestResult,
  type QaArtifactKind,
  type QaCounts,
  type QaMetric,
  type QaRunSource,
  type QaRunStatus,
  type QaSuiteSummary,
  type QaTestStatus,
} from '@bike4mind/common';
import type { QaFilters, QaSummaryFilters } from './filters';
import { diffTests, median, type QaDiffTest, type QaRunDiff } from './runInsights';
import type { QaMediaStorage } from './storage';
import { leadingNonPassing, stateKeyFilter } from './streak';
import {
  SCHEDULED_TRIGGER,
  summarizeQaRuns,
  type QaE2eStats,
  type QaLatencyStats,
  type QaProductSummary,
  type QaSummary,
  type QaSummaryRunInput,
} from './summary';

/** Read models for the admin /status page (app/hooks/data/qaStatus.ts imports these types). */
export type {
  QaFilters,
  QaSummaryFilters,
  QaDiffTest,
  QaRunDiff,
  QaE2eStats,
  QaLatencyStats,
  QaProductSummary,
  QaSummary,
};

const DAY_MS = 86_400_000;
const STREAK_LOOKBACK = 50;
export const QA_SERIES_MAX_RUNS = 2000;
const FLAKY_ROWS = 10;
const HISTORY_LIMIT = 50;
export const QA_RUNS_PAGE_SIZE = 50;
/** Per product; a full 366-day range of scheduled runs holds well under this today. */
export const QA_SUMMARY_MAX_RUNS = 5000;
const BASELINE_DAYS = 7;
const BASELINE_MAX_RUNS = 200;
/** Earlier runs findPreviousRun inspects for test rows before giving up. */
const PREVIOUS_RUN_CANDIDATES = 5;
/** Slowest tests of a run that get a per-test median. */
export const QA_TEST_MEDIAN_LIMIT = 50;

type LeanRun = IQaRun & { _id: unknown };

/**
 * Always-failing tests are broken, not flaky: they show on the tiles instead. A `flaky` result
 * passed on retry, so a test flaky on every run still belongs in the Flaky panel. Same window
 * as computeFlakeRate (b4m-core/common/src/schemas/qa.ts); keep the two in sync.
 */
function alwaysFailed(statusesNewestFirst: readonly QaTestStatus[]): boolean {
  const counted = statusesNewestFirst.filter(s => s !== 'skipped' && s !== 'notStarted').slice(0, QA_FLAKY_WINDOW);
  return counted.length > 0 && counted.every(s => s === 'failed');
}

export interface QaFacets {
  products: string[];
  tenants: string[];
  envs: string[];
  branches: string[];
  triggers: string[];
  /** Metric kinds the product has ever reported, so the page can leave out charts that never apply. */
  metricKinds: QaMetric['kind'][];
}

export interface QaRunSummary {
  id: string;
  product: string;
  tenant?: string;
  suite: string;
  env: string;
  branch: string;
  trigger: string;
  source: QaRunSource;
  status: QaRunStatus;
  startedAt: string;
  durationMs: number;
  counts: QaCounts;
  ciRunUrl: string;
  sha: string;
}

export interface QaGroupTotal {
  runs: number;
  /** Runs isFailingRun (app/components/QaStatus/runGroups.ts) counts as failing. */
  failed: number;
}

/** Every run in the filters for one calendar day of the viewer's timezone, not just the loaded pages. */
export interface QaDayTotal extends QaGroupTotal {
  /** `YYYY-MM-DD`, matching localDayKey in app/components/QaStatus/runGroups.ts. */
  day: string;
  suites: (QaGroupTotal & { suite: string })[];
}

export interface QaRunPage {
  runs: QaRunSummary[];
  nextBefore?: string;
  /** ObjectId tie-breaker when more runs share nextBefore's timestamp. */
  nextBeforeId?: string;
  /** First page only (no `before`), so the day headers can show whole-day counts. Newest day first. */
  dayTotals?: QaDayTotal[];
}

export interface QaTile {
  suite: string;
  env: string;
  tenant?: string;
  status: QaRunStatus;
  latestRunId: string;
  startedAt: string;
  /** Start of the current non-passing streak. */
  failingSince?: string;
  nonPassingRuns: number;
  failedCount: number;
}

export interface QaSeriesPoint {
  runId: string;
  suite: string;
  env: string;
  tenant?: string;
  startedAt: string;
  status: QaRunStatus;
  /** passed / ran; null when nothing ran. */
  passRate: number | null;
  durationMs: number;
  metrics: QaMetric[];
}

export interface QaFlakyRow {
  testKey: string;
  title: string;
  failures: number;
  total: number;
  rate: number;
  lastStatus: QaTestStatus;
}

export interface QaOverview {
  tiles: QaTile[];
  series: QaSeriesPoint[];
  flaky: QaFlakyRow[];
}

export interface QaMediaView {
  kind: QaArtifactKind;
  state: 'ok' | 'expired' | 'unavailable';
  url?: string;
}

export interface QaTestView {
  testKey: string;
  title: string;
  status: QaTestStatus;
  durationMs: number;
  retries: number;
  error?: string;
  media: QaMediaView[];
  /** Median duration over the baseline runs; only on `QaRunDetail.tests`, for the slowest few. */
  medianMs?: number;
}

export interface QaRunDetail {
  run: QaRunSummary & { suiteSummary: QaSuiteSummary[]; metrics: QaMetric[] };
  /** Median duration of the same state's runs in the 7 days before this one; null without a baseline. */
  medianDurationMs: number | null;
  /** Every test, without error bodies or media (those are on failedTests/flakyTests). */
  tests: QaTestView[];
  /**
   * Null for an imported run, a run where nothing ran or that has no test rows, and when none of the
   * newest qualifying earlier runs (see findPreviousRun) has test rows.
   */
  diff: QaRunDiff | null;
  failedTests: QaTestView[];
  flakyTests: QaTestView[];
  report: { state: 'ok' | 'expired' | 'unavailable' | 'none'; url?: string };
}

export interface QaTestHistoryRow {
  runId: string;
  status: QaTestStatus;
  startedAt: string;
  product: string;
  tenant?: string;
  suite: string;
  env: string;
  branch: string;
  durationMs: number;
  error?: string;
}

export interface QaTestHistory {
  testKey: string;
  title: string;
  flake: { failures: number; total: number; rate: number };
  rows: QaTestHistoryRow[];
}

export interface QaRunDetailDeps {
  storage: QaMediaStorage;
  signReportToken: (runId: string) => string;
  now?: Date;
}

const normalizedStrings = (values: unknown[]): string[] =>
  values.filter((v): v is string => typeof v === 'string' && v.length > 0).sort();

const strings = (values: unknown[]): string[] => normalizedStrings(values).slice(0, 200);

const METRIC_KINDS = QaMetricSchema.shape.kind.options;

function runMatch(f: QaFilters): Record<string, unknown> {
  return {
    product: f.product,
    branch: f.branch,
    ...(f.tenant ? { tenant: f.tenant } : {}),
    ...(f.env ? { env: f.env } : {}),
    ...(f.trigger ? { trigger: f.trigger } : {}),
  };
}

function toSummary(run: LeanRun): QaRunSummary {
  return {
    id: String(run._id),
    product: run.product,
    ...(run.tenant ? { tenant: run.tenant } : {}),
    suite: run.suite,
    env: run.env,
    branch: run.branch,
    trigger: run.trigger,
    source: run.source,
    status: run.status,
    startedAt: run.startedAt.toISOString(),
    durationMs: run.durationMs,
    counts: run.counts,
    ciRunUrl: run.ciRunUrl,
    sha: run.sha,
  };
}

export async function getQaFacets(product?: string): Promise<QaFacets> {
  const scope = product ? { product } : {};
  const [products, tenants, envs, branches, triggers, metricKinds] = await Promise.all([
    QaRun.distinct('product'),
    QaRun.distinct('tenant', scope),
    QaRun.distinct('env', scope),
    QaRun.distinct('branch', scope),
    QaRun.distinct('trigger', scope),
    QaRun.distinct('metrics.kind', scope),
  ]);
  return {
    products: strings(products),
    tenants: strings(tenants),
    envs: strings(envs),
    branches: strings(branches),
    triggers: strings(triggers),
    metricKinds: METRIC_KINDS.filter(k => metricKinds.includes(k)),
  };
}

export async function getQaOverview(f: QaFilters): Promise<QaOverview> {
  const match = runMatch(f);

  const latest = await QaRun.aggregate<{ run: LeanRun }>([
    { $match: match },
    { $sort: { startedAt: -1 } },
    { $group: { _id: { suite: '$suite', env: '$env', tenant: '$tenant' }, run: { $first: '$$ROOT' } } },
  ]);
  const tiles = await Promise.all(
    latest.map(async ({ run }): Promise<QaTile> => {
      // The streak follows the trigger filter, so it never counts runs the filtered list hides.
      const history =
        run.status === 'passed'
          ? []
          : await QaRun.find({ ...stateKeyFilter(run), ...(f.trigger ? { trigger: f.trigger } : {}) })
              .sort({ startedAt: -1 })
              .limit(STREAK_LOOKBACK)
              .select('status startedAt')
              .lean<{ status: QaRunStatus; startedAt: Date }[]>();
      const streak = leadingNonPassing(history);
      return {
        suite: run.suite,
        env: run.env,
        ...(run.tenant ? { tenant: run.tenant } : {}),
        status: run.status,
        latestRunId: String(run._id),
        startedAt: run.startedAt.toISOString(),
        ...(streak.since ? { failingSince: streak.since.toISOString() } : {}),
        nonPassingRuns: streak.count,
        failedCount: run.counts.failed,
      };
    })
  );
  tiles.sort((a, b) => `${a.suite}|${a.env}|${a.tenant ?? ''}`.localeCompare(`${b.suite}|${b.env}|${b.tenant ?? ''}`));

  // Newest first so the cap drops the oldest runs, then back to chart order.
  const runs = (
    await QaRun.find({ ...match, startedAt: { $gte: f.from, $lt: f.to } })
      .sort({ startedAt: -1 })
      .limit(QA_SERIES_MAX_RUNS)
      .lean<LeanRun[]>()
  ).reverse();
  const series = runs.map((r): QaSeriesPoint => ({
    runId: String(r._id),
    suite: r.suite,
    env: r.env,
    ...(r.tenant ? { tenant: r.tenant } : {}),
    startedAt: r.startedAt.toISOString(),
    status: r.status,
    passRate: r.counts.ran > 0 ? r.counts.passed / r.counts.ran : null,
    durationMs: r.durationMs,
    metrics: r.metrics ?? [],
  }));

  const runIds = runs.map(r => String(r._id));
  const grouped =
    runIds.length === 0
      ? []
      : await QaTestResult.aggregate<{ _id: string; title: string; statuses: QaTestStatus[] }>([
          { $match: { runId: { $in: runIds } } },
          // Drop error bodies and artifacts before the in-memory sort.
          { $project: { testKey: 1, title: 1, status: 1 } },
          { $sort: { _id: -1 } },
          { $group: { _id: '$testKey', title: { $first: '$title' }, statuses: { $push: '$status' } } },
        ]).allowDiskUse(true);
  const flaky = grouped
    .filter(g => !alwaysFailed(g.statuses))
    .map(g => ({ testKey: g._id, title: g.title, ...computeFlakeRate(g.statuses), lastStatus: g.statuses[0] }))
    .filter(r => r.rate >= QA_FLAKY_THRESHOLD)
    .sort((a, b) => b.rate - a.rate || b.failures - a.failures || a.testKey.localeCompare(b.testKey))
    .slice(0, FLAKY_ROWS);

  return { tiles, series, flaky };
}

/**
 * Every product's scheduled runs in the filter's date range, any suite, for the weekly ops summary.
 * Queries per product so each uses the { product, startedAt } index. Latency suites are looked up
 * over all of the product's runs, any branch, env or date, so a range where every latency run
 * crashed (no metrics) still counts them as latency rather than E2E.
 */
export async function getQaSummary(f: QaSummaryFilters): Promise<QaSummary> {
  const products = normalizedStrings(await QaRun.distinct('product'));
  let truncated = false;
  const latencySuites = new Map<string, Set<string>>();
  const perProduct = await Promise.all(
    products.map(async product => {
      const [runs, suites] = await Promise.all([
        QaRun.find({
          product,
          branch: f.branch,
          ...(f.env ? { env: f.env } : {}),
          trigger: SCHEDULED_TRIGGER,
          startedAt: { $gte: f.from, $lt: f.to },
        })
          .sort({ startedAt: -1 })
          .limit(QA_SUMMARY_MAX_RUNS)
          .select('product suite status counts metrics')
          .lean<QaSummaryRunInput[]>(),
        QaRun.distinct('suite', { product, 'metrics.kind': 'latency' }),
      ]);
      if (runs.length === QA_SUMMARY_MAX_RUNS) truncated = true;
      latencySuites.set(product, new Set(normalizedStrings(suites)));
      return runs;
    })
  );
  return {
    from: f.from.toISOString(),
    to: f.to.toISOString(),
    products: summarizeQaRuns(perProduct.flat(), latencySuites),
    truncated,
  };
}

type QaRunPageOptions = { before?: Date; beforeId?: string; limit?: number; timeZone?: string };

async function getQaRunPage(f: QaFilters, opts: QaRunPageOptions): Promise<QaRunPage> {
  const limit = Math.min(opts.limit ?? QA_RUNS_PAGE_SIZE, QA_RUNS_PAGE_SIZE);
  const { before, beforeId } = opts;
  const match = runMatch(f);
  const end = before && before < f.to ? before : f.to;
  const runsAt = (startedAt: Date, count: number, belowId?: string) =>
    QaRun.find({ ...match, startedAt, ...(belowId ? { _id: { $lt: belowId } } : {}) })
      .sort({ _id: -1 })
      .limit(count)
      .lean<LeanRun[]>();

  // A paired cursor still has rows at its exact timestamp. The ordinary range scan uses the
  // product/startedAt index and only reads older timestamps.
  const cursorRows =
    before && beforeId && before >= f.from && before < f.to ? await runsAt(before, limit + 1, beforeId) : [];
  const earlierRows =
    cursorRows.length > limit
      ? []
      : await QaRun.find({ ...match, startedAt: { $gte: f.from, $lt: end } })
          .sort({ startedAt: -1 })
          .limit(limit + 1 - cursorRows.length)
          .lean<LeanRun[]>();
  const rows = [...cursorRows, ...earlierRows];
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  if (rows.length <= limit || !last) return { runs: page.map(toSummary) };

  const nextBefore = last.startedAt.toISOString();
  const boundary = last.startedAt.getTime();
  if (rows[limit].startedAt.getTime() !== boundary) return { runs: page.map(toSummary), nextBefore };
  if (cursorRows.length > limit) return { runs: page.map(toSummary), nextBefore, nextBeforeId: String(last._id) };

  // Only sort the exact boundary timestamp by id when the lookahead row shares it.
  const boundaryStart = page.findIndex(run => run.startedAt.getTime() === boundary);
  const boundarySlots = limit - boundaryStart;
  const tied = await runsAt(last.startedAt, boundarySlots + 1);
  const ordered = [...page.slice(0, boundaryStart), ...tied.slice(0, boundarySlots)];
  return {
    runs: ordered.map(toSummary),
    // Keep the timestamp cursor usable even if some tied rows disappeared during the two reads.
    nextBefore,
    ...(tied.length > boundarySlots ? { nextBeforeId: String(tied[boundarySlots - 1]._id) } : {}),
  };
}

/** Runs in the filter's date range, newest first, plus whole-range totals on the first page. */
export async function listQaRuns(f: QaFilters, opts: QaRunPageOptions = {}): Promise<QaRunPage> {
  const [page, dayTotals] = await Promise.all([
    getQaRunPage(f, opts),
    opts.before ? undefined : getQaDayTotals(f, opts.timeZone ?? 'UTC'),
  ]);
  return { ...page, ...(dayTotals ? { dayTotals } : {}) };
}

/** Run and failing-run counts per day and suite over the whole filter range, grouped in `timeZone` (IANA). */
export async function getQaDayTotals(f: QaFilters, timeZone: string): Promise<QaDayTotal[]> {
  const grouped = await QaRun.aggregate<{ _id: { day: string; suite: string }; runs: number; failed: number }>([
    { $match: { ...runMatch(f), startedAt: { $gte: f.from, $lt: f.to } } },
    {
      $group: {
        _id: {
          day: { $dateToString: { format: '%Y-%m-%d', date: '$startedAt', timezone: timeZone } },
          suite: '$suite',
        },
        runs: { $sum: 1 },
        // Same rule as isFailingRun in app/components/QaStatus/runGroups.ts; keep the two in sync.
        failed: {
          $sum: { $cond: [{ $or: [{ $gt: ['$counts.failed', 0] }, { $eq: ['$status', 'failed'] }] }, 1, 0] },
        },
      },
    },
  ]);
  const days = new Map<string, QaDayTotal>();
  for (const g of grouped) {
    let day = days.get(g._id.day);
    if (!day) {
      day = { day: g._id.day, runs: 0, failed: 0, suites: [] };
      days.set(g._id.day, day);
    }
    day.runs += g.runs;
    day.failed += g.failed;
    day.suites.push({ suite: g._id.suite, runs: g.runs, failed: g.failed });
  }
  for (const day of days.values()) day.suites.sort((a, b) => a.suite.localeCompare(b.suite));
  return [...days.values()].sort((a, b) => b.day.localeCompare(a.day));
}

async function mediaView(
  kind: QaArtifactKind,
  key: string,
  expired: boolean,
  storage: QaMediaStorage
): Promise<QaMediaView> {
  if (expired) return { kind, state: 'expired' };
  // Lifecycle deletion timing is not exact; HEAD before handing out a URL that would 404.
  if (!(await storage.exists(key))) return { kind, state: 'unavailable' };
  return { kind, state: 'ok', url: await storage.signedGetUrl(key) };
}

type PreviousRun = { id: string; startedAt: Date; tests: Pick<IQaTestResult, 'testKey' | 'title' | 'status'>[] };

/**
 * Newest earlier run of the same state with test rows. Skips imports, infra-errors, and any run with
 * notStarted rows: an aborted run, even one with failures, stores never-run tests as notStarted, which
 * would hide a passed -> failed change. A qualifying run with no rows (pruned or never stored) is
 * stepped over, up to PREVIOUS_RUN_CANDIDATES.
 */
async function findPreviousRun(run: LeanRun): Promise<PreviousRun | null> {
  const candidates = await QaRun.find({
    ...stateKeyFilter(run),
    source: { $ne: 'slack-backfill' },
    status: { $ne: 'infra-error' },
    'counts.ran': { $gt: 0 },
    'counts.notStarted': { $not: { $gt: 0 } },
    startedAt: { $lt: run.startedAt },
  })
    .sort({ startedAt: -1 })
    .limit(PREVIOUS_RUN_CANDIDATES)
    .select('startedAt')
    .lean<{ _id: unknown; startedAt: Date }[]>();
  for (const candidate of candidates) {
    const id = String(candidate._id);
    const tests = await QaTestResult.find({ runId: id }).select('testKey title status').lean<PreviousRun['tests']>();
    if (tests.length > 0) return { id, startedAt: candidate.startedAt, tests };
  }
  return null;
}

/**
 * Same-state runs in the 7 days before `run`, so `run` is never its own baseline. Zero-duration,
 * infra-error and other aborted (notStarted) runs carry no signal: an aborted run is short and would
 * drag the median down.
 */
function findBaselineRuns(run: LeanRun) {
  return QaRun.find({
    ...stateKeyFilter(run),
    startedAt: { $gte: new Date(run.startedAt.getTime() - BASELINE_DAYS * DAY_MS), $lt: run.startedAt },
    durationMs: { $gt: 0 },
    status: { $ne: 'infra-error' },
    'counts.ran': { $gt: 0 },
    'counts.notStarted': { $not: { $gt: 0 } },
  })
    .sort({ startedAt: -1 })
    .limit(BASELINE_MAX_RUNS)
    .select('durationMs')
    .lean<{ _id: unknown; durationMs: number }[]>();
}

/** One aggregation over { runId, testKey }; passed results only, since a failure's duration includes its timeouts. */
async function testMedians(runIds: string[], testKeys: string[]): Promise<Map<string, number>> {
  if (runIds.length === 0 || testKeys.length === 0) return new Map();
  const grouped = await QaTestResult.aggregate<{ _id: string; durations: number[] }>([
    { $match: { runId: { $in: runIds }, testKey: { $in: testKeys }, status: 'passed', durationMs: { $gt: 0 } } },
    { $group: { _id: '$testKey', durations: { $push: '$durationMs' } } },
  ]);
  const medians = new Map<string, number>();
  for (const g of grouped) {
    const m = median(g.durations);
    if (m !== null) medians.set(g._id, m);
  }
  return medians;
}

export async function getQaRunDetail(id: string, deps: QaRunDetailDeps): Promise<QaRunDetail | null> {
  const run = await QaRun.findById(id).lean<LeanRun>();
  if (!run) return null;
  const runId = String(run._id);
  const expired = (deps.now ?? new Date()).getTime() - run.startedAt.getTime() > QA_MEDIA_RETENTION_DAYS * DAY_MS;
  // Imports hold counts only: no tests to diff or time.
  const imported = run.source === 'slack-backfill';
  // A run where nothing ran has no rows to compare; diffing it would list every earlier test as removed.
  const diffable = !imported && run.counts.ran > 0;

  const [results, baseline, previous] = await Promise.all([
    QaTestResult.find({ runId }).sort({ _id: 1 }).lean<IQaTestResult[]>(),
    findBaselineRuns(run),
    diffable ? findPreviousRun(run) : null,
  ]);

  const views = await Promise.all(
    results
      .filter(t => t.status === 'failed' || t.status === 'flaky')
      .map(async (t): Promise<QaTestView> => ({
        testKey: t.testKey,
        title: t.title,
        status: t.status,
        durationMs: t.durationMs,
        retries: t.retries,
        ...(t.error ? { error: t.error } : {}),
        media: await Promise.all((t.artifacts ?? []).map(a => mediaView(a.kind, a.key, expired, deps.storage))),
      }))
  );

  const slowestKeys = imported
    ? []
    : results
        .filter(t => t.durationMs > 0)
        .sort((a, b) => b.durationMs - a.durationMs)
        .slice(0, QA_TEST_MEDIAN_LIMIT)
        .map(t => t.testKey);
  const medians = await testMedians(
    baseline.map(r => String(r._id)),
    slowestKeys
  );
  const tests = results.map((t): QaTestView => {
    const medianMs = medians.get(t.testKey);
    return {
      testKey: t.testKey,
      title: t.title,
      status: t.status,
      durationMs: t.durationMs,
      retries: t.retries,
      media: [],
      ...(medianMs !== undefined ? { medianMs } : {}),
    };
  });

  let report: QaRunDetail['report'] = { state: 'none' };
  if (run.reportPrefix) {
    if (expired) report = { state: 'expired' };
    else if (!(await deps.storage.exists(`${run.reportPrefix}index.html`))) report = { state: 'unavailable' };
    else {
      // Token in the path, not the query, so the report's relative asset URLs inherit it.
      const token = encodeURIComponent(deps.signReportToken(runId));
      report = { state: 'ok', url: `/api/admin/qa/report/${runId}/${token}/index.html` };
    }
  }

  return {
    run: { ...toSummary(run), suiteSummary: run.suiteSummary ?? [], metrics: run.metrics ?? [] },
    medianDurationMs: median(baseline.map(r => r.durationMs)),
    tests,
    diff:
      previous && results.length > 0
        ? {
            previousRunId: previous.id,
            previousStartedAt: previous.startedAt.toISOString(),
            ...diffTests(results, previous.tests),
          }
        : null,
    failedTests: views.filter(v => v.status === 'failed'),
    flakyTests: views.filter(v => v.status === 'flaky'),
    report,
  };
}

export async function getQaTestHistory(testKey: string): Promise<QaTestHistory | null> {
  const results = await QaTestResult.find({ testKey }).sort({ _id: -1 }).limit(HISTORY_LIMIT).lean<IQaTestResult[]>();
  const first = results[0];
  if (!first) return null;
  const runs = await QaRun.find({ _id: { $in: results.map(r => r.runId) } }).lean<LeanRun[]>();
  const byId = new Map(runs.map(r => [String(r._id), r]));
  const rows = results.flatMap((r): QaTestHistoryRow[] => {
    const run = byId.get(r.runId);
    if (!run) return [];
    return [
      {
        runId: r.runId,
        status: r.status,
        startedAt: run.startedAt.toISOString(),
        product: run.product,
        ...(run.tenant ? { tenant: run.tenant } : {}),
        suite: run.suite,
        env: run.env,
        branch: run.branch,
        durationMs: r.durationMs,
        ...(r.error ? { error: r.error } : {}),
      },
    ];
  });
  return { testKey, title: first.title, flake: computeFlakeRate(results.map(r => r.status)), rows };
}
