import { describe, expect, it } from 'vitest';
import { bobCompareJob, bobRunJob } from '../../jobs/bob';
import { parseJob } from '../../jobs/registry';
import { StopRefusedError } from '../../jobs/types';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';
import type { ToolContext } from '../../context';
import { DEFAULT_TOOLSETS, OPT_IN_TOOLSETS, parseToolsets } from '../../toolsets';
import type { OperationName } from '../../transport/operations';
import type { TransportResponse } from '../../transport/types';
import { bobTools } from '.';
import { BOB_UNAVAILABLE, NO_API_ROUTE } from './shared';

const RUN = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const CMP = '2c5f39cb-3fb2-42e3-994f-1127e4ddb538';
const BASE = 'https://app.example.com';
const UUID = expect.stringMatching(/^[0-9a-f-]{36}$/);
const signal = new AbortController().signal;

const routed = (routes: Partial<Record<OperationName, () => TransportResponse>>) =>
  mockTransport(async op => routes[op]?.() ?? json(500, {}));
const call = async (
  transport: ReturnType<typeof mockTransport>,
  name: string,
  args: Record<string, unknown>,
  over: Partial<ToolContext> = {}
) => (await connectClient(makeCtx({ transport, ...over }))).callTool({ name, arguments: args });

const runView = (over: Record<string, unknown> = {}) => ({
  runId: RUN,
  url: 'https://acme.io',
  status: 'ok',
  progress: { done: 5, total: 5 },
  createdAt: '2026-12-16T10:00:00.000Z',
  settledAt: '2026-12-16T10:03:00.000Z',
  reportMarkdown: '# Report',
  appPath: `/bob?run=${RUN}`,
  publishedPath: '/p/abc',
  visibility: 'public',
  ...over,
});
const comparisonView = (over: Record<string, unknown> = {}) => ({
  comparisonId: CMP,
  status: 'ok',
  you: runView(),
  them: runView({ url: 'https://other.io' }),
  summaryMarkdown: '# Summary',
  appPath: `/bob?compare=${CMP}`,
  ...over,
});

const NOT_SERVED = json(501, { error: 'getBobRun is not available on this server.' });
const TOOL_ARGS: Record<string, Record<string, unknown>> = {
  bob_read_site: { url: 'acme.io', wait_seconds: 0 },
  bob_compare_sites: { your_url: 'acme.io', their_url: 'other.io', wait_seconds: 0 },
  bob_recheck: { run_id: RUN, check_id: 'c1' },
  get_bob_report: { run_id: RUN },
  get_bob_comparison: { comparison_id: CMP },
  list_bob_reports: {},
  bob_runs_left: {},
};

