import { randomUUID } from 'node:crypto';
import {
  bobComparisonAwaitsWriteUp,
  bobRunIdSchema,
  type BobComparison,
  type BobRecentRow,
  type BobRun,
} from '@shared/bob';
import { BOB_COMPARISON_VISIBILITY_RETRIES, BobApiError, isBobComparisonNotFound } from '../../bob/BobApiClient';
import type { ApprovalPrompt, BobContext, ToolContext, ToolDefinition } from './types';
import { optionalNumber, requireString } from './types';

/**
 * Bob's tools for an agent, mirroring the CLI's (packages/cli/src/mcp/tools.ts): the same names,
 * inputs and poll cadence. A read or compare spends credits and reaches an external site, so those
 * two ask first; recheck, the lookups and the quota do not.
 */

const WAIT_DEFAULT_SECONDS = 600;
const WAIT_MAX_SECONDS = 900;
const FAST_WINDOW_MS = 30_000;
const FAST_INTERVAL_MS = 2_000;
const SLOW_INTERVAL_MS = 5_000;
const MAX_CONSECUTIVE_FAILURES = 3;

const SIGNED_OUT = 'Bob needs a signed-in Bike4Mind session. Ask the user to sign in again.';

const WAIT_PROPERTY = {
  type: 'number',
  description: `How long to wait for the result, in seconds (0-${WAIT_MAX_SECONDS}, default ${WAIT_DEFAULT_SECONDS}); a read takes about 1 to 5 minutes and Bob keeps reading after the wait ends`,
};

const RUN_ID_PROPERTY = { type: 'string', description: 'The run id' };

function requireBob(context: ToolContext): BobContext {
  if (!context.bob) throw new Error(SIGNED_OUT);
  return context.bob;
}

function waitSeconds(input: Record<string, unknown>): number {
  const value = optionalNumber(input, 'waitSeconds') ?? WAIT_DEFAULT_SECONDS;
  return Math.min(WAIT_MAX_SECONDS, Math.max(0, Math.floor(value)));
}

function requireRunId(input: Record<string, unknown>, key: string): string {
  const value = requireString(input, key);
  if (!bobRunIdSchema.safeParse(value).success) throw new Error(`The "${key}" argument must be a UUID.`);
  return value;
}

const link = (baseUrl: string, path: string | null | undefined) =>
  path ? `${baseUrl.replace(/\/+$/, '')}${path}` : null;

function runSummary(run: BobRun, baseUrl: string) {
  return {
    runId: run.runId,
    url: run.url,
    status: run.status,
    progress: run.progress ?? null,
    createdAt: run.createdAt,
    settledAt: run.settledAt ?? null,
    error: run.error ?? null,
    scanOnly: run.scanOnly ?? null,
    appUrl: link(baseUrl, run.appPath),
    publishedUrl: link(baseUrl, run.publishedPath),
    visibility: run.visibility ?? null,
    signedIn: run.signedIn ?? false,
  };
}

function comparisonSummary(comparison: BobComparison, baseUrl: string) {
  return {
    comparisonId: comparison.comparisonId,
    status: comparison.status,
    you: comparison.you && runSummary(comparison.you, baseUrl),
    them: comparison.them && runSummary(comparison.them, baseUrl),
    appUrl: link(baseUrl, comparison.appPath),
  };
}

/** The summary as JSON, then each Markdown document on its own, so a long report is not sent twice. */
function render(summary: object, documents: (string | null | undefined)[]): string {
  return [JSON.stringify(summary, null, 2), ...documents.filter(Boolean)].join('\n\n');
}

function comparisonResult(comparison: BobComparison, baseUrl: string, includeReports: boolean): string {
  const reports = includeReports
    ? [comparison.you, comparison.them].map(
        side => side?.reportMarkdown && `Report for ${side.url}:\n\n${side.reportMarkdown}`
      )
    : [];
  return render(comparisonSummary(comparison, baseUrl), [comparison.summaryMarkdown, ...reports]);
}

const stillReading = (seconds: number, readBack: string) =>
  `Bob is still reading after ${seconds}s and carries on without this call; use ${readBack} later.`;

type PollOutcome<T> = { finished: true; value: T } | { finished: false; latest?: T };

