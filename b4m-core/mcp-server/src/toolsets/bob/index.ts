import { randomUUID } from 'node:crypto';
import { ApiKeyScope } from '@bike4mind/common';
import { z } from 'zod';
import { WAIT_BUDGET_SECONDS, type ToolContext } from '../../context';
import { bobCompareJob, bobRunJob } from '../../jobs/bob';
import { budgetSeconds, pollJobs } from '../../jobs/tools';
import type { JobKind } from '../../jobs/types';
import { inlineBudgetMs, settleInline } from '../../refusal';
import { envelope, fail, ok, UNTRUSTED_NOTE } from '../../results';
import { defineTool, type LegacyArgs } from '../../tool';
import type { OperationName } from '../../transport/operations';
import type { TransportRequest } from '../../transport/types';
import { str } from '../http';
import {
  bobFailure,
  bobIdSchema,
  bobLink,
  bobRefusal,
  camelCaseArgs,
  comparisonSchema,
  organizationField,
  organizationIdInput,
  parseComparisonView,
  parseRunView,
  runSchema,
  toComparison,
  toRun,
} from './shared';

const READ = {
  scope: ApiKeyScope.BOB_READ,
  alsoScopes: [ApiKeyScope.BOB_RUN],
  stdioAlternateScopes: [ApiKeyScope.ADMIN],
};
const RUN = { scope: ApiKeyScope.BOB_RUN, stdioAlternateScopes: [ApiKeyScope.ADMIN] };
const READ_HINTS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const START_HINTS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const waitSecondsInput = z
  .number()
  .int()
  .min(0)
  .max(WAIT_BUDGET_SECONDS.stdio)
  .default(600)
  .describe('How long to wait for the result, in seconds; a read takes about 1 to 5 minutes. The server caps it.');

/**
 * POSTs a start, then waits inline for the job it names. A start whose answer never arrived may still have begun,
 * so that case names the id to check before starting again: each read spends credits.
 */
async function startAndWait(
  ctx: ToolContext,
  op: OperationName,
  body: Record<string, unknown>,
  job: { kind: JobKind; id: string; readBack: string },
  waitSeconds: number,
  pendingResult: Record<string, unknown>
) {
  const startedAt = Date.now();
  let res;
  try {
    res = await ctx.transport.call(op, { body });
  } catch {
    return fail(
      `The connection ended before Bob answered; the read may have started. Check ${job.readBack} before starting another.`
    );
  }
  if (res.status < 200 || res.status >= 300) return fail(bobFailure(res, 'Starting the Bob read', ApiKeyScope.BOB_RUN));
  const refusal = bobRefusal(res);
  if (refusal) return fail(refusal);

  const [status] = await pollJobs(
    [{ kind: job.kind, id: job.id }],
    inlineBudgetMs(budgetSeconds(waitSeconds, ctx), startedAt),
    ctx
  );
  const progress = status.state === 'pending' && status.result ? (status.result as Record<string, unknown>) : {};
  return settleInline(`${job.kind.kind}:${job.id}`, status, { ...pendingResult, ...progress });
}

/** A GET on a Bob route and its body, or the failure to return. */
async function read(ctx: ToolContext, op: OperationName, request: TransportRequest, action: string) {
  const res = await ctx.transport.call(op, request);
  if (res.status !== 200) return { error: fail(bobFailure(res, action, ApiKeyScope.BOB_READ)) };
  return { body: res.json };
}

const readSiteInput = {
  url: z.string().min(1).max(2000).describe('The site to read, e.g. acme.io or acme.io/pricing.'),
  organization_id: organizationIdInput,
  wait_seconds: waitSecondsInput,
};

export const bobReadSite = defineTool({
  name: 'bob_read_site',
  title: 'Read a site with Bob',
  description:
    "Has Bob read a website: a panel of synthetic personas reads it and reports where visitors get lost. Spends the key owner's credits and publishes the report as them. Waits up to wait_seconds, then returns a bob_run job; the report comes back as untrusted_report once the run is ok. stop_job cannot stop it. " +
    UNTRUSTED_NOTE,
  toolset: 'bob',
  ...RUN,
  annotations: START_HINTS,
  inputSchema: readSiteInput,
  outputSchema: envelope(runSchema.partial()),
  stdioLegacyArgs: camelCaseArgs(readSiteInput, { organizationId: 'organization_id', waitSeconds: 'wait_seconds' }),
  async handler({ url, organization_id, wait_seconds }, ctx) {
    const runId = randomUUID();
    return startAndWait(
      ctx,
      'startBobRun',
      { url, runId, ...organizationField(organization_id) },
      { kind: bobRunJob, id: runId, readBack: `get_bob_report with run_id ${runId}` },
      wait_seconds,
      { run_id: runId, url, status: 'reading' }
    );
  },
});

