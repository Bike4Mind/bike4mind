import { describe, expect, it, vi } from 'vitest';
import type { BobRun } from '@shared/bob';
import { BobApiError } from '../../bob/BobApiClient';
import {
  BOB_TOOLS,
  bobSleep,
  bobCompareSitesTool,
  bobReadSiteTool,
  bobRecheckTool,
  bobRunsLeftTool,
  getBobReportTool,
  getBobComparisonTool,
  listBobReportsTool,
} from './bobTools';
import { toolsForRequest } from './registry';
import type { BobContext, ToolContext } from './types';

const RUN_ID = '0b9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';

const run = (over: Partial<BobRun> = {}): BobRun => ({
  runId: RUN_ID,
  url: 'https://acme.io',
  status: 'reading',
  progress: { done: 1, total: 5 },
  createdAt: '2026-12-17T00:00:00.000Z',
  appPath: `/bob/run/${RUN_ID}`,
  publishedPath: null,
  ...over,
});

function harness(client: Record<string, unknown>) {
  const progress = vi.fn();
  const bob: BobContext = {
    client: client as unknown as BobContext['client'],
    baseUrl: 'https://b4m.example.com/',
    payer: async () => ({ organization_id: null }),
    sleep: async () => undefined,
  };
  const context = {
    roots: [],
    signal: new AbortController().signal,
    bob,
    report: { progress },
  } as unknown as ToolContext;
  return { context, progress };
}

describe('bob_read_site', () => {
  it('starts a read, polls to settle and returns the report with its link', async () => {
    const startRun = vi.fn().mockResolvedValue(undefined);
    const getRun = vi
      .fn()
      .mockResolvedValueOnce(run())
      .mockResolvedValue(run({ status: 'ok', reportMarkdown: '# Report body' }));
    const { context, progress } = harness({ startRun, getRun });
    const text = await bobReadSiteTool.run({ url: 'acme.io' }, context);
    expect(startRun.mock.calls[0][0]).toMatchObject({ url: 'acme.io', organizationId: null });
    expect(text).toContain('# Report body');
    expect(text).toContain(`https://b4m.example.com/bob/run/${RUN_ID}`);
    expect(progress).toHaveBeenCalledWith('Bob is reading acme.io (1 of 5)');
  });

  it("throws Bob's refusal", async () => {
    const startRun = vi.fn().mockRejectedValue(new BobApiError('refused', 'You have used your 10 runs today.'));
    const { context } = harness({ startRun });
    await expect(bobReadSiteTool.run({ url: 'acme.io' }, context)).rejects.toThrow('10 runs today');
  });

  it("reports a failed read in Bob's words", async () => {
    const { context } = harness({
      startRun: vi.fn().mockResolvedValue(undefined),
      getRun: vi.fn().mockResolvedValue(run({ status: 'failed', error: 'site blocked us' })),
    });
    await expect(bobReadSiteTool.run({ url: 'acme.io' }, context)).rejects.toThrow('site blocked us');
  });

  it('reports an unavailable server as a failure', async () => {
    const { context } = harness({
      startRun: vi.fn().mockRejectedValue(new BobApiError('unavailable', 'Bob is not available on this server.', 404)),
    });
    await expect(bobReadSiteTool.run({ url: 'acme.io' }, context)).rejects.toThrow('not available');
  });

  it('stops polling on a permanent failure and names the run', async () => {
    const { context } = harness({
      startRun: vi.fn().mockResolvedValue(undefined),
      getRun: vi.fn().mockRejectedValue(new BobApiError('signed-out', 'You are signed out.', 401)),
    });
    await expect(bobReadSiteTool.run({ url: 'acme.io' }, context)).rejects.toThrow(/signed out.*may still complete/);
  });

  it('returns the run id when the wait budget runs out', async () => {
    const getRun = vi.fn().mockResolvedValue(run());
    const { context } = harness({ startRun: vi.fn().mockResolvedValue(undefined), getRun });
    const text = await bobReadSiteTool.run({ url: 'acme.io', waitSeconds: 0 }, context);
    expect(text).toContain('"status": "reading"');
    expect(text).toContain('get_bob_report');
    expect(getRun).toHaveBeenCalledTimes(1);
  });

  it('asks before running, keyed on the site', async () => {
    const prompt = await bobReadSiteTool.approval!({ url: 'acme.io' }, harness({}).context);
    expect(prompt.detail).toContain('acme.io');
    expect(prompt.detail).toContain('credits');
    expect(prompt.key).toBe('bob_read_site:acme.io');
    expect(prompt).toMatchObject({ irreversible: true, effects: ['irreversible'] });
  });

  it('refuses without a Bob context', async () => {
    const context = { roots: [], signal: new AbortController().signal } as ToolContext;
    await expect(bobReadSiteTool.run({ url: 'acme.io' }, context)).rejects.toThrow('signed-in');
  });
});