const isPermanent = (error: unknown) =>
  error instanceof BobApiError &&
  (error.kind === 'signed-out' ||
    error.kind === 'unavailable' ||
    error.status === 401 ||
    error.status === 403 ||
    error.status === 404);

const isRateLimited = (error: unknown) => error instanceof BobApiError && error.status === 429;

/** Poll until `isFinished`, the wait budget, a permanent failure, or an abort. A transient failure is retried. */
async function pollUntil<T>(
  target: {
    read: () => Promise<T>;
    isFinished: (value: T) => boolean;
    ref: string;
    task: string;
    awaitComparisonVisibility?: true;
  },
  options: { timeoutMs: number; signal: AbortSignal; sleep: BobContext['sleep']; onProgress: (latest?: T) => void }
): Promise<PollOutcome<T>> {
  const started = Date.now();
  let failures = 0;
  let missingRetries = 0;
  let retryAfterMs = 0;
  let latest: T | undefined;
  for (;;) {
    options.signal.throwIfAborted();
    try {
      const value = await target.read();
      latest = value;
      failures = 0;
      if (target.isFinished(value)) return { finished: true, value };
    } catch (error) {
      if (isRateLimited(error)) {
        retryAfterMs = (error as BobApiError).retryAfterMs ?? 0;
      } else if (
        target.awaitComparisonVisibility &&
        latest === undefined &&
        missingRetries < BOB_COMPARISON_VISIBILITY_RETRIES &&
        isBobComparisonNotFound(error)
      ) {
        missingRetries += 1;
      } else {
        failures += 1;
        if (isPermanent(error) || failures >= MAX_CONSECUTIVE_FAILURES) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`${reason} (${target.ref}; the ${target.task} may still complete)`);
        }
      }
    }
    const elapsed = Date.now() - started;
    if (elapsed >= options.timeoutMs) return { finished: false, latest };
    options.signal.throwIfAborted();
    options.onProgress(latest);
    const interval = elapsed < FAST_WINDOW_MS ? FAST_INTERVAL_MS : SLOW_INTERVAL_MS;
    await options.sleep(
      Math.min(Math.max(interval, retryAfterMs), Math.max(options.timeoutMs - elapsed, interval)),
      options.signal
    );
    retryAfterMs = 0;
  }
}

function countMessage(what: string, count: { done: number; total: number } | null | undefined): string {
  return count && count.total > 0 ? `${what} (${count.done} of ${count.total})` : what;
}

export const bobReadSiteTool: ToolDefinition = {
  schema: {
    name: 'bob_read_site',
    description:
      "Have Bob read the public pages of a website: a panel of synthetic personas reports where visitors get lost. Spends the user's credits and saves the report to their account. Waits for the report, reporting progress, and returns it as Markdown with the in-app link and any web copy link; fails with Bob's reason when the read fails. If Bob is still reading when waitSeconds runs out, returns the runId to pass to get_bob_report later.",
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The site to read, e.g. acme.io or acme.io/pricing' },
        waitSeconds: WAIT_PROPERTY,
      },
      required: ['url'],
    },
  },

  approval(input) {
    const url = requireString(input, 'url');
    return {
      detail: `Have Bob read ${url}.\nBob reads the public pages, spends credits from your Bike4Mind account, and saves the report to your account.`,
      key: `bob_read_site:${url}`,
      irreversible: true,
      effects: ['irreversible'],
    } satisfies ApprovalPrompt;
  },

  async run(input, context) {
    const bob = requireBob(context);
    const url = requireString(input, 'url');
    const seconds = waitSeconds(input);
    const runId = randomUUID();
    const { organization_id } = await bob.payer();
    await bob.client.startRun({ url, runId, organizationId: organization_id });
    const outcome = await pollUntil(
      {
        read: () => bob.client.getRun(runId, context.signal),
        isFinished: run => run.status !== 'reading',
        ref: `run ${runId}`,
        task: 'site read',
      },
      {
        timeoutMs: seconds * 1000,
        signal: context.signal,
        sleep: bob.sleep,
        onProgress: latest => context.report?.progress(countMessage(`Bob is reading ${url}`, latest?.progress)),
      }
    );
    if (!outcome.finished) {
      const summary = outcome.latest ? runSummary(outcome.latest, bob.baseUrl) : { runId, url, status: 'reading' };
      return render({ ...summary, note: stillReading(seconds, 'get_bob_report with this runId') }, []);
    }
    const run = outcome.value;
    if (run.status === 'failed') {
      throw new Error(`Bob could not read ${run.url}: ${run.error || 'the read failed'} (run ${runId})`);
    }
    return render(runSummary(run, bob.baseUrl), [run.reportMarkdown]);
  },
};