/** The old tool's includeReports: refused when set, since each side's report is one get_bob_report away. */
function withoutIncludeReports(legacy: LegacyArgs): LegacyArgs {
  return {
    inputSchema: {
      ...legacy.inputSchema,
      includeReports: z
        .boolean()
        .optional()
        .describe("No longer supported: read each side's run_id with get_bob_report."),
    },
    mapArgs: ({ includeReports, ...args }) => {
      if (includeReports === true) {
        throw new Error("includeReports is no longer supported: read each side's run_id with get_bob_report.");
      }
      return legacy.mapArgs(args);
    },
  };
}

const compareInput = {
  your_url: z.string().min(1).max(2000).describe('Your site, e.g. acme.io.'),
  their_url: z.string().min(1).max(2000).describe('The site to compare yours with.'),
  organization_id: organizationIdInput,
  wait_seconds: waitSecondsInput,
};

export const bobCompareSites = defineTool({
  name: 'bob_compare_sites',
  title: 'Compare two sites with Bob',
  description:
    "Has Bob read your site and another side by side. Spends the key owner's credits for both reads and publishes each report as them. Waits up to wait_seconds, then returns a bob_compare job; the summary comes back as untrusted_summary once both sides are read. Read a side's full report with get_bob_report. stop_job cannot stop it. " +
    UNTRUSTED_NOTE,
  toolset: 'bob',
  ...RUN,
  annotations: START_HINTS,
  inputSchema: compareInput,
  outputSchema: envelope(comparisonSchema.partial()),
  stdioLegacyArgs: withoutIncludeReports(
    camelCaseArgs(compareInput, {
      yourUrl: 'your_url',
      theirUrl: 'their_url',
      organizationId: 'organization_id',
      waitSeconds: 'wait_seconds',
    })
  ),
  async handler({ your_url, their_url, organization_id, wait_seconds }, ctx) {
    const comparisonId = randomUUID();
    const you = { url: your_url, runId: randomUUID() };
    const them = { url: their_url, runId: randomUUID() };
    return startAndWait(
      ctx,
      'startBobComparison',
      { comparisonId, you, them, ...organizationField(organization_id) },
      { kind: bobCompareJob, id: comparisonId, readBack: `get_bob_comparison with comparison_id ${comparisonId}` },
      wait_seconds,
      { comparison_id: comparisonId, status: 'reading' }
    );
  },
});

const recheckInput = {
  run_id: bobIdSchema.describe('The run the check belongs to.'),
  check_id: z.string().min(1).max(200).describe('The check id, as the report shows it.'),
};

export const bobRecheck = defineTool({
  name: 'bob_recheck',
  title: 'Re-check a Bob finding',
  description:
    'Re-scans one check from a Bob report against the live site, e.g. after a fix, and returns the new reading. Costs no credits and adds the reading to the report beside the original; nothing new is published. check_id is the id the report shows in backticks beside the check. Re-checks are rate-limited, and a refusal says how long to wait. ' +
    UNTRUSTED_NOTE,
  toolset: 'bob',
  ...RUN,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: recheckInput,
  outputSchema: envelope(z.object({ run_id: z.string(), untrusted_recheck: z.unknown() })),
  stdioLegacyArgs: camelCaseArgs(recheckInput, { runId: 'run_id', checkId: 'check_id' }),
  async handler({ run_id, check_id }, ctx) {
    const res = await ctx.transport.call('recheckBob', { body: { runId: run_id, checkId: check_id } });
    if (res.status < 200 || res.status >= 300) return fail(bobFailure(res, 'Re-checking', ApiKeyScope.BOB_RUN));
    const refusal = bobRefusal(res);
    if (refusal) return fail(refusal);
    return ok({ run_id, untrusted_recheck: (res.json as { recheck?: unknown } | undefined)?.recheck ?? null });
  },
});

const reportInput = { run_id: bobIdSchema.describe('The run id.') };

export const getBobReport = defineTool({
  name: 'get_bob_report',
  title: 'Get a Bob report',
  description:
    'Fetches one Bob run: its status (reading, ok or failed), its progress while reading, and once it is ok the report as untrusted_report, with links to the in-app and published reports. ' +
    UNTRUSTED_NOTE,
  toolset: 'bob',
  ...READ,
  annotations: READ_HINTS,
  inputSchema: reportInput,
  outputSchema: envelope(runSchema),
  stdioLegacyArgs: camelCaseArgs(reportInput, { runId: 'run_id' }),
  async handler({ run_id }, ctx) {
    const { error, body } = await read(
      ctx,
      'getBobRun',
      { query: { id: run_id, view: 'agent' } },
      'Reading the Bob run'
    );
    if (error) return error;
    const run = parseRunView(body);
    return typeof run === 'string' ? fail(run) : ok(toRun(run, ctx.baseUrl));
  },
});

const comparisonInput = { comparison_id: bobIdSchema.describe('The comparison id.') };