describe('bob_compare_sites', () => {
  const comparison = (status: 'reading' | 'ok' | 'failed', extra = {}) => ({
    comparisonId: 'c1',
    status,
    you: run({ status: status === 'reading' ? 'reading' : 'ok', reportMarkdown: 'YOU REPORT' }),
    them: run({
      url: 'https://them.io',
      status: status === 'reading' ? 'reading' : 'ok',
      reportMarkdown: 'THEM REPORT',
    }),
    summaryMarkdown: 'SUMMARY',
    appPath: '/bob?compare=c1',
    ...extra,
  });

  it('returns the summary, and the side reports only on request', async () => {
    const startComparison = vi.fn().mockResolvedValue(undefined);
    const getComparison = vi.fn().mockResolvedValue(comparison('ok'));
    const { context } = harness({ startComparison, getComparison });
    const plain = await bobCompareSitesTool.run({ yourUrl: 'a.io', theirUrl: 'b.io' }, context);
    expect(plain).toContain('SUMMARY');
    expect(plain).not.toContain('YOU REPORT');
    const full = await bobCompareSitesTool.run({ yourUrl: 'a.io', theirUrl: 'b.io', includeReports: true }, context);
    expect(full).toContain('YOU REPORT');
    expect(full).toContain('THEM REPORT');
    expect(startComparison.mock.calls[0][0]).toMatchObject({ organizationId: null });
  });

  it('waits for the write-up after both site reads settle', async () => {
    const startComparison = vi.fn().mockResolvedValue(undefined);
    const getComparison = vi
      .fn()
      .mockResolvedValueOnce(comparison('ok', { summaryMarkdown: null }))
      .mockResolvedValueOnce(comparison('ok'));
    const { context, progress } = harness({ startComparison, getComparison });
    const result = await bobCompareSitesTool.run({ yourUrl: 'a.io', theirUrl: 'b.io' }, context);
    expect(result).toContain('SUMMARY');
    expect(getComparison).toHaveBeenCalledTimes(2);
    expect(progress).toHaveBeenCalledWith('Bob is writing up the comparison');
  });

  it('retries visibility lag after an accepted comparison without restarting it', async () => {
    const startComparison = vi.fn().mockResolvedValue(undefined);
    const getComparison = vi
      .fn()
      .mockRejectedValueOnce(new BobApiError('failed', 'Comparison not found.', 404))
      .mockResolvedValueOnce(comparison('ok'));
    const { context } = harness({ startComparison, getComparison });
    const result = await bobCompareSitesTool.run({ yourUrl: 'a.io', theirUrl: 'b.io' }, context);
    expect(result).toContain('SUMMARY');
    expect(startComparison).toHaveBeenCalledTimes(1);
    expect(getComparison).toHaveBeenCalledTimes(2);
  });

  it('returns an accepted comparison ID immediately when its wait budget is zero', async () => {
    const startComparison = vi.fn().mockResolvedValue(undefined);
    const getComparison = vi.fn().mockRejectedValue(new BobApiError('failed', 'Comparison not found.', 404));
    const { context } = harness({ startComparison, getComparison });
    const result = await bobCompareSitesTool.run({ yourUrl: 'a.io', theirUrl: 'b.io', waitSeconds: 0 }, context);
    expect(result).toContain(startComparison.mock.calls[0][0].comparisonId);
    expect(result).toContain('get_bob_comparison');
    expect(getComparison).toHaveBeenCalledTimes(1);
  });

  it('keeps a missing resumed comparison terminal', async () => {
    const getComparison = vi.fn().mockRejectedValue(new BobApiError('failed', 'Comparison not found.', 404));
    const { context } = harness({ getComparison });
    await expect(getBobComparisonTool.run({ comparisonId: RUN_ID }, context)).rejects.toThrow('Comparison not found.');
    expect(getComparison).toHaveBeenCalledTimes(1);
  });

  it.each([
    [new BobApiError('failed', 'Comparison not found.', 404), 4],
    [new BobApiError('signed-out', 'You are signed out.', 401), 1],
    [new BobApiError('unavailable', 'Bob is not available on this server.', 404), 1],
  ] as const)('bounds visibility retries and preserves other permanent errors (%s)', async (error, calls) => {
    const startComparison = vi.fn().mockResolvedValue(undefined);
    const getComparison = vi.fn().mockRejectedValue(error);
    const { context } = harness({ startComparison, getComparison });
    await expect(bobCompareSitesTool.run({ yourUrl: 'a.io', theirUrl: 'b.io' }, context)).rejects.toThrow(
      error.message
    );
    expect(getComparison).toHaveBeenCalledTimes(calls);
    expect(startComparison).toHaveBeenCalledTimes(1);
  });

  it("refuses in Bob's words and fails when neither side reads", async () => {
    const refused = harness({
      startComparison: vi.fn().mockRejectedValue(new BobApiError('refused', 'Not enough credits.')),
    });
    await expect(bobCompareSitesTool.run({ yourUrl: 'a.io', theirUrl: 'b.io' }, refused.context)).rejects.toThrow(
      'Not enough credits'
    );
    const failed = harness({
      startComparison: vi.fn().mockResolvedValue(undefined),
      getComparison: vi.fn().mockResolvedValue(comparison('failed', { you: null, them: null })),
    });
    await expect(bobCompareSitesTool.run({ yourUrl: 'a.io', theirUrl: 'b.io' }, failed.context)).rejects.toThrow(
      'could not read either site'
    );
  });

  it('returns the comparison id when the wait budget runs out', async () => {
    const { context } = harness({
      startComparison: vi.fn().mockResolvedValue(undefined),
      getComparison: vi.fn().mockResolvedValue(comparison('ok', { summaryMarkdown: null })),
    });
    const text = await bobCompareSitesTool.run({ yourUrl: 'a.io', theirUrl: 'b.io', waitSeconds: 0 }, context);
    expect(text).toContain('get_bob_comparison');
    expect(text).toContain('"comparisonId": "c1"');
    expect(text).toContain('still preparing the comparison');
  });

  it('asks before running', async () => {
    const prompt = await bobCompareSitesTool.approval!({ yourUrl: 'a.io', theirUrl: 'b.io' }, harness({}).context);
    expect(prompt.detail).toContain('a.io');
    expect(prompt.detail).toContain('b.io');
    expect(prompt).toMatchObject({ irreversible: true, effects: ['irreversible'] });
  });
});

