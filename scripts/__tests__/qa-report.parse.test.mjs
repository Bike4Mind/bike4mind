import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize } from '../e2e-outcome.mjs';
import {
  capTests,
  cleanError,
  creditsMetrics,
  CREDITS_THRESHOLD,
  ERROR_MAX_CHARS,
  applyLatencyGate,
  latencyGateTest,
  latencyGateTests,
  latencyMetric,
  latencyMetrics,
  mergeParsed,
  parseResults,
  suiteDisplayName,
} from '../qa-report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = () => JSON.parse(fs.readFileSync(path.join(here, 'fixtures/pw-results.json'), 'utf8'));

describe('parseResults', () => {
  it('counts skipped tests as skipped, not as passed or ran', () => {
    expect(parseResults(fixture()).counts).toEqual({
      passed: 2,
      failed: 1,
      skipped: 1,
      notStarted: 1,
      ran: 3,
      total: 5,
    });
  });

  it('counts like the Slack summary in e2e-outcome.mjs', () => {
    const counts = parseResults(fixture()).counts;
    const slack = summarize(fixture(), { execution: 'failure' });
    expect(counts).toMatchObject({
      passed: slack.passed,
      failed: slack.failed,
      skipped: slack.skipped,
      notStarted: slack.not_started,
      total: slack.total,
    });
  });

  it('builds the suite summary the Slack post shows', () => {
    expect(parseResults(fixture()).suiteSummary).toEqual([
      { name: 'Notebook', passed: 2, ran: 3, notRun: 0, skipped: 1 },
      { name: 'Data Lake', passed: 0, ran: 0, notRun: 1, skipped: 0 },
    ]);
  });

  it('counts a failed setup test as failed but not as ran', () => {
    const report = fixture();
    const setup = report.suites[0].specs[0];
    setup.ok = false;
    setup.tests[0].status = 'unexpected';
    setup.tests[0].results[0].status = 'failed';
    expect(parseResults(report).counts).toEqual({
      passed: 2,
      failed: 2,
      skipped: 1,
      notStarted: 1,
      ran: 3,
      total: 6,
    });
  });

  it('counts a test skipped after a serial failure as not started', () => {
    const report = fixture();
    report.suites[1].suites[0].specs[3].tests[0].expectedStatus = 'passed';
    const p = parseResults(report);
    expect(p.counts).toMatchObject({ skipped: 0, notStarted: 2 });
    expect(p.tests[4].status).toBe('notStarted');
  });

  it('maps statuses and keys, setup tests included', () => {
    expect(parseResults(fixture()).tests.map(t => [t.testKey, t.status, t.retries])).toEqual([
      ['core.setup.ts > create admin', 'passed', 0],
      ['notebook.spec.ts > Notebook > creates', 'passed', 0],
      ['notebook.spec.ts > Notebook > saves', 'failed', 2],
      ['notebook.spec.ts > Notebook > renames', 'flaky', 1],
      ['notebook.spec.ts > Notebook > archives', 'skipped', 0],
      ['data-lake.spec.ts > imports', 'notStarted', 0],
    ]);
  });

  it('keeps screenshot, video and trace attachments for failed tests only', () => {
    const tests = parseResults(fixture()).tests;
    expect(tests[2].attachments.map(a => a.name)).toEqual(['screenshot', 'video', 'trace']);
    expect(tests.filter(t => t.attachments.length > 0)).toHaveLength(1);
  });

  it('takes the trace from an earlier attempt when the last one has none', () => {
    const report = fixture();
    const results = report.suites[1].suites[0].specs[1].tests[0].results;
    const trace = results[2].attachments.find(a => a.name === 'trace');
    results[2].attachments = results[2].attachments.filter(a => a !== trace);
    results[1].attachments = [trace];
    const failed = parseResults(report).tests[2];
    expect(failed.attachments.map(a => a.name)).toEqual(['screenshot', 'video', 'trace']);
    expect(failed.attachments[2].path).toBe('__ATTACH__/trace.zip');
  });

  it('uses the last failing attempt for the error, and the first failure for flaky', () => {
    const tests = parseResults(fixture()).tests;
    expect(tests[2].error).toBe('expect(locator).toBeVisible() failed');
    expect(tests[3].error).toBe('flaked once');
    expect(tests[1].error).toBeUndefined();
  });

  it('reads start time and duration', () => {
    const p = parseResults(fixture());
    expect(new Date(p.startMs).toISOString()).toBe('2026-09-28T09:00:00.000Z');
    expect(p.endMs - p.startMs).toBe(252000);
  });

  it('leaves timing unknown when the report has no parseable start time', () => {
    for (const stats of [undefined, { duration: 252000 }, { startTime: 'not a date', duration: 252000 }]) {
      const p = parseResults({ ...fixture(), stats });
      expect(p.startMs).toBeUndefined();
      expect(p.endMs).toBeUndefined();
    }
  });

  it('returns zero counts for an empty report', () => {
    expect(parseResults({}).counts).toEqual({ passed: 0, failed: 0, skipped: 0, notStarted: 0, ran: 0, total: 0 });
  });
});