describe('bob toolset', () => {
  it('is opt-in and lists all seven tools for a key holding both scopes', async () => {
    expect(OPT_IN_TOOLSETS).toContain('bob');
    expect(DEFAULT_TOOLSETS).not.toContain('bob');
    const names = async (scopes: string[]) =>
      (await (await connectClient(makeCtx({ kind: 'http', scopes, toolsets: parseToolsets('bob') }))).listTools()).tools
        .map(t => t.name)
        .filter(n => !['wait_for_job', 'stop_job'].includes(n))
        .sort();
    expect(await names(['bob:read', 'bob:run'])).toEqual(Object.keys(TOOL_ARGS).sort());
    expect(await names(['bob:run'])).toEqual(Object.keys(TOOL_ARGS).sort());
    expect(await names(['bob:read'])).toEqual(
      ['bob_runs_left', 'get_bob_comparison', 'get_bob_report', 'list_bob_reports'].sort()
    );
    expect(await names(['me:read'])).toEqual([]);
  });

  it.each(Object.entries(TOOL_ARGS))(
    '%s answers "Bob is not available" on a deployment without Bob (hosted 501, or a bare 404)',
    async (name, args) => {
      for (const answer of [NOT_SERVED, json(404, undefined)]) {
        const res = await call(
          mockTransport(async () => answer),
          name,
          args
        );
        expect(res.isError, name).toBe(true);
        expect(resultText(res)).toBe('Bob is not available on this server.');
      }
    }
  );

  it.each(Object.entries(TOOL_ARGS))(
    '%s answers the server catch-all 404 as "Bob is not available"',
    async (name, args) => {
      const catchAll = json(404, { error: 'No API route matches this path', request_id: 'req-1' });
      expect(
        resultText(
          await call(
            mockTransport(async () => catchAll),
            name,
            args
          )
        )
      ).toBe(BOB_UNAVAILABLE);
    }
  );

  it.each(Object.entries(TOOL_ARGS))('%s answers an HTML 404 as "Bob is not available"', async (name, args) => {
    const html: TransportResponse = { status: 404, headers: {}, bytes: new TextEncoder().encode('<html>404</html>') };
    expect(
      resultText(
        await call(
          mockTransport(async () => html),
          name,
          args
        )
      )
    ).toBe(BOB_UNAVAILABLE);
  });

  const SCOPE: Record<string, string> = {
    bob_read_site: 'bob:run',
    bob_compare_sites: 'bob:run',
    bob_recheck: 'bob:run',
    get_bob_report: 'bob:read',
    get_bob_comparison: 'bob:read',
    list_bob_reports: 'bob:read',
    bob_runs_left: 'bob:read',
  };
  it.each(Object.entries(TOOL_ARGS))(
    "%s names its own scope on the gate's refusal and on Bob's missing_scope",
    async (name, args) => {
      for (const body of [
        { error: 'no', required_scopes: ['bob:x'] },
        { error: 'no', code: 'missing_scope' },
      ]) {
        const res = await call(
          mockTransport(async () => json(403, body)),
          name,
          args
        );
        expect(resultText(res)).toMatch(new RegExp(`the key needs ${SCOPE[name]}\\.$`));
      }
    }
  );

  it('covers every tool', () => {
    expect(bobTools.map(t => t.name).sort()).toEqual(Object.keys(TOOL_ARGS).sort());
  });
});

describe('bob_read_site', () => {
  it('starts the read under a minted run id and returns the report inline once it is ok', async () => {
    const transport = routed({
      startBobRun: () => json(200, { ok: true }),
      getBobRun: () => json(200, { run: runView() }),
    });
    const res = await call(transport, 'bob_read_site', { url: 'acme.io', organization_id: null });
    expect(transport.call).toHaveBeenCalledWith('startBobRun', {
      body: { url: 'acme.io', runId: UUID, organizationId: null },
    });
    const runId = (transport.call.mock.calls[0][1]?.body as { runId: string }).runId;
    expect(transport.call).toHaveBeenCalledWith('getBobRun', {
      query: { id: runId, view: 'agent' },
      signal: expect.any(AbortSignal),
    });
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: {
        run_id: RUN,
        status: 'ok',
        untrusted_report: '# Report',
        app_url: `${BASE}/bob?run=${RUN}`,
        published_url: `${BASE}/p/abc`,
      },
    });
  });

  it('hands back a bob_run job with progress when the wait runs out', async () => {
    const transport = routed({
      startBobRun: () => json(200, {}),
      getBobRun: () => json(200, { run: runView({ status: 'reading', progress: { done: 1, total: 5 } }) }),
    });
    const res = await call(transport, 'bob_read_site', { url: 'acme.io', wait_seconds: 0 }, { kind: 'http' });
    expect(res.structuredContent).toMatchObject({
      status: 'pending',
      job: expect.stringMatching(/^bob_run:[0-9a-f-]{36}$/),
      result: { url: 'acme.io', status: 'reading' },
    });
    expect(transport.call).not.toHaveBeenCalledWith('startBobRun', {
      body: expect.objectContaining({ organizationId: expect.anything() }),
    });
  });

  it("fails with Bob's reason when the read fails, and with its words on a 2xx refusal", async () => {
    const failed = routed({
      startBobRun: () => json(200, {}),
      getBobRun: () => json(200, { run: runView({ status: 'failed', error: 'site blocked us' }) }),
    });
    expect(resultText(await call(failed, 'bob_read_site', { url: 'acme.io' }))).toMatch(
      /could not read .*site blocked us/
    );

    const refused = routed({ startBobRun: () => json(200, { ok: false, error: 'Daily limit reached.' }) });
    expect(resultText(await call(refused, 'bob_read_site', { url: 'acme.io' }))).toBe('Daily limit reached.');
    expect(refused.call).not.toHaveBeenCalledWith('getBobRun', expect.anything());
  });

  it('says how long to wait on a 429 that carries retryAfterMs', async () => {
    const busy = routed({ startBobRun: () => json(429, { error: 'Bob is busy', retryAfterMs: 4200 }) });
    expect(resultText(await call(busy, 'bob_read_site', { url: 'acme.io' }))).toBe('Bob is busy (retry after 5s).');
  });

  it('reads the wait message from `message` too', async () => {
    const busy = routed({ startBobRun: () => json(503, { message: 'Too soon', retryAfterMs: 2000 }) });
    expect(resultText(await call(busy, 'bob_read_site', { url: 'acme.io' }))).toBe('Too soon (retry after 2s).');
  });

  it('names the run to check when the start answer never arrived', async () => {
    const transport = mockTransport(async () => {
      throw new Error('socket hang up');
    });
    expect(resultText(await call(transport, 'bob_read_site', { url: 'acme.io' }))).toMatch(
      /may have started\. Check get_bob_report with run_id [0-9a-f-]{36}/
    );
  });

  it('maps the old camelCase arguments on stdio', async () => {
    const transport = routed({ startBobRun: () => json(200, {}), getBobRun: () => json(200, { run: runView() }) });
    await call(transport, 'bob_read_site', { url: 'acme.io', organizationId: 'org1', waitSeconds: 0 });
    expect(transport.call).toHaveBeenCalledWith('startBobRun', {
      body: { url: 'acme.io', runId: UUID, organizationId: 'org1' },
    });
  });
});

