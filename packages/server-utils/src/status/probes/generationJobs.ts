import { GenerationJobModel } from '@bike4mind/database';
import { TERMINAL_GENERATION_JOB_STATES, type GenerationJobErrorCode, type GenerationJobKind } from '@bike4mind/common';
import type { GenerationJobCounts, ProbeResult, StatusProbe } from '../registry';

export const GENERATION_WINDOW_MS = 30 * 60_000;
/** Below this many finished jobs the ratio says nothing. */
export const GENERATION_MIN_FINISHED = 10;
/** One requester with a revoked key or a bad prompt must not move the row. */
export const GENERATION_MIN_FAILING_USERS = 3;
export const GENERATION_DEGRADED_RATIO = 0.2;
export const GENERATION_FAIL_RATIO = 0.5;
/** A finished job whose terminal handling has not stamped yet is still in flight, not stuck. */
export const GENERATION_UNHANDLED_GRACE_MS = 2 * 60_000;
const QUERY_MAX_TIME_MS = 4_000;
/** Under the tick's own per-probe timeout, which would read as an outage. */
export const GENERATION_READ_DEADLINE_MS = 6_000;

/** The media row is gated on the BFL image backend, so only image jobs on it are judged. */
export const GENERATION_PROBE_KINDS: readonly GenerationJobKind[] = ['image'];
export const GENERATION_PROBE_PROVIDERS: readonly string[] = ['bfl'];

/** Failures the requester caused or chose, which say nothing about the platform. */
const REQUESTER_FAULT_CODES: readonly GenerationJobErrorCode[] = [
  'content_blocked',
  'account_blocked',
  'input_image_not_found',
  'output_too_large',
  'unsupported_input',
  'cancelled',
];
/** A 4xx from the provider blames the request, except these two, which blame the provider's load. */
const RETRYABLE_CLIENT_STATUSES: readonly number[] = [408, 429];

function isClientFaultStatus(status: number | null | undefined): boolean {
  return typeof status === 'number' && status >= 400 && status < 500 && !RETRYABLE_CLIENT_STATUSES.includes(status);
}

export function isPlatformFailure(code: string | null | undefined, providerStatus?: number | null): boolean {
  return !REQUESTER_FAULT_CODES.includes(code as GenerationJobErrorCode) && !isClientFaultStatus(providerStatus);
}

export interface GenerationRatioVerdict {
  outcome: 'ok' | 'degraded' | 'fail';
  finished: number;
  ratio: number | null;
}

/** Strictly above a threshold trips it; too few jobs, or failures from too few requesters, never do. */
export function evaluateGenerationRatio(counts: GenerationJobCounts): GenerationRatioVerdict {
  const finished = counts.succeeded + counts.failed;
  if (finished < GENERATION_MIN_FINISHED) return { outcome: 'ok', finished, ratio: null };
  const ratio = counts.failed / finished;
  let outcome: GenerationRatioVerdict['outcome'] = 'ok';
  if (ratio > GENERATION_FAIL_RATIO) outcome = 'fail';
  else if (ratio > GENERATION_DEGRADED_RATIO) outcome = 'degraded';
  if (outcome !== 'ok' && counts.failedUsers < GENERATION_MIN_FAILING_USERS) outcome = 'ok';
  return { outcome, finished, ratio };
}