describe('suiteDisplayName', () => {
  it('matches the jq title-casing', () => {
    expect(suiteDisplayName('data-lake.spec.ts')).toBe('Data Lake');
    expect(suiteDisplayName('e2e/ai-latency_short.spec.ts')).toBe('Ai Latency Short');
  });
});

describe('cleanError', () => {
  it('strips ANSI and truncates errors to 4000 chars', () => {
    const msg = cleanError({ errors: [{ message: `\u001b[31m${'x'.repeat(5000)}\u001b[39m` }] });
    expect(msg).not.toContain('\u001b');
    expect(msg).toHaveLength(ERROR_MAX_CHARS);
    expect(msg.endsWith('...')).toBe(true);
  });
  it('falls back to result.error', () => {
    expect(cleanError({ error: { message: 'boom' } })).toBe('boom');
  });
});

describe('capTests', () => {
  it('caps tests at 2000 keeping every non-passed test', () => {
    const tests = [
      ...Array.from({ length: 2500 }, (_, i) => ({ testKey: `p${i}`, status: 'passed' })),
      { testKey: 'f', status: 'failed' },
      { testKey: 'n', status: 'notStarted' },
    ];
    const capped = capTests(tests);
    expect(capped).toHaveLength(2000);
    expect(capped.map(t => t.testKey)).toEqual(expect.arrayContaining(['f', 'n']));
  });
});

describe('mergeParsed', () => {
  it('prefixes labels and sums counts', () => {
    const merged = mergeParsed([
      parseResults(fixture(), { label: 'cell-a' }),
      parseResults(fixture(), { label: 'cell-b' }),
    ]);
    expect(merged.counts).toEqual({ passed: 4, failed: 2, skipped: 2, notStarted: 2, ran: 6, total: 10 });
    expect(merged.tests[0].testKey).toBe('cell-a::core.setup.ts > create admin');
    expect(merged.suiteSummary[2].name).toBe('cell-b Notebook');
  });

  it('spans only the parts with a start time', () => {
    const late = fixture();
    late.stats = { startTime: '2026-09-28T09:10:00.000Z', duration: 60000 };
    const untimed = { ...fixture(), stats: { duration: 999999 } };
    const merged = mergeParsed([parseResults(fixture()), parseResults(untimed), parseResults(late)]);
    expect(new Date(merged.startMs).toISOString()).toBe('2026-09-28T09:00:00.000Z');
    expect(new Date(merged.endMs).toISOString()).toBe('2026-09-28T09:11:00.000Z');
    expect(merged.counts.total).toBe(15);
  });

  it('leaves timing unknown when no part has a start time', () => {
    const merged = mergeParsed([parseResults({ ...fixture(), stats: {} }), parseResults({})]);
    expect(merged.startMs).toBeUndefined();
    expect(merged.endMs).toBeUndefined();
  });
});