describe('bob_compare_sites', () => {
  it('starts both reads as one comparison and returns the summary inline', async () => {
    const transport = routed({
      startBobComparison: () => json(200, {}),
      getBobComparison: () => json(200, { comparison: comparisonView() }),
    });
    const res = await call(transport, 'bob_compare_sites', { your_url: 'acme.io', their_url: 'other.io' });
    expect(transport.call).toHaveBeenCalledWith('startBobComparison', {
      body: { comparisonId: UUID, you: { url: 'acme.io', runId: UUID }, them: { url: 'other.io', runId: UUID } },
    });
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { comparison_id: CMP, untrusted_summary: '# Summary', you: { url: 'https://acme.io' } },
    });
    expect((res.structuredContent as { result: { you: object } }).result.you).not.toHaveProperty('untrusted_report');
  });

  it('hands back a bob_compare job when the wait runs out', async () => {
    const transport = routed({
      startBobComparison: () => json(200, {}),
      getBobComparison: () => json(200, { comparison: comparisonView({ status: 'reading' }) }),
    });
    const res = await call(transport, 'bob_compare_sites', { your_url: 'a.io', their_url: 'b.io', wait_seconds: 0 });
    expect(res.structuredContent).toMatchObject({
      status: 'pending',
      job: expect.stringMatching(/^bob_compare:[0-9a-f-]{36}$/),
    });
  });

  it('maps the old arguments on stdio and refuses includeReports rather than dropping it', async () => {
    const transport = routed({
      startBobComparison: () => json(200, {}),
      getBobComparison: () => json(200, { comparison: comparisonView() }),
    });
    await call(transport, 'bob_compare_sites', { yourUrl: 'a.io', theirUrl: 'b.io', includeReports: false });
    expect(transport.call).toHaveBeenCalledWith('startBobComparison', {
      body: expect.objectContaining({ you: { url: 'a.io', runId: UUID } }),
    });
    const refused = await call(transport, 'bob_compare_sites', {
      yourUrl: 'a.io',
      theirUrl: 'b.io',
      includeReports: true,
    });
    expect(resultText(refused)).toMatch(/includeReports is no longer supported/);
  });
});

