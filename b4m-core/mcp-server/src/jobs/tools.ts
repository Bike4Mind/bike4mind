import { z } from 'zod';
import { WAIT_BUDGET_SECONDS, type ToolContext } from '../context';
import { envelope, fail, ok, withStatus } from '../results';
import { defineTool } from '../tool';
import { parseJob, type ParsedJob } from './registry';
import type { JobStatus } from './types';

const POLL_START_MS = 1000;
const POLL_MAX_MS = 5000;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** The host supplies the budget, so a non-finite or non-positive value falls back to the transport's cap. */
export const budgetSeconds = (requested: number, ctx: ToolContext) => {
  const cap = WAIT_BUDGET_SECONDS[ctx.kind];
  const host = Number.isFinite(ctx.waitBudgetSeconds) && ctx.waitBudgetSeconds > 0 ? ctx.waitBudgetSeconds : cap;
  return Math.min(requested, host, cap);
};

/** Settles with `work`, or rejects as soon as `signal` aborts, even if `work` never looks at the signal. */
const raceAbort = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('wait budget ended'));
    if (signal.aborted) {
      work.catch(() => {});
      return onAbort();
    }
    signal.addEventListener('abort', onAbort, { once: true });
    const settle =
      <A>(fn: (value: A) => void) =>
      (value: A) => {
        signal.removeEventListener('abort', onAbort);
        fn(value);
      };
    work.then(settle(resolve), settle(reject));
  });

/**
 * Polls `jobs` with backoff until none is pending or `budgetMs` ends, and returns their last statuses in order. A
 * poll that throws is transient: the job stays pending with the error. Shared by wait_for_job and the tools that
 * wait inline for the job they just started.
 */
export async function pollJobs(
  jobs: readonly ParsedJob[],
  budgetMs: number,
  ctx: ToolContext,
  { once = false, retryTransient = false }: { once?: boolean; retryTransient?: boolean } = {}
): Promise<JobStatus[]> {
  const statuses: JobStatus[] = jobs.map(() => ({ state: 'pending' }));
  if (budgetMs <= 0) return statuses;
  const deadline = Date.now() + budgetMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  let delay = POLL_START_MS;
  let canRetry = retryTransient;
  try {
    for (;;) {
      await Promise.all(
        jobs.map(async (job, i) => {
          if (statuses[i].state !== 'pending') return;
          try {
            statuses[i] = await raceAbort(job.kind.poll(job.id, ctx, controller.signal), controller.signal);
          } catch (error) {
            // The budget ended mid-poll: keep what the earlier rounds recorded.
            if (controller.signal.aborted) return;
            statuses[i] = { state: 'pending', error: errorText(error) };
          }
        })
      );
      const left = deadline - Date.now();
      const retry = canRetry && statuses.some(status => status.state === 'pending' && status.error !== undefined);
      if (
        (once && !retry) ||
        !statuses.some(status => status.state === 'pending') ||
        left <= 0 ||
        controller.signal.aborted
      )
        break;
      canRetry = false;
      await sleep(Math.min(delay, left));
      if (controller.signal.aborted || deadline - Date.now() <= 0) break;
      delay = Math.min(delay * 1.5, POLL_MAX_MS);
    }
  } finally {
    clearTimeout(timer);
  }
  return statuses;
}

/** One status read within the call budget, optionally retrying a transient failure once. */
export async function pollOnce(
  job: ParsedJob,
  ctx: ToolContext,
  {
    maxWaitSeconds = WAIT_BUDGET_SECONDS[ctx.kind],
    retryTransient = false,
  }: {
    maxWaitSeconds?: number;
    retryTransient?: boolean;
  } = {}
): Promise<JobStatus> {
  const [status] = await pollJobs([job], budgetSeconds(maxWaitSeconds, ctx) * 1000, ctx, {
    once: true,
    retryTransient,
  });
  return status;
}

/** `kind.stop` inside the call's wait budget. Rejects with the stop's own error, or when the budget ends. */
export async function stopWithBudget(job: ParsedJob, ctx: ToolContext): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetSeconds(WAIT_BUDGET_SECONDS[ctx.kind], ctx) * 1000);
  try {
    return await raceAbort(job.kind.stop(job.id, ctx, controller.signal), controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

const jobStatusSchema = z.object({
  job: z.string(),
  state: z.enum(['pending', 'done', 'failed', 'cancelled']),
  result: z.unknown().optional(),
  error: z.string().optional(),
});

export const waitForJob = defineTool({
  name: 'wait_for_job',
  title: 'Wait for jobs',
  description:
    "Waits up to max_wait_seconds for one or more jobs to finish and returns each one's state. Jobs still running " +
    'come back as pending: call again with the same ids to keep waiting. The wait is capped by the server.',
  toolset: 'jobs',
  scope: null,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    jobs: z.array(z.string().min(1).max(200)).min(1).max(10).describe('Job ids returned by other tools.'),
    max_wait_seconds: z.number().int().min(1).max(WAIT_BUDGET_SECONDS.stdio).default(20),
  },
  outputSchema: envelope(z.object({ jobs: z.array(jobStatusSchema) })),
  async handler({ jobs, max_wait_seconds }, ctx) {
    const parsed: { job: string; parsed: ParsedJob }[] = [];
    for (const job of jobs) {
      const p = parseJob(job);
      if (typeof p === 'string') return fail(p);
      parsed.push({ job, parsed: p });
    }

    const statuses = await pollJobs(
      parsed.map(p => p.parsed),
      budgetSeconds(max_wait_seconds, ctx) * 1000,
      ctx
    );
    const list = parsed.map(({ job }, i) => {
      const { state, result, error } = statuses[i];
      return {
        job,
        state,
        ...(result !== undefined ? { result } : {}),
        ...(error !== undefined ? { error } : {}),
      };
    });
    const settled = list.every(j => j.state !== 'pending');
    return withStatus(settled ? 'done' : 'pending', { jobs: list });
  },
});

export const stopJob = defineTool({
  name: 'stop_job',
  title: 'Stop a job',
  description:
    'Cancels a running job: withdraws a confirmation, stops a chat reply or a function call. For an image job a ' +
    'cancel is requested: on an asynchronous model (such as FLUX) while it renders, else only before it renders; ' +
    'a render already finishing can still complete and be charged, and the result carries a note saying so. A ' +
    'research run or a Bob read cannot be stopped. An agent run mid-iteration stops at the end of it. Stopping a finished, already stopped or unknown job changes nothing and ' +
    'reports not_found.',
  toolset: 'jobs',
  scope: null,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: { job: z.string().min(1).max(200).describe('Job id returned by another tool.') },
  outputSchema: envelope(
    z.object({ job: z.string(), state: z.enum(['cancelled', 'not_found']), note: z.string().optional() })
  ),
  async handler({ job }, ctx) {
    const parsed = parseJob(job);
    if (typeof parsed === 'string') return fail(parsed);
    let stopped: boolean;
    try {
      stopped = await stopWithBudget(parsed, ctx);
    } catch (error) {
      return fail(`Could not stop the job: ${errorText(error)}`);
    }
    const note = stopped ? parsed.kind.stopNote : undefined;
    return ok({ job, state: stopped ? 'cancelled' : 'not_found', ...(note ? { note } : {}) });
  },
});

export const jobTools = [waitForJob, stopJob];