describe('metric adapters', () => {
  it('maps credits.json and drops missing values', () => {
    expect(
      creditsMetrics([
        { model: 'model-x', avgCredits: 12.5, avgDuration: null, successRate: '2/2' },
        { model: 'model-y', avgCredits: null, avgDuration: null, successRate: '0/2' },
      ])
    ).toEqual([{ kind: 'credits', model: 'model-x', value: 12.5, unit: 'credits', threshold: 75 }]);
  });

  it('keeps the credits threshold in step with its two mirrors', () => {
    const slack = fs.readFileSync(path.join(here, '../../apps/client/e2e/helpers/slack.ts'), 'utf8');
    expect(slack).toMatch(new RegExp(`CREDITS_THRESHOLD\\s*=\\s*${CREDITS_THRESHOLD}\\b`));
    // The workflow copy is the one that renders the check or cross in the Slack post.
    const workflow = fs.readFileSync(path.join(here, '../../.github/workflows/e2e-run.yml'), 'utf8');
    expect(workflow).toMatch(new RegExp(`^\\s*CREDITS_THRESHOLD=${CREDITS_THRESHOLD}\\b`, 'm'));
  });

  it('maps a latency results file and treats 0 as no data', () => {
    expect(
      latencyMetric('/x/ai-latency-short-answers-results.json', {
        model: 'model-x',
        thresholdSec: 5,
        averageResponseTimeSec: 3.2,
      })
    ).toEqual({
      kind: 'latency',
      model: 'model-x',
      label: 'ai-latency-short-answers',
      value: 3.2,
      unit: 's',
      threshold: 5,
    });
    expect(
      latencyMetric('/x/a-results.json', { model: 'model-x', thresholdSec: 5, averageResponseTimeSec: 0 })
    ).toBeNull();
  });
});