export const bobCompareSitesTool: ToolDefinition = {
  schema: {
    name: 'bob_compare_sites',
    description:
      "Have Bob read the public pages of your site and another one side by side. Spends the user's credits for both reads and saves both reports to their account. Waits for both, reporting progress, and returns the comparison summary as Markdown with each side's status and links, plus each side's full report when includeReports is true. If Bob is still reading when waitSeconds runs out, returns the comparisonId to pass to get_bob_comparison later.",
    parameters: {
      type: 'object',
      properties: {
        yourUrl: { type: 'string', description: 'Your site, e.g. acme.io' },
        theirUrl: { type: 'string', description: 'The site to compare yours with' },
        waitSeconds: WAIT_PROPERTY,
        includeReports: { type: 'boolean', description: "Also return each side's full report as Markdown" },
      },
      required: ['yourUrl', 'theirUrl'],
    },
  },

  approval(input) {
    const yourUrl = requireString(input, 'yourUrl');
    const theirUrl = requireString(input, 'theirUrl');
    return {
      detail: `Have Bob read ${yourUrl} and ${theirUrl} side by side.\nBob reads the public pages of both sites, spends credits from your Bike4Mind account, and saves both reports to your account.`,
      key: `bob_compare_sites:${yourUrl}:${theirUrl}`,
      irreversible: true,
      effects: ['irreversible'],
    } satisfies ApprovalPrompt;
  },

  async run(input, context) {
    const bob = requireBob(context);
    const you = { url: requireString(input, 'yourUrl'), runId: randomUUID() };
    const them = { url: requireString(input, 'theirUrl'), runId: randomUUID() };
    const seconds = waitSeconds(input);
    const comparisonId = randomUUID();
    const { organization_id } = await bob.payer();
    await bob.client.startComparison({ comparisonId, you, them, organizationId: organization_id });
    const ref = `comparison ${comparisonId}`;
    const outcome = await pollUntil(
      {
        read: () => bob.client.getComparison(comparisonId, context.signal),
        isFinished: comparison => comparison.status !== 'reading' && !bobComparisonAwaitsWriteUp(comparison),
        ref,
        task: 'comparison',
        awaitComparisonVisibility: true,
      },
      {
        timeoutMs: seconds * 1000,
        signal: context.signal,
        sleep: bob.sleep,
        onProgress: latest => {
          if (latest && bobComparisonAwaitsWriteUp(latest)) {
            context.report?.progress('Bob is writing up the comparison');
            return;
          }
          const counts = [latest?.you?.progress, latest?.them?.progress].filter(count => !!count);
          const total = counts.reduce(
            (sum, count) => ({ done: sum.done + count.done, total: sum.total + count.total }),
            {
              done: 0,
              total: 0,
            }
          );
          context.report?.progress(countMessage('Bob is reading both sites', counts.length > 0 ? total : null));
        },
      }
    );
    if (!outcome.finished) {
      const summary = outcome.latest
        ? comparisonSummary(outcome.latest, bob.baseUrl)
        : { comparisonId, status: 'reading', you, them };
      return render(
        {
          ...summary,
          note: `Bob is still preparing the comparison after ${seconds}s and carries on without this call; use get_bob_comparison with this comparisonId later.`,
        },
        []
      );
    }
    const comparison = outcome.value;
    if (comparison.status === 'failed') {
      const reasons = [comparison.you, comparison.them]
        .map(side => (side ? `${side.url}: ${side.error || 'the read failed'}` : 'one side has no run'))
        .join('; ');
      throw new Error(`Bob could not read either site: ${reasons} (${ref})`);
    }
    return comparisonResult(comparison, bob.baseUrl, input.includeReports === true);
  },
};