describe('bob_recheck', () => {
  it('posts the check and returns the reading as untrusted', async () => {
    const transport = routed({ recheckBob: () => json(200, { recheck: { verdict: 'fixed' } }) });
    const res = await call(transport, 'bob_recheck', { runId: RUN, checkId: 'c1' });
    expect(transport.call).toHaveBeenCalledWith('recheckBob', { body: { runId: RUN, checkId: 'c1' } });
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: { run_id: RUN, untrusted_recheck: { verdict: 'fixed' } },
    });
  });

  it('passes on a rate limit with the wait', async () => {
    const transport = routed({ recheckBob: () => json(429, { error: 'Too soon', retryAfterMs: 60_000 }) });
    expect(resultText(await call(transport, 'bob_recheck', { run_id: RUN, check_id: 'c1' }))).toBe(
      'Too soon (retry after 60s).'
    );
  });
});

describe('Bob read tools', () => {
  it('get_bob_report reads the agent view, also by the old runId argument', async () => {
    const transport = routed({ getBobRun: () => json(200, { run: runView() }) });
    const res = await call(transport, 'get_bob_report', { runId: RUN });
    expect(transport.call).toHaveBeenCalledWith('getBobRun', { query: { id: RUN, view: 'agent' } });
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { run_id: RUN, untrusted_report: '# Report' },
    });
  });

  it('get_bob_report fails plainly when the server answers without the agent view', async () => {
    const transport = routed({ getBobRun: () => json(200, { run: { id: RUN } }) });
    expect(resultText(await call(transport, 'get_bob_report', { run_id: RUN }))).toMatch(/without its agent view/);
  });

  it('get_bob_report refuses a malformed run id before any call', async () => {
    const transport = routed({});
    const res = await call(transport, 'get_bob_report', { run_id: 'nope' });
    expect(res.isError).toBe(true);
    expect(transport.call).not.toHaveBeenCalled();
  });

  it.each([
    ['get_bob_report', { run_id: RUN }],
    ['get_bob_comparison', { comparison_id: CMP }],
  ])('%s passes on a 404 with a message as not found, in the server words', async (name, args) => {
    for (const body of [{ error: 'Run not found' }, { message: 'Run not found' }]) {
      const text = resultText(
        await call(
          mockTransport(async () => json(404, body)),
          name,
          args
        )
      );
      expect(text).toMatch(/failed: Run not found\.$/);
      expect(text).not.toMatch(/Try again|not available/);
    }
  });

  it('get_bob_comparison reads the agent view', async () => {
    const transport = routed({ getBobComparison: () => json(200, { comparison: comparisonView() }) });
    const res = await call(transport, 'get_bob_comparison', { comparisonId: CMP });
    expect(transport.call).toHaveBeenCalledWith('getBobComparison', { query: { id: CMP, view: 'agent' } });
    expect(res.structuredContent).toMatchObject({
      result: { comparison_id: CMP, app_url: `${BASE}/bob?compare=${CMP}` },
    });
  });

  it('list_bob_reports maps runs and comparisons, drops unknown rows and has one page', async () => {
    const transport = routed({
      listBobReports: () =>
        json(200, {
          runs: [
            { runId: RUN, url: 'https://acme.io', createdAt: 'T1' },
            { kind: 'comparison', comparisonId: CMP, you: 'a.io', them: 'b.io' },
            { kind: 'future', id: 'x' },
          ],
        }),
    });
    const res = await call(transport, 'list_bob_reports', { limit: 5 });
    expect(transport.call).toHaveBeenCalledWith('listBobReports', { query: { list: 'recent', limit: 5 } });
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: {
        reports: [
          { kind: 'run', run_id: RUN, url: 'https://acme.io', created_at: 'T1', app_url: `${BASE}/bob?run=${RUN}` },
          {
            kind: 'comparison',
            comparison_id: CMP,
            you: 'a.io',
            them: 'b.io',
            created_at: null,
            app_url: `${BASE}/bob?compare=${CMP}`,
          },
        ],
        next_cursor: null,
      },
    });
    expect(resultText(await call(transport, 'list_bob_reports', { cursor: 'c2' }))).toMatch(/single page/);
  });

  it('bob_runs_left asks for the home organization, an org, or the personal account', async () => {
    const transport = routed({ getBobQuota: () => json(200, { quota: { left: 3 } }) });
    const res = await call(transport, 'bob_runs_left', {});
    expect(res.structuredContent).toEqual({ status: 'done', result: { quota: { left: 3 } } });
    await call(transport, 'bob_runs_left', { organization_id: 'org1' });
    await call(transport, 'bob_runs_left', { organizationId: null });
    expect(transport.call.mock.calls.map(c => c[1]?.query)).toEqual([
      { quota: '' },
      { quota: '', organizationId: 'org1' },
      { quota: '', organizationId: '' },
    ]);
  });
});