describe('latency gate', () => {
  const file = '/x/ai-latency-short-answers-results.json';

  it('fails a cell over its threshold and passes one under it', () => {
    expect(latencyGateTest(file, { model: 'model-x', thresholdSec: 5, averageResponseTimeSec: 7.25 })).toMatchObject({
      testKey: 'latency-gate::ai-latency-short-answers [model-x]',
      status: 'failed',
      error: 'avg 7.25s, threshold 5s',
    });
    const within = latencyGateTest(file, { model: 'model-x', thresholdSec: 5, averageResponseTimeSec: 5 });
    expect(within).toMatchObject({ testKey: 'latency-gate::ai-latency-short-answers [model-x]', status: 'passed' });
    expect(within).not.toHaveProperty('error');
  });

  it('fails an under-threshold cell that abandoned a gated prompt', () => {
    const results = [{ incomplete: true }, { incomplete: true, measuresDeliverable: true }, {}];
    expect(
      latencyGateTest(file, { model: 'model-x', thresholdSec: 5, averageResponseTimeSec: 2, results })?.error
    ).toBe('avg 2.00s, threshold 5s, 1 prompt(s) never finished');
  });

  it('reads the median when the file carries one, and names it in the error', () => {
    const json = { model: 'model-x', thresholdSec: 5, medianResponseTimeSec: 6.5, averageResponseTimeSec: 40 };
    expect(latencyGateTest(file, json)?.error).toBe('median 6.50s, threshold 5s');
    expect(latencyMetric(file, json)?.value).toBe(6.5);
    expect(latencyGateTest(file, { ...json, medianResponseTimeSec: 4 })?.status).toBe('passed');
  });

  it('does not fail on an abandoned attempt that a retry superseded', () => {
    const results = [
      { id: 'a', incomplete: true, retried: true },
      { id: 'a', attempt: 1 },
    ];
    expect(
      latencyGateTest(file, { model: 'model-x', thresholdSec: 5, medianResponseTimeSec: 2, results })?.status
    ).toBe('passed');
  });

  it('treats no data as no verdict and a missing threshold as a breach, like the Aggregate step', () => {
    expect(latencyGateTest(file, { model: 'model-x', thresholdSec: 5, averageResponseTimeSec: 0 })).toBeNull();
    expect(latencyGateTest(file, { model: 'model-x', averageResponseTimeSec: 3 })?.error).toBe(
      'avg 3.00s, no threshold declared'
    );
  });

  const counts = () => ({ passed: 2, failed: 0, skipped: 0, notStarted: 0, ran: 2, total: 2 });
  const over = latencyGateTest(file, { model: 'model-x', thresholdSec: 5, averageResponseTimeSec: 9 });
  const under = latencyGateTest(file, { model: 'model-y', thresholdSec: 5, averageResponseTimeSec: 1 });

  it('posts within-budget cells as passed beside the breached ones, so their history is not all failures', () => {
    const parsed = { tests: [], counts: counts() };
    applyLatencyGate(parsed, [over, under], true);
    expect(parsed.tests.map(t => t.status)).toEqual(['failed', 'passed']);
    expect(parsed.counts).toMatchObject({ passed: 3, failed: 1, ran: 4, total: 4 });
  });

  it('falls back to one gate test when the workflow reports a breach no cell explains', () => {
    const parsed = { tests: [], counts: counts() };
    applyLatencyGate(parsed, [under], true);
    expect(parsed.tests.map(t => [t.testKey, t.status])).toEqual([
      ['latency-gate', 'failed'],
      ['latency-gate::ai-latency-short-answers [model-y]', 'passed'],
    ]);
    expect(parsed.counts).toMatchObject({ passed: 3, failed: 1, ran: 4, total: 4 });
  });

  it('lets a no-breach verdict win over a cell the per-cell rule would fail', () => {
    const parsed = { tests: [], counts: counts() };
    applyLatencyGate(parsed, [over, under], false);
    expect(parsed.tests.map(t => t.status)).toEqual(['passed']);
    expect(parsed.counts).toMatchObject({ passed: 3, failed: 0, ran: 3, total: 3 });
  });

  it('adds no passed gate test to a run Playwright never reported on', () => {
    const empty = () => ({ tests: [], counts: { ...counts(), passed: 0, ran: 0, total: 0 } });
    const clean = empty();
    applyLatencyGate(clean, [under], false);
    expect(clean.tests).toEqual([]);
    expect(clean.counts.ran).toBe(0);

    const breached = empty();
    applyLatencyGate(breached, [over, under], true);
    expect(breached.tests.map(t => t.status)).toEqual(['failed']);
    expect(breached.tests.map(t => t.testKey)).toEqual([over.testKey]);
    expect(breached.counts).toMatchObject({ failed: 1, ran: 1 });
  });
});