export const bobRecheckTool: ToolDefinition = {
  schema: {
    name: 'bob_recheck',
    description:
      'Re-scan one check from a Bob report against the live site, e.g. after a fix, and return the new reading. Reports read signed in cannot be re-checked. Costs no credits and adds the reading to the existing report beside the original; no new report is published. checkId is the id the report shows in backticks beside the check. Re-checks are rate-limited, and a refusal says how long to wait.',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'The run the check belongs to' },
        checkId: { type: 'string', description: 'The check id, as the report shows it in backticks beside the check' },
      },
      required: ['runId', 'checkId'],
    },
  },

  async run(input, context) {
    const bob = requireBob(context);
    const runId = requireRunId(input, 'runId');
    const checkId = requireString(input, 'checkId');
    const run = await bob.client.getRun(runId, context.signal);
    if (run.signedIn === true) throw new Error("This report was run signed in, so it can't be re-checked.");
    context.signal.throwIfAborted();
    const recheck = await bob.client.recheck({ runId, checkId });
    return render({ runId, recheck }, []);
  },
};

export const getBobReportTool: ToolDefinition = {
  schema: {
    name: 'get_bob_report',
    description:
      'Fetch one Bob run by runId: its status (reading, ok or failed), its progress while reading, and once it is ok the report as Markdown with links to the in-app and published reports.',
    parameters: { type: 'object', properties: { runId: RUN_ID_PROPERTY }, required: ['runId'] },
  },

  async run(input, context) {
    const bob = requireBob(context);
    const run = await bob.client.getRun(requireRunId(input, 'runId'), context.signal);
    return render(runSummary(run, bob.baseUrl), [run.reportMarkdown]);
  },
};

export const getBobComparisonTool: ToolDefinition = {
  schema: {
    name: 'get_bob_comparison',
    description:
      "Fetch one Bob comparison by comparisonId: its status, the summary as Markdown once both sides are read, and each side's status and links. Pass a side's runId to get_bob_report for its full report.",
    parameters: {
      type: 'object',
      properties: { comparisonId: { type: 'string', description: 'The comparison id' } },
      required: ['comparisonId'],
    },
  },

  async run(input, context) {
    const bob = requireBob(context);
    const comparison = await bob.client.getComparison(requireRunId(input, 'comparisonId'), context.signal);
    return comparisonResult(comparison, bob.baseUrl, false);
  },
};

function reportRow(row: BobRecentRow, baseUrl: string) {
  if (row.kind === 'comparison') {
    const appUrl = link(baseUrl, `/bob?compare=${encodeURIComponent(row.comparisonId)}`);
    return {
      kind: 'comparison' as const,
      comparisonId: row.comparisonId,
      you: row.you,
      them: row.them,
      createdAt: row.createdAt ?? null,
      appUrl,
    };
  }
  const appUrl = link(baseUrl, `/bob?run=${encodeURIComponent(row.runId)}`);
  return { kind: 'run' as const, runId: row.runId, url: row.url, createdAt: row.createdAt ?? null, appUrl };
}

export const listBobReportsTool: ToolDefinition = {
  schema: {
    name: 'list_bob_reports',
    description:
      "List the user's recent finished Bob reports, newest first: single-site runs (kind 'run') and two-site comparisons (kind 'comparison'), each with its in-app link. Read a run with get_bob_report and its runId, and a comparison with get_bob_comparison and its comparisonId.",
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum reports to return (1-100); the server caps the list' },
      },
    },
  },

  async run(input, context) {
    const bob = requireBob(context);
    const limit = optionalNumber(input, 'limit');
    const rows = await bob.client.listRecent(
      limit === undefined ? undefined : Math.min(100, Math.max(1, Math.floor(limit)))
    );
    return render({ reports: rows.map(row => reportRow(row, bob.baseUrl)) }, []);
  },
};

export const bobRunsLeftTool: ToolDefinition = {
  schema: {
    name: 'bob_runs_left',
    description:
      "How many Bob runs the user can start now under the daily limit, when the next one frees up, and whether the account's credits cover a full read. A comparison uses two runs.",
    parameters: { type: 'object', properties: {} },
  },

  async run(_input, context) {
    const bob = requireBob(context);
    const { organization_id } = await bob.payer();
    return render(await bob.client.getQuota(organization_id), []);
  },
};

export const bobSleep: BobContext['sleep'] = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

export const BOB_TOOLS: readonly ToolDefinition[] = [
  bobReadSiteTool,
  bobCompareSitesTool,
  bobRecheckTool,
  getBobReportTool,
  getBobComparisonTool,
  listBobReportsTool,
  bobRunsLeftTool,
];