// Both branches use the { state, terminalHandledAt, updatedAt } index. A terminal job whose handling
// never stamped counts as a failure whatever its own outcome, because the settlement step is what died.
export function generationCountsPipeline(nowMs: number, windowMs: number) {
  const since = new Date(nowMs - windowMs);
  const handledBefore = new Date(nowMs - GENERATION_UNHANDLED_GRACE_MS);
  const status = '$error.providerStatus';
  const clientFault = {
    $and: [{ $gte: [status, 400] }, { $lt: [status, 500] }, { $not: [{ $in: [status, RETRYABLE_CLIENT_STATUSES] }] }],
  };
  const requesterFault = { $or: [{ $in: ['$error.code', REQUESTER_FAULT_CODES] }, clientFault] };
  return [
    {
      $match: {
        kind: { $in: GENERATION_PROBE_KINDS },
        'payload.providerId': { $in: GENERATION_PROBE_PROVIDERS },
        $or: [
          { state: { $in: ['succeeded', 'failed'] }, terminalHandledAt: { $gte: since } },
          {
            state: { $in: TERMINAL_GENERATION_JOB_STATES },
            terminalHandledAt: null,
            updatedAt: { $gte: since, $lte: handledBefore },
          },
        ],
      },
    },
    {
      $addFields: {
        verdict: {
          $switch: {
            branches: [
              { case: { $eq: [{ $ifNull: ['$terminalHandledAt', null] }, null] }, then: 'failed' },
              { case: { $eq: ['$state', 'succeeded'] }, then: 'succeeded' },
              { case: requesterFault, then: 'ignored' },
            ],
            default: 'failed',
          },
        },
      },
    },
    { $match: { verdict: { $ne: 'ignored' } } },
    { $group: { _id: { verdict: '$verdict', user: '$requestedBy' }, jobs: { $sum: 1 } } },
    { $group: { _id: '$_id.verdict', jobs: { $sum: '$jobs' }, users: { $sum: 1 } } },
  ];
}

export async function readGenerationJobCounts(windowMs: number, nowMs: number): Promise<GenerationJobCounts> {
  const rows = await GenerationJobModel.aggregate<{ _id: 'succeeded' | 'failed'; jobs: number; users: number }>(
    generationCountsPipeline(nowMs, windowMs) as never[]
  ).option({ maxTimeMS: QUERY_MAX_TIME_MS });
  const counts: GenerationJobCounts = { succeeded: 0, failed: 0, failedUsers: 0 };
  for (const row of rows) {
    if (row._id === 'succeeded') counts.succeeded = row.jobs;
    else {
      counts.failed = row.jobs;
      counts.failedUsers = row.users;
    }
  }
  return counts;
}

/** The read's own deadline and the tick's abort both end the wait, so a database wait never reads as an outage. */
function readWithin<T>(read: Promise<T>, signal: AbortSignal | undefined): Promise<T | 'timeout'> {
  if (signal?.aborted) return Promise.resolve('timeout');
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      done();
      resolve('timeout');
    };
    const timer = setTimeout(onAbort, GENERATION_READ_DEADLINE_MS);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    read.then(
      value => {
        done();
        resolve(value);
      },
      error => {
        done();
        reject(error);
      }
    );
  });
}

export const generationJobsProbe: StatusProbe = {
  key: 'jobs.generation',
  componentKey: 'media',
  tier: 'public',
  intervalSec: 300,
  hysteresis: { fail: 2, recover: 2 },
  failImpact: 'partial',
  async run(ctx): Promise<ProbeResult> {
    if (!ctx.generationJobs) return { outcome: 'skipped', errorClass: 'not_configured' };
    const start = ctx.nowMs();
    let counts: GenerationJobCounts | 'timeout';
    try {
      counts = await readWithin(
        Promise.resolve().then(() => ctx.generationJobs!.counts(GENERATION_WINDOW_MS, start)),
        ctx.signal
      );
    } catch {
      return { outcome: 'skipped', errorClass: 'query_failed' };
    }
    if (counts === 'timeout') return { outcome: 'skipped', errorClass: 'query_timeout' };
    const verdict = evaluateGenerationRatio(counts);
    const latencyMs = ctx.nowMs() - start;
    if (verdict.outcome === 'ok') return { outcome: 'ok', latencyMs };
    return {
      outcome: verdict.outcome,
      latencyMs,
      errorClass: 'generation_failure_ratio',
      errorDetail: `${counts.failed} of ${verdict.finished} finished generation jobs failed in the last ${GENERATION_WINDOW_MS / 60_000} minutes`,
    };
  },
};