describe('per-prompt latency results', () => {
  const file = '/x/ai-latency-doc-prompts-results.json';
  const prompt = (over = {}) => ({
    aiModel: 'model-x',
    promptName: 'Prompt A',
    thresholdSec: 120,
    actualResponseLatency: '51.67 secs.',
    totalEndToEnd: '51.67 secs.',
    exceedsThreshold: false,
    ...over,
  });

  it('maps each prompt to its own latency metric', () => {
    expect(
      latencyMetrics(file, [prompt(), prompt({ promptName: 'Prompt B', actualResponseLatency: '8 secs.' })])
    ).toEqual([
      {
        kind: 'latency',
        model: 'model-x',
        label: 'ai-latency-doc-prompts: Prompt A',
        value: 51.67,
        unit: 's',
        threshold: 120,
      },
      {
        kind: 'latency',
        model: 'model-x',
        label: 'ai-latency-doc-prompts: Prompt B',
        value: 8,
        unit: 's',
        threshold: 120,
      },
    ]);
  });

  it('skips prompts with no latency and list entries of any other shape', () => {
    expect(latencyMetrics(file, [prompt({ actualResponseLatency: '0.00 secs.' }), { model: 'model-x' }, null])).toEqual(
      []
    );
    expect(latencyGateTests(file, [{ model: 'model-x', averageResponseTimeSec: 9 }])).toEqual([]);
    expect(latencyMetrics(file, [prompt({ aiModel: '' })])).toEqual([]);
    expect(latencyGateTests(file, [prompt({ aiModel: '' })])).toEqual([]);
  });

  it('caps a long prompt label at the ingest schema limit', () => {
    const [metric] = latencyMetrics(file, [prompt({ promptName: 'P'.repeat(300) })]);
    expect(metric.label).toHaveLength(200);
    expect(metric.label.startsWith('ai-latency-doc-prompts: PPP')).toBe(true);
  });

  it('passes a prompt within budget and fails one over it or with no measurement', () => {
    const tests = latencyGateTests(file, [
      prompt(),
      prompt({ promptName: 'Prompt B', actualResponseLatency: '130.5 secs.', exceedsThreshold: true }),
      prompt({ promptName: 'Prompt C', actualResponseLatency: '0.00 secs.', totalEndToEnd: '0.00 secs.' }),
    ]);
    expect(tests.map(t => [t.testKey, t.status, t.error])).toEqual([
      ['latency-gate::ai-latency-doc-prompts: Prompt A [model-x]', 'passed', undefined],
      ['latency-gate::ai-latency-doc-prompts: Prompt B [model-x]', 'failed', '130.50s, threshold 120s'],
      [
        'latency-gate::ai-latency-doc-prompts: Prompt C [model-x]',
        'failed',
        'no measurement; the prompt crashed or timed out',
      ],
    ]);
  });

  it('names the check that tripped a breach', () => {
    const over = (promptName, fields) =>
      prompt({ promptName, exceedsThreshold: true, initialResponseThresholdSec: 15, ...fields });
    const tests = latencyGateTests(file, [
      over('Initial', {
        rapidResponseDetected: true,
        initialResponseLatency: '22.10 secs.',
        actualResponseLatency: '40.00 secs.',
        totalEndToEnd: '40.00 secs.',
      }),
      over('Initial ignored', {
        rapidResponseDetected: false,
        initialResponseLatency: '22.10 secs.',
        actualResponseLatency: '130.00 secs.',
        totalEndToEnd: '130.00 secs.',
      }),
      over('End-to-end', { actualResponseLatency: '110.00 secs.', totalEndToEnd: '125.00 secs.' }),
      over('Both', {
        rapidResponseDetected: true,
        initialResponseLatency: '16.00 secs.',
        actualResponseLatency: '121.00 secs.',
        totalEndToEnd: '121.00 secs.',
      }),
      over('Unexplained', { actualResponseLatency: '40.00 secs.', totalEndToEnd: '40.00 secs.' }),
    ]);
    expect(tests.map(t => t.error)).toEqual([
      'initial response 22.10s, threshold 15s',
      '130.00s, threshold 120s',
      'end-to-end 125.00s, threshold 120s',
      'initial response 16.00s, threshold 15s; 121.00s, threshold 120s',
      '40.00s, threshold 120s',
    ]);
  });

  it('leaves a single-cell summary file exactly as latencyMetric and latencyGateTest read it', () => {
    const json = { model: 'model-x', thresholdSec: 5, medianResponseTimeSec: 6.5 };
    expect(latencyMetrics(file, json)).toEqual([latencyMetric(file, json)]);
    expect(latencyGateTests(file, json)).toEqual([latencyGateTest(file, json)]);
    expect(latencyMetrics(file, { ...json, medianResponseTimeSec: 0 })).toEqual([]);
    expect(latencyGateTests(file, { ...json, medianResponseTimeSec: 0 })).toEqual([]);
  });
});