describe('the unattended Bob tools', () => {
  it('declare no approval', () => {
    expect(bobRecheckTool.approval).toBeUndefined();
    expect(getBobReportTool.approval).toBeUndefined();
    expect(listBobReportsTool.approval).toBeUndefined();
    expect(bobRunsLeftTool.approval).toBeUndefined();
  });

  it('recheck returns the new reading and surfaces a refusal', async () => {
    const getRun = vi.fn().mockResolvedValue(run());
    const ok = harness({ getRun, recheck: vi.fn().mockResolvedValue({ result: 'fixed' }) });
    expect(await bobRecheckTool.run({ runId: RUN_ID, checkId: 'k1' }, ok.context)).toContain('fixed');
    const limited = harness({
      getRun,
      recheck: vi.fn().mockRejectedValue(new BobApiError('failed', 'Slow down', 429, 5000)),
    });
    await expect(bobRecheckTool.run({ runId: RUN_ID, checkId: 'k1' }, limited.context)).rejects.toThrow('Slow down');
    await expect(bobRecheckTool.run({ runId: 'nope', checkId: 'k1' }, ok.context)).rejects.toThrow('UUID');
  });

  it('validates the check id before reading the run', async () => {
    const getRun = vi.fn();
    const recheck = vi.fn();
    const { context } = harness({ getRun, recheck });

    await expect(bobRecheckTool.run({ runId: RUN_ID }, context)).rejects.toThrow('checkId');
    expect(getRun).not.toHaveBeenCalled();
    expect(recheck).not.toHaveBeenCalled();
  });

  it('recheck refuses a signed-in run without re-reading it', async () => {
    const recheck = vi.fn();
    const { context } = harness({ getRun: vi.fn().mockResolvedValue(run({ signedIn: true })), recheck });
    await expect(bobRecheckTool.run({ runId: RUN_ID, checkId: 'k1' }, context)).rejects.toThrow('run signed in');
    expect(recheck).not.toHaveBeenCalled();
  });

  it('get_bob_report returns the report, and an unavailable server fails', async () => {
    const ok = harness({ getRun: vi.fn().mockResolvedValue(run({ status: 'ok', reportMarkdown: 'BODY' })) });
    expect(await getBobReportTool.run({ runId: RUN_ID }, ok.context)).toContain('BODY');
    const gone = harness({
      getRun: vi.fn().mockRejectedValue(new BobApiError('unavailable', 'Bob is not available on this server.', 404)),
    });
    await expect(getBobReportTool.run({ runId: RUN_ID }, gone.context)).rejects.toThrow('not available');
  });

  it('get_bob_report reports whether the run was signed in', async () => {
    const plain = harness({ getRun: vi.fn().mockResolvedValue(run({ status: 'ok', reportMarkdown: 'BODY' })) });
    expect(await getBobReportTool.run({ runId: RUN_ID }, plain.context)).toContain('"signedIn": false');
    const signed = harness({
      getRun: vi.fn().mockResolvedValue(run({ status: 'ok', reportMarkdown: 'BODY', signedIn: true })),
    });
    expect(await getBobReportTool.run({ runId: RUN_ID }, signed.context)).toContain('"signedIn": true');
  });

  it('list_bob_reports links each row and clamps the limit', async () => {
    const listRecent = vi.fn().mockResolvedValue([
      { kind: 'run', runId: RUN_ID, url: 'https://acme.io' },
      { kind: 'comparison', comparisonId: 'c1', you: 'a.io', them: 'b.io' },
    ]);
    const { context } = harness({ listRecent });
    const text = await listBobReportsTool.run({ limit: 500 }, context);
    expect(listRecent).toHaveBeenCalledWith(100);
    expect(text).toContain(`https://b4m.example.com/bob?run=${RUN_ID}`);
    expect(text).toContain('https://b4m.example.com/bob?compare=c1');
  });

  it('bob_runs_left reads the quota for the billed account', async () => {
    const getQuota = vi.fn().mockResolvedValue({ limit: 10, left: 7, nextSlotAt: null });
    const { context } = harness({ getQuota });
    expect(await bobRunsLeftTool.run({}, context)).toContain('"left": 7');
    expect(getQuota).toHaveBeenCalledWith(null);
  });
});

describe('bobSleep', () => {
  it('rejects at once for a signal already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    await expect(bobSleep(10_000, controller.signal)).rejects.toThrow('stopped');
  });

  it('rejects when aborted mid-wait', async () => {
    const controller = new AbortController();
    const pending = bobSleep(10_000, controller.signal);
    controller.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
  });

  it('resolves after the delay and leaves no abort listener behind', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await bobSleep(1, controller.signal);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});

describe('toolsForRequest with bob', () => {
  const names = (bob: boolean) =>
    toolsForRequest({ roots: [], media: false, host: false, bob }).map(entry => entry.toolSchema.name);

  it('offers exactly the Bob tools when Bob is available, and none otherwise', () => {
    expect(names(true)).toEqual(expect.arrayContaining(BOB_TOOLS.map(tool => tool.schema.name)));
    expect(names(false).some(name => name.includes('bob'))).toBe(false);
  });
});