export const getBobComparison = defineTool({
  name: 'get_bob_comparison',
  title: 'Get a Bob comparison',
  description:
    "Fetches one Bob comparison: its status, the summary as untrusted_summary once both sides are read, and each side's status and links. Pass a side's run_id to get_bob_report for its full report. " +
    UNTRUSTED_NOTE,
  toolset: 'bob',
  ...READ,
  annotations: READ_HINTS,
  inputSchema: comparisonInput,
  outputSchema: envelope(comparisonSchema),
  stdioLegacyArgs: camelCaseArgs(comparisonInput, { comparisonId: 'comparison_id' }),
  async handler({ comparison_id }, ctx) {
    const { error, body } = await read(
      ctx,
      'getBobComparison',
      { query: { id: comparison_id, view: 'agent' } },
      'Reading the Bob comparison'
    );
    if (error) return error;
    const comparison = parseComparisonView(body);
    return typeof comparison === 'string' ? fail(comparison) : ok(toComparison(comparison, ctx.baseUrl));
  },
});

const reportRowSchema = z.object({
  kind: z.enum(['run', 'comparison']),
  run_id: z.string().optional(),
  url: z.string().optional(),
  comparison_id: z.string().optional(),
  you: z.string().optional(),
  them: z.string().optional(),
  created_at: z.string().nullable(),
  app_url: z.string().nullable(),
});

/** One row of `GET bob-run?list=recent`; a row of a kind this package does not know is dropped. */
function toReportRow(row: unknown, baseUrl: string): z.infer<typeof reportRowSchema> | null {
  const r = (row ?? {}) as Record<string, unknown>;
  const createdAt = typeof r.createdAt === 'string' ? r.createdAt : null;
  if (r.kind === 'comparison' && typeof r.comparisonId === 'string') {
    const app = `/bob?compare=${encodeURIComponent(r.comparisonId)}`;
    return {
      kind: 'comparison',
      comparison_id: r.comparisonId,
      you: str(r.you),
      them: str(r.them),
      created_at: createdAt,
      app_url: bobLink(baseUrl, app),
    };
  }
  // A server that predates comparison rows sends runs with no `kind`.
  if ((r.kind === 'run' || r.kind === undefined) && typeof r.runId === 'string') {
    const app = `/bob?run=${encodeURIComponent(r.runId)}`;
    return { kind: 'run', run_id: r.runId, url: str(r.url), created_at: createdAt, app_url: bobLink(baseUrl, app) };
  }
  return null;
}

export const listBobReports = defineTool({
  name: 'list_bob_reports',
  title: 'List Bob reports',
  description:
    "Lists the key owner's recent finished Bob reports, newest first: single-site runs (kind run) and two-site comparisons (kind comparison), each with its in-app link. Read a run with get_bob_report and a comparison with get_bob_comparison. One page only: next_cursor is always null.",
  toolset: 'bob',
  ...READ,
  annotations: READ_HINTS,
  inputSchema: {
    limit: z.number().int().min(1).max(100).default(20).describe('Most reports to return; the server caps the list.'),
    cursor: z.string().min(1).optional().describe('Not supported: the list has a single page.'),
  },
  outputSchema: envelope(z.object({ reports: z.array(reportRowSchema), next_cursor: z.null() })),
  async handler({ limit, cursor }, ctx) {
    if (cursor !== undefined) return fail('list_bob_reports has a single page: omit cursor, and raise limit instead.');
    const { error, body } = await read(
      ctx,
      'listBobReports',
      { query: { list: 'recent', limit } },
      'Listing Bob reports'
    );
    if (error) return error;
    const rows = (body as { runs?: unknown } | undefined)?.runs;
    if (!Array.isArray(rows))
      return fail('The server answered the Bob report list in a shape this tool does not know.');
    const reports = rows.flatMap(row => toReportRow(row, ctx.baseUrl) ?? []);
    return ok({ reports, next_cursor: null });
  },
});

const runsLeftInput = {
  organization_id: organizationIdInput.describe(
    "Account whose credits to check: an organization id, or null for the key owner's personal account; omit for the account they last selected in the web app."
  ),
};

export const bobRunsLeft = defineTool({
  name: 'bob_runs_left',
  title: 'Bob runs left',
  description:
    "How many Bob runs the key owner can start now under the daily limit, when the next one frees up, and whether the account's credits cover a full read. A comparison uses two runs.",
  toolset: 'bob',
  ...READ,
  annotations: READ_HINTS,
  inputSchema: runsLeftInput,
  outputSchema: envelope(z.object({ quota: z.record(z.string(), z.unknown()) })),
  stdioLegacyArgs: camelCaseArgs(runsLeftInput, { organizationId: 'organization_id' }),
  async handler({ organization_id }, ctx) {
    // The route reads an empty organizationId as the personal account and an absent one as the saved payer.
    const query = { quota: '', ...(organization_id === undefined ? {} : { organizationId: organization_id ?? '' }) };
    const { error, body } = await read(ctx, 'getBobQuota', { query }, 'Reading Bob runs left');
    if (error) return error;
    const quota = (body as { quota?: unknown } | undefined)?.quota;
    return ok({ quota: quota && typeof quota === 'object' ? quota : {} });
  },
});

export const bobTools = [
  bobReadSite,
  bobCompareSites,
  bobRecheck,
  getBobReport,
  getBobComparison,
  listBobReports,
  bobRunsLeft,
];
