import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
// Not exported from the package dist; deep-import the source.
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import { QaRun, QaTestResult } from '@bike4mind/database';
import type { QaRunInput } from '@bike4mind/common';
import { ingestRun } from './ingestRun';
import {
  getQaDayTotals,
  getQaFacets,
  getQaOverview,
  getQaRunDetail,
  getQaSummary,
  getQaTestHistory,
  listQaRuns,
  QA_SERIES_MAX_RUNS,
  QA_TEST_MEDIAN_LIMIT,
} from './reads';
import { failedTest, makeIngest, passedTest, TEST_A, TEST_B } from './testFixtures';
import type { QaMediaStorage } from './storage';

// Boots a real mongod, so the file runs on the shared real-Mongo budget (see MONGO_TEST_TIMEOUT_MS).
vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await createMongoServer();
  await mongoose.connect(mongod.getUri());
  await Promise.all([QaRun.syncIndexes(), QaTestResult.syncIndexes()]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
afterEach(async () => {
  await Promise.all([QaRun.deleteMany({}), QaTestResult.deleteMany({})]);
});

const NOW = new Date('2026-09-28T12:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const ZERO_RAN = { passed: 0, failed: 0, skipped: 0, notStarted: 2, ran: 0, total: 0 };
const FILTERS = { product: 'product-a', branch: 'main', from: new Date(hoursAgo(24 * 7)), to: NOW };
let seq = 0;

/** One run of TEST_A + TEST_B; `failing` lists the keys that fail. */
async function seed(o: Partial<QaRunInput> & { failing?: string[]; hours: number }) {
  const { failing = [], hours, ...rest } = o;
  seq += 1;
  const failed = failing.length;
  return ingestRun(
    makeIngest({
      externalRunId: `${seq}-1`,
      ciRunUrl: `https://github.com/example/repo/actions/runs/${seq}`,
      startedAt: hoursAgo(hours),
      counts: { passed: 2 - failed, failed, skipped: 0, notStarted: 0, ran: 2, total: 2 },
      tests: [TEST_A, TEST_B].map(k => (failing.includes(k) ? failedTest(k) : passedTest(k))),
      ...rest,
    })
  );
}

const storage: QaMediaStorage = {
  exists: async key => !key.includes('gone'),
  signedGetUrl: async key => `https://s3.example/${key}`,
};

const CREDITS = { kind: 'credits' as const, model: 'model-a', value: 12, unit: 'credits' };
const LATENCY = { kind: 'latency' as const, model: 'model-a', value: 20, unit: 's', threshold: 60 };

describe('getQaFacets', () => {
  it('lists products, and tenants/envs/branches/triggers/metric kinds for the chosen product', async () => {
    await seed({ hours: 1, tenant: 'tenant-a', trigger: 'Run via Schedule' });
    await seed({ hours: 1, env: 'production', branch: 'feat-x' });
    await seed({ hours: 1, product: 'product-b', env: 'dev', trigger: 'Run via Dispatch', metrics: [CREDITS] });
    await seed({ hours: 2, metrics: [LATENCY] });
    expect(await getQaFacets('product-a')).toEqual({
      products: ['product-a', 'product-b'],
      tenants: ['tenant-a'],
      envs: ['production', 'staging'],
      branches: ['feat-x', 'main'],
      triggers: ['Run via Deployer', 'Run via Schedule'],
      metricKinds: ['latency'],
    });
    expect((await getQaFacets('product-b')).metricKinds).toEqual(['credits']);
  });
});

describe('getQaOverview', () => {
  it('builds one tile per suite/env/tenant from the latest run, with the failing streak', async () => {
    await seed({ hours: 30 });
    await seed({ hours: 20, failing: [TEST_B] });
    await seed({ hours: 10, failing: [TEST_B] });
    await seed({ hours: 5, env: 'production' });
    const { tiles } = await getQaOverview(FILTERS);
    expect(tiles.map(t => [t.suite, t.env, t.status, t.nonPassingRuns, t.failedCount])).toEqual([
      ['Core', 'production', 'passed', 0, 0],
      ['Core', 'staging', 'failed', 2, 1],
    ]);
    expect(tiles[1].failingSince).toBe(hoursAgo(20));
  });

  it('counts the failing streak over runs with the chosen trigger only', async () => {
    await seed({ hours: 30, trigger: 'Run via Dispatch' });
    await seed({ hours: 20, trigger: 'Run via Schedule', failing: [TEST_B] });
    await seed({ hours: 10, trigger: 'Run via Dispatch', failing: [TEST_B] });
    const [all] = (await getQaOverview(FILTERS)).tiles;
    expect([all.nonPassingRuns, all.failingSince]).toEqual([2, hoursAgo(20)]);
    const [dispatch] = (await getQaOverview({ ...FILTERS, trigger: 'Run via Dispatch' })).tiles;
    expect([dispatch.nonPassingRuns, dispatch.failingSince]).toEqual([1, hoursAgo(10)]);
  });

  it('applies tenant and env filters', async () => {
    await seed({ hours: 2, tenant: 'tenant-a' });
    await seed({ hours: 2 });
    const { tiles } = await getQaOverview({ ...FILTERS, tenant: 'tenant-a' });
    expect(tiles).toHaveLength(1);
    expect(tiles[0].tenant).toBe('tenant-a');
  });

  it('charts runs inside the range, oldest first, with a null pass rate when nothing ran', async () => {
    await seed({ hours: 24 * 8 });
    await seed({ hours: 48, failing: [TEST_B] });
    await seed({ hours: 24, counts: { passed: 0, failed: 0, skipped: 0, notStarted: 2, ran: 0, total: 0 }, tests: [] });
    const { series } = await getQaOverview(FILTERS);
    expect(series.map(p => [p.startedAt, p.passRate, p.status])).toEqual([
      [hoursAgo(48), 0.5, 'failed'],
      [hoursAgo(24), null, 'infra-error'],
    ]);
  });

  it('lists flaky tests but not always-failing ones', async () => {
    await seed({ hours: 40, failing: [TEST_A, TEST_B] });
    await seed({ hours: 30, failing: [TEST_A] });
    await seed({ hours: 20, failing: [TEST_A] });
    await seed({ hours: 10, failing: [TEST_A] });
    const { flaky } = await getQaOverview(FILTERS);
    expect(flaky).toEqual([
      { testKey: TEST_B, title: 'Notebook > saves', failures: 1, total: 4, rate: 0.25, lastStatus: 'passed' },
    ]);
  });

  it('lists a test that needed a retry on every run', async () => {
    const flakyA = { ...passedTest(TEST_A), status: 'flaky' as const, retries: 1 };
    for (const hours of [30, 20, 10]) await seed({ hours, tests: [flakyA, passedTest(TEST_B)] });
    const { flaky } = await getQaOverview(FILTERS);
    expect(flaky).toEqual([
      { testKey: TEST_A, title: 'Notebook > creates', failures: 3, total: 3, rate: 1, lastStatus: 'flaky' },
    ]);
  });

  it('keeps the newest runs when the range holds more than the series cap', async () => {
    const { tests: _tests, ...base } = makeIngest();
    const newest = new Date(hoursAgo(1)).getTime();
    await QaRun.insertMany(
      Array.from({ length: QA_SERIES_MAX_RUNS + 1 }, (_, i) => ({
        ...base,
        externalRunId: `cap-${i}`,
        startedAt: new Date(newest - i * 60_000),
        status: 'passed',
      }))
    );
    const { series } = await getQaOverview(FILTERS);
    expect(series).toHaveLength(QA_SERIES_MAX_RUNS);
    // Oldest first, and the one dropped is the oldest run.
    expect(series[series.length - 1].startedAt).toBe(new Date(newest).toISOString());
    expect(series[0].startedAt).toBe(new Date(newest - (QA_SERIES_MAX_RUNS - 1) * 60_000).toISOString());
  });
});

describe('getQaSummary', () => {
  const SUMMARY_FILTERS = { branch: 'main', from: new Date(hoursAgo(24 * 7)), to: NOW };

  it('summarizes the 201st product while keeping the display facets capped at 200', async () => {
    const { tests: _tests, ...base } = makeIngest();
    const productIds = Array.from({ length: 201 }, (_, index) => `product-${String(index).padStart(3, '0')}`);
    await QaRun.insertMany(
      productIds.map((product, index) => ({
        ...base,
        product,
        externalRunId: `summary-products-${index}`,
        startedAt: new Date(hoursAgo(1)),
        trigger: 'Run via Schedule',
        status: 'passed',
        metrics: [],
      }))
    );
    const facets = await getQaFacets('product-000');
    expect(facets.products).toEqual(productIds.slice(0, 200));
    const summary = await getQaSummary(SUMMARY_FILTERS);
    expect(summary.products).toHaveLength(201);
    expect(summary.products.map(product => product.product)).toEqual(productIds);
    expect(summary.products[200]).toMatchObject({
      product: 'product-200',
      e2e: { runs: 1, cleanRuns: 1, passed: 2, tests: 2 },
      latency: null,
    });
    expect(summary.truncated).toBe(false);
  });

  it('recognizes the 201st lifetime latency suite outside the selected branch, env and dates', async () => {
    const { tests: _tests, ...base } = makeIngest();
    const metric = { kind: 'latency' as const, model: 'model-a', value: 5, unit: 's', threshold: 10 };
    await QaRun.insertMany(
      Array.from({ length: 201 }, (_, index) => ({
        ...base,
        product: 'latency-product',
        suite: `suite-${String(index).padStart(3, '0')}`,
        env: 'production',
        branch: 'pr-9',
        externalRunId: `historical-latency-${index}`,
        startedAt: new Date(hoursAgo(24 * 30)),
        trigger: 'Run via Dispatch',
        status: 'passed',
        metrics: [metric],
      }))
    );
    await seed({
      product: 'latency-product',
      suite: 'suite-200',
      env: 'staging',
      branch: 'main',
      hours: 3,
      trigger: 'Run via Schedule',
      failing: [TEST_A, TEST_B],
      metrics: [],
    });
    const summary = await getQaSummary({ ...SUMMARY_FILTERS, env: 'staging' });
    expect(summary.products).toHaveLength(1);
    expect(summary.products[0].e2e).toBeNull();
    expect(summary.products[0].latency).toEqual({
      runs: 1,
      passedRuns: 0,
      checks: 2,
      checksWithinLimit: 0,
      checkRate: 0,
    });
    expect(summary.truncated).toBe(false);
  });

  it('covers every product and suite in range on the branch and env, scheduled runs only', async () => {
    const scheduled = 'Run via Schedule';
    await seed({ hours: 2, suite: 'Full', trigger: scheduled, failing: [TEST_B] });
    await seed({ hours: 3, suite: 'Full', trigger: 'schedule' });
    await seed({ hours: 4, suite: 'Full', trigger: 'Run via Dispatch' });
    await seed({ hours: 4, suite: 'Core', trigger: 'Run via Deployer' });
    await seed({ hours: 5, product: 'product-b', trigger: scheduled });
    await seed({ hours: 6, branch: 'pr-1', trigger: scheduled });
    await seed({ hours: 7, env: 'production', trigger: scheduled });
    await seed({ hours: 24 * 8, trigger: scheduled });
    const summary = await getQaSummary(SUMMARY_FILTERS);
    expect(summary.truncated).toBe(false);
    expect(summary.from).toBe(hoursAgo(24 * 7));
    expect(summary.to).toBe(NOW.toISOString());
    expect(summary.products.map(p => [p.product, p.e2e?.runs, p.e2e?.cleanRuns])).toEqual([
      ['product-a', 3, 2],
      ['product-b', 1, 1],
    ]);
    const staging = await getQaSummary({ ...SUMMARY_FILTERS, env: 'staging' });
    expect(staging.products[0].e2e?.runs).toBe(2);
  });

  it('counts a crashed latency run as latency when the suite posted latency results outside the range', async () => {
    const scheduled = 'Run via Schedule';
    const metric = { kind: 'latency' as const, model: 'model-a', value: 5, unit: 's', threshold: 10 };
    await seed({ hours: 24 * 30, suite: 'AI Latency', trigger: 'Run via Dispatch', branch: 'pr-9', metrics: [metric] });
    await seed({ hours: 2, suite: 'Full', trigger: scheduled });
    await seed({ hours: 3, suite: 'AI Latency', trigger: scheduled, failing: [TEST_A, TEST_B], metrics: [] });
    const [p] = (await getQaSummary(SUMMARY_FILTERS)).products;
    expect(p.e2e).toMatchObject({ runs: 1, cleanRuns: 1 });
    expect(p.latency).toMatchObject({ runs: 1, passedRuns: 0, checksWithinLimit: 0, checkRate: 0 });
  });
});

describe('listQaRuns', () => {
  it('pages newest first with a before cursor', async () => {
    await seed({ hours: 3 });
    await seed({ hours: 2 });
    await seed({ hours: 1 });
    const first = await listQaRuns(FILTERS, { limit: 2 });
    expect(first.runs.map(r => r.startedAt)).toEqual([hoursAgo(1), hoursAgo(2)]);
    expect(first.nextBefore).toBe(hoursAgo(2));
    expect(first.nextBeforeId).toBeUndefined();
    const second = await listQaRuns(FILTERS, { limit: 2, before: new Date(first.nextBefore as string) });
    expect(second.runs.map(r => r.startedAt)).toEqual([hoursAgo(3)]);
    expect(second.nextBefore).toBeUndefined();
  });

  it('pages through tied timestamps and then continues to older runs without repeats', async () => {
    const { runId: newest } = await seed({ hours: 1 });
    const tied = [];
    for (let i = 0; i < 4; i++) tied.push((await seed({ hours: 2 })).runId);
    tied.sort().reverse();
    const { runId: older } = await seed({ hours: 3 });
    const { runId: oldest } = await seed({ hours: 4 });

    const first = await listQaRuns(FILTERS, { limit: 2 });
    expect(first.runs.map(r => r.id)).toEqual([newest, tied[0]]);
    expect(first.dayTotals?.[0]?.runs).toBe(7);
    expect(first.nextBefore).toBe(hoursAgo(2));
    expect(first.nextBeforeId).toBe(tied[0]);

    const second = await listQaRuns(FILTERS, { limit: 2, before: new Date(hoursAgo(2)), beforeId: first.nextBeforeId });
    expect(second.runs.map(r => r.id)).toEqual(tied.slice(1, 3));
    expect(second.nextBefore).toBe(hoursAgo(2));
    expect(second.nextBeforeId).toBe(tied[2]);
    expect(second.dayTotals).toBeUndefined();

    const third = await listQaRuns(FILTERS, { limit: 2, before: new Date(hoursAgo(2)), beforeId: second.nextBeforeId });
    expect(third.runs.map(r => r.id)).toEqual([tied[3], older]);
    expect(third.nextBefore).toBe(hoursAgo(3));
    expect(third.nextBeforeId).toBeUndefined();

    const last = await listQaRuns(FILTERS, { limit: 2, before: new Date(hoursAgo(3)) });
    expect(last.runs.map(r => r.id)).toEqual([oldest]);
    expect(last.nextBefore).toBeUndefined();
  });

  it('keeps a paired cursor outside the requested range from including out-of-range runs', async () => {
    const { runId: boundary } = await seed({ hours: 1 });
    const { runId: within } = await seed({ hours: 2 });
    const { runId: outside } = await seed({ hours: 3 });
    const filters = { ...FILTERS, from: new Date(hoursAgo(2)), to: new Date(hoursAgo(1)) };

    const atEnd = await listQaRuns(filters, { before: filters.to, beforeId: boundary });
    expect(atEnd.runs.map(r => r.id)).toEqual([within]);
    expect(atEnd.dayTotals).toBeUndefined();
    const beforeStart = await listQaRuns(filters, { before: new Date(hoursAgo(3)), beforeId: outside });
    expect(beforeStart.runs).toEqual([]);
  });

  it('lists only runs inside the date range', async () => {
    await seed({ hours: 24 * 8 });
    await seed({ hours: 30 });
    await seed({ hours: 2 });
    const { runs } = await listQaRuns({ ...FILTERS, from: new Date(hoursAgo(48)), to: new Date(hoursAgo(12)) });
    expect(runs.map(r => r.startedAt)).toEqual([hoursAgo(30)]);
  });

  it('lists only runs with the chosen trigger', async () => {
    await seed({ hours: 1, trigger: 'Run via Dispatch' });
    await seed({ hours: 2, trigger: 'Run via Schedule' });
    const { runs } = await listQaRuns({ ...FILTERS, trigger: 'Run via Schedule' });
    expect(runs.map(r => [r.startedAt, r.trigger])).toEqual([[hoursAgo(2), 'Run via Schedule']]);
  });

  it('carries whole-range day totals on the first page only', async () => {
    await seed({ hours: 3, failing: [TEST_A] });
    await seed({ hours: 2 });
    await seed({ hours: 1 });
    const first = await listQaRuns(FILTERS, { limit: 1, timeZone: 'UTC' });
    expect(first.runs).toHaveLength(1);
    expect(first.dayTotals).toEqual([
      { day: '2026-09-28', runs: 3, failed: 1, suites: [{ suite: 'Core', runs: 3, failed: 1 }] },
    ]);
    const second = await listQaRuns(FILTERS, { limit: 1, before: new Date(first.nextBefore as string) });
    expect(second.dayTotals).toBeUndefined();
  });
});

describe('getQaDayTotals', () => {
  it('groups by day in the given zone, per suite, under the list filters', async () => {
    // NOW is 12:00 UTC on Sep 28, so 13h ago is 23:00 UTC on Sep 27 but 19:00 on Sep 27 in New York,
    // and 11h ago is 01:00 UTC Sep 28 but 21:00 Sep 27 in New York.
    await seed({ hours: 13, suite: 'Core' });
    await seed({ hours: 11, suite: 'Core', failing: [TEST_B] });
    await seed({ hours: 1, suite: 'Smoke' });
    // A failed status with no failed tests still counts, as in isFailingRun.
    const { runId } = await seed({ hours: 1, suite: 'Smoke' });
    await QaRun.updateOne({ _id: runId }, { $set: { status: 'failed' } });
    await seed({ hours: 1, suite: 'Smoke', trigger: 'Run via Dispatch' });
    await seed({ hours: 1, suite: 'Smoke', env: 'production' });
    await seed({ hours: 24 * 8, suite: 'Core' });

    const filters = { ...FILTERS, env: 'staging', trigger: 'Run via Deployer' };
    expect(await getQaDayTotals(filters, 'UTC')).toEqual([
      {
        day: '2026-09-28',
        runs: 3,
        failed: 2,
        suites: [
          { suite: 'Core', runs: 1, failed: 1 },
          { suite: 'Smoke', runs: 2, failed: 1 },
        ],
      },
      { day: '2026-09-27', runs: 1, failed: 0, suites: [{ suite: 'Core', runs: 1, failed: 0 }] },
    ]);
    expect(await getQaDayTotals(filters, 'America/New_York')).toEqual([
      { day: '2026-09-28', runs: 2, failed: 1, suites: [{ suite: 'Smoke', runs: 2, failed: 1 }] },
      { day: '2026-09-27', runs: 2, failed: 1, suites: [{ suite: 'Core', runs: 2, failed: 1 }] },
    ]);
  });
});

describe('getQaRunDetail', () => {
  const withMedia = (run: number) =>
    failedTest(TEST_B, {
      artifacts: [
        { kind: 'screenshot', key: `product-a/${run}-1/media/test-1/shot.png`, bytes: 9 },
        { kind: 'video', key: `product-a/${run}-1/media/test-1/gone.webm`, bytes: 9 },
      ],
    });
  const deps = { storage, signReportToken: (id: string) => `tok-${id}`, now: NOW };

  it('signs present media, flags missing media, and links the report', async () => {
    const run = seq + 1;
    const { runId } = await seed({
      hours: 1,
      failing: [TEST_B],
      tests: [passedTest(TEST_A), withMedia(run)],
      reportPrefix: `product-a/${run}-1/report/`,
    });
    const detail = await getQaRunDetail(runId, deps);
    expect(detail?.failedTests[0].media).toEqual([
      { kind: 'screenshot', state: 'ok', url: `https://s3.example/product-a/${run}-1/media/test-1/shot.png` },
      { kind: 'video', state: 'unavailable' },
    ]);
    expect(detail?.report).toEqual({ state: 'ok', url: `/api/admin/qa/report/${runId}/tok-${runId}/index.html` });
  });

  it('marks media and report expired past the retention window without touching storage', async () => {
    const run = seq + 1;
    const { runId } = await seed({
      hours: 24 * 31,
      failing: [TEST_B],
      tests: [passedTest(TEST_A), withMedia(run)],
      reportPrefix: `product-a/${run}-1/report/`,
    });
    const throwing: QaMediaStorage = {
      exists: async () => {
        throw new Error('storage must not be called');
      },
      signedGetUrl: async () => '',
    };
    const detail = await getQaRunDetail(runId, { ...deps, storage: throwing });
    expect(detail?.failedTests[0].media.map(m => m.state)).toEqual(['expired', 'expired']);
    expect(detail?.report.state).toBe('expired');
  });

  it('returns every test without error bodies or media, which stay on the failed list', async () => {
    const run = seq + 1;
    const { runId } = await seed({
      hours: 1,
      failing: [TEST_B],
      tests: [{ ...passedTest(TEST_A), durationMs: 2500 }, withMedia(run)],
    });
    const detail = await getQaRunDetail(runId, deps);
    expect(detail?.tests.map(t => [t.testKey, t.status, t.durationMs, t.retries, t.media])).toEqual([
      [TEST_A, 'passed', 2500, 0, []],
      [TEST_B, 'failed', 1000, 2, []],
    ]);
    expect(detail?.tests.some(t => 'error' in t)).toBe(false);
    expect(detail?.failedTests).toHaveLength(1);
    expect(detail?.failedTests[0].error).toBeDefined();
    expect(detail?.failedTests[0].media).toHaveLength(2);
  });

  describe('diff against the previous run', () => {
    const GONE = 'notebook.spec.ts > Notebook > gone';
    const NEW = 'notebook.spec.ts > Notebook > new';

    it('fills newly failing, recovered, added and removed against the newest earlier run', async () => {
      await seed({ hours: 30, tests: [passedTest(TEST_A), passedTest(TEST_B)] });
      const previous = await seed({
        hours: 10,
        failing: [TEST_B],
        tests: [passedTest(TEST_A), failedTest(TEST_B), passedTest(GONE)],
      });
      const current = await seed({
        hours: 1,
        failing: [TEST_A],
        tests: [failedTest(TEST_A), passedTest(TEST_B), passedTest(NEW)],
      });
      const diff = (await getQaRunDetail(current.runId, deps))?.diff;
      expect(diff).toEqual({
        previousRunId: previous.runId,
        previousStartedAt: hoursAgo(10),
        newlyFailing: [{ testKey: TEST_A, title: 'Notebook > creates' }],
        recovered: [{ testKey: TEST_B, title: 'Notebook > saves' }],
        added: [{ testKey: NEW, title: 'Notebook > new' }],
        removed: [{ testKey: GONE, title: 'Notebook > gone' }],
      });
    });

    it('is null for the first run of a state, and ignores other states and later runs', async () => {
      const first = await seed({ hours: 10 });
      await seed({ hours: 20, env: 'production' });
      await seed({ hours: 20, tenant: 'tenant-a' });
      await seed({ hours: 5 });
      expect((await getQaRunDetail(first.runId, deps))?.diff).toBeNull();
    });

    it('skips imported runs and runs where nothing ran, and is null when only those precede', async () => {
      const imported = { source: 'slack-backfill' as const, tests: [] };
      const nothingRan = { counts: { passed: 0, failed: 0, skipped: 0, notStarted: 2, ran: 0, total: 0 }, tests: [] };
      const onlyImported = await seed({ hours: 10, ...imported });
      expect((await getQaRunDetail(onlyImported.runId, deps))?.diff).toBeNull();

      const ci = await seed({ hours: 30, failing: [TEST_B] });
      await seed({ hours: 20, ...imported });
      await seed({ hours: 15, ...nothingRan });
      const current = await seed({ hours: 12 });
      const diff = (await getQaRunDetail(current.runId, deps))?.diff;
      expect(diff?.previousRunId).toBe(ci.runId);
      expect(diff?.recovered.map(t => t.testKey)).toEqual([TEST_B]);
    });

    it('is null when nothing ran or the run has no test rows, instead of listing every earlier test as removed', async () => {
      await seed({ hours: 30 });
      const envDown = await seed({ hours: 10, counts: ZERO_RAN, tests: [] });
      const noRows = await seed({ hours: 5, tests: [] });
      const envDownWithRows = await seed({
        hours: 8,
        counts: ZERO_RAN,
        tests: [
          { ...passedTest(TEST_A), status: 'notStarted' as const },
          { ...passedTest(TEST_B), status: 'notStarted' as const },
        ],
      });
      expect((await getQaRunDetail(envDown.runId, deps))?.diff).toBeNull();
      expect((await getQaRunDetail(envDownWithRows.runId, deps))?.diff).toBeNull();
      expect((await getQaRunDetail(noRows.runId, deps))?.diff).toBeNull();
    });

    it('skips an infra-error run that ran some tests, so a partial run cannot hide passed -> failed', async () => {
      const ci = await seed({ hours: 30 });
      await seed({
        hours: 15,
        counts: { passed: 1, failed: 0, skipped: 0, notStarted: 1, ran: 1, total: 2 },
        tests: [passedTest(TEST_A), { ...passedTest(TEST_B), status: 'notStarted' as const }],
      });
      const current = await seed({ hours: 1, failing: [TEST_B] });
      const detail = await getQaRunDetail(current.runId, deps);
      expect(detail?.diff?.previousRunId).toBe(ci.runId);
      expect(detail?.diff?.newlyFailing.map(t => t.testKey)).toEqual([TEST_B]);
    });

    it('skips an aborted run with failures, so its notStarted rows cannot hide passed -> failed', async () => {
      const ci = await seed({ hours: 30 });
      await seed({
        hours: 15,
        failing: [TEST_A],
        counts: { passed: 0, failed: 1, skipped: 0, notStarted: 1, ran: 1, total: 2 },
        tests: [failedTest(TEST_A), { ...passedTest(TEST_B), status: 'notStarted' as const }],
      });
      const current = await seed({ hours: 1, failing: [TEST_B] });
      const diff = (await getQaRunDetail(current.runId, deps))?.diff;
      expect(diff?.previousRunId).toBe(ci.runId);
      expect(diff?.newlyFailing.map(t => t.testKey)).toEqual([TEST_B]);
    });

    it('steps over up to four rowless earlier runs to reach one with rows', async () => {
      const withRows = await seed({ hours: 40, failing: [TEST_B] });
      for (const hours of [35, 30, 25, 20]) await seed({ hours, tests: [] });
      const current = await seed({ hours: 1 });
      const diff = (await getQaRunDetail(current.runId, deps))?.diff;
      expect(diff?.previousRunId).toBe(withRows.runId);
      expect(diff?.recovered.map(t => t.testKey)).toEqual([TEST_B]);
    });

    it('stops looking after five rowless earlier runs', async () => {
      await seed({ hours: 40 });
      for (const hours of [30, 25, 20, 15, 10]) await seed({ hours, tests: [] });
      const current = await seed({ hours: 1 });
      expect((await getQaRunDetail(current.runId, deps))?.diff).toBeNull();
    });

    it('is null for an imported run, which also gets no tests or per-test medians', async () => {
      await seed({ hours: 10 });
      const imported = await seed({ hours: 1, source: 'slack-backfill', tests: [] });
      const detail = await getQaRunDetail(imported.runId, deps);
      expect(detail?.diff).toBeNull();
      expect(detail?.tests).toEqual([]);
    });
  });

  describe('duration baseline', () => {
    it('is the median of the same state in the 7 days before the run, skipping zero durations', async () => {
      await seed({ hours: 30, durationMs: 100_000 });
      await seed({ hours: 20, durationMs: 200_000 });
      await seed({ hours: 15, durationMs: 0 });
      await seed({ hours: 24 * 8, durationMs: 900_000 });
      await seed({ hours: 12, durationMs: 900_000, env: 'production' });
      await seed({ hours: 0.5, durationMs: 5_000_000 });
      const current = await seed({ hours: 1, durationMs: 999_999 });
      expect((await getQaRunDetail(current.runId, deps))?.medianDurationMs).toBe(150_000);
    });

    it('excludes infra-error runs, which are aborted early and would drag the median down', async () => {
      await seed({ hours: 30, durationMs: 100_000 });
      await seed({ hours: 20, durationMs: 200_000 });
      await seed({
        hours: 15,
        durationMs: 5_000,
        counts: { passed: 1, failed: 0, skipped: 0, notStarted: 1, ran: 1, total: 2 },
        tests: [passedTest(TEST_A), { ...passedTest(TEST_B), status: 'notStarted' as const }],
      });
      await seed({ hours: 14, durationMs: 3_000, counts: ZERO_RAN, tests: [] });
      await seed({
        hours: 13,
        durationMs: 4_000,
        failing: [TEST_A],
        counts: { passed: 0, failed: 1, skipped: 0, notStarted: 1, ran: 1, total: 2 },
        tests: [failedTest(TEST_A), { ...passedTest(TEST_B), status: 'notStarted' as const }],
      });
      const current = await seed({ hours: 1 });
      expect((await getQaRunDetail(current.runId, deps))?.medianDurationMs).toBe(150_000);
    });

    it('averages the middle two of an even count and is null with no baseline', async () => {
      await seed({ hours: 30, durationMs: 100_000 });
      await seed({ hours: 20, durationMs: 101_000 });
      const current = await seed({ hours: 1 });
      const first = await seed({ hours: 24 * 9, env: 'staging-2' });
      expect((await getQaRunDetail(current.runId, deps))?.medianDurationMs).toBe(100_500);
      expect((await getQaRunDetail(first.runId, deps))?.medianDurationMs).toBeNull();
    });

    it('gives the slowest tests a median over passed, non-zero results of earlier runs', async () => {
      const timed = (key: string, durationMs: number, status: 'passed' | 'failed' = 'passed') => ({
        ...(status === 'failed' ? failedTest(key) : passedTest(key)),
        durationMs,
      });
      await seed({ hours: 30, tests: [timed(TEST_A, 1000), timed(TEST_B, 400)] });
      await seed({ hours: 20, tests: [timed(TEST_A, 3000), timed(TEST_B, 0)] });
      await seed({ hours: 15, failing: [TEST_A], tests: [timed(TEST_A, 60_000, 'failed'), passedTest(TEST_B)] });
      await seed({ hours: 12, env: 'production', tests: [timed(TEST_A, 90_000)] });
      const current = await seed({ hours: 1, tests: [timed(TEST_A, 5000), timed(TEST_B, 500)] });
      const detail = await getQaRunDetail(current.runId, deps);
      expect(detail?.tests.map(t => [t.testKey, t.medianMs])).toEqual([
        [TEST_A, 2000],
        [TEST_B, 700],
      ]);
    });

    it('computes per-test medians only for the slowest tests of the run', async () => {
      const bulk = (durationMs: (i: number) => number) =>
        Array.from({ length: QA_TEST_MEDIAN_LIMIT + 2 }, (_, i) => ({
          ...passedTest(`bulk.spec.ts > Bulk > t${i}`),
          durationMs: durationMs(i),
        }));
      await seed({ hours: 20, tests: bulk(() => 500) });
      const current = await seed({ hours: 1, tests: bulk(i => 1000 + i) });
      const detail = await getQaRunDetail(current.runId, deps);
      const withMedian = detail?.tests.filter(t => t.medianMs !== undefined) ?? [];
      expect(withMedian).toHaveLength(QA_TEST_MEDIAN_LIMIT);
      expect(detail?.tests.filter(t => t.medianMs === undefined).map(t => t.title)).toEqual(['Bulk > t0', 'Bulk > t1']);
    });
  });

  it('returns null for an unknown run', async () => {
    expect(await getQaRunDetail(new mongoose.Types.ObjectId().toHexString(), deps)).toBeNull();
  });
});

describe('getQaTestHistory', () => {
  it('returns newest-first results with the flake rate', async () => {
    await seed({ hours: 3, failing: [TEST_B] });
    await seed({ hours: 2 });
    await seed({ hours: 1 });
    const history = await getQaTestHistory(TEST_B);
    expect(history?.rows.map(r => [r.startedAt, r.status])).toEqual([
      [hoursAgo(1), 'passed'],
      [hoursAgo(2), 'passed'],
      [hoursAgo(3), 'failed'],
    ]);
    expect(history?.flake).toEqual({ failures: 1, total: 3, rate: 1 / 3 });
  });
  it('returns null for an unknown test', async () => {
    expect(await getQaTestHistory('nope')).toBeNull();
  });
});