describe('bob_run and bob_compare jobs', () => {
  const ctxAnswering = (res: TransportResponse) => makeCtx({ transport: mockTransport(async () => res) });

  it('parse UUID ids only', () => {
    expect(parseJob(`bob_run:${RUN}`)).toEqual({ kind: bobRunJob, id: RUN });
    expect(parseJob(`bob_compare:${CMP}`)).toEqual({ kind: bobCompareJob, id: CMP });
    expect(typeof parseJob('bob_run:65a0000000000000000000aa')).toBe('string');
  });

  it.each([
    ['reading', 'pending'],
    ['ok', 'done'],
    ['failed', 'failed'],
  ])('bob_run maps %s to %s', async (status, state) => {
    const res = await bobRunJob.poll(RUN, ctxAnswering(json(200, { run: runView({ status }) })), signal);
    expect(res.state).toBe(state);
  });

  it('bob_compare surfaces each side reason when the comparison failed', async () => {
    const failed = comparisonView({
      status: 'failed',
      you: runView({ status: 'failed', error: 'blocked' }),
      them: runView({ url: 'https://other.io', status: 'failed', error: 'timed out' }),
    });
    expect(await bobCompareJob.poll(CMP, ctxAnswering(json(200, { comparison: failed })), signal)).toEqual({
      state: 'failed',
      error: 'Bob could not read either site: https://acme.io: blocked; https://other.io: timed out.',
    });
  });

  it('report a missing job, Bob absent, and throw on a transient status', async () => {
    for (const body of [{ error: 'Run not found' }, { message: 'Run not found' }]) {
      expect(await bobRunJob.poll(RUN, ctxAnswering(json(404, body)), signal)).toMatchObject({
        state: 'failed',
        missing: true,
      });
    }
    const catchAll = json(404, { error: NO_API_ROUTE, request_id: 'req-1' });
    for (const [job, id] of [
      [bobRunJob, RUN],
      [bobCompareJob, CMP],
    ] as const) {
      expect(await job.poll(id, ctxAnswering(catchAll), signal)).toEqual({ state: 'failed', error: BOB_UNAVAILABLE });
    }
    expect(await bobCompareJob.poll(CMP, ctxAnswering(NOT_SERVED), signal)).toEqual({
      state: 'failed',
      error: 'Bob is not available on this server.',
    });
    await expect(bobRunJob.poll(RUN, ctxAnswering(json(503, {})), signal)).rejects.toThrow();
  });

  it.each([
    ['bob_run', RUN],
    ['bob_compare', CMP],
  ])('stop_job on a %s job says Bob cannot be stopped', async (kind, id) => {
    await expect(parseJob(`${kind}:${id}`) as { kind: typeof bobRunJob }).toBeTruthy();
    const job = parseJob(`${kind}:${id}`) as { kind: typeof bobRunJob };
    await expect(job.kind.stop(id, makeCtx(), signal)).rejects.toBeInstanceOf(StopRefusedError);
    const res = await call(routed({}), 'stop_job', { job: `${kind}:${id}` });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toMatch(/Bob cannot be stopped/);
  });
});
