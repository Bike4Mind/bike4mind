import {
  BOB_UNAVAILABLE,
  bobIdSchema,
  isBobUnavailable,
  parseComparisonView,
  parseRunView,
  toComparison,
  toRun,
} from '../toolsets/bob/shared';
import type { TransportResponse } from '../transport/types';
import { isTransientStatus, readJobTimestamps, StopRefusedError, type JobKind, type JobStatus } from './types';

// Bob has no cancel route: a read ends on its own.
const STOP_REFUSED = 'Bob cannot be stopped; a read ends on its own, usually within a few minutes.';

/** The answer to a lookup that is not a 200, or null to go on and read the body. */
function lookupFailure(res: TransportResponse, what: string): JobStatus | null {
  if (isBobUnavailable(res)) return { state: 'failed', error: BOB_UNAVAILABLE };
  if (res.status === 404) return { state: 'failed', error: `Bob ${what} not found.`, missing: true };
  if (isTransientStatus(res.status)) throw new Error(`Bob ${what} lookup returned HTTP ${res.status}`);
  if (res.status !== 200) return { state: 'failed', error: `Bob ${what} lookup was refused with HTTP ${res.status}.` };
  return null;
}

export const bobRunJob: JobKind = {
  kind: 'bob_run',
  idSchema: bobIdSchema,

  async poll(id, ctx, signal) {
    const res = await ctx.transport.call('getBobRun', { query: { id, view: 'agent' }, signal });
    const failure = lookupFailure(res, 'run');
    if (failure) return failure;
    const run = parseRunView(res.json);
    if (typeof run === 'string') return { state: 'failed', error: run };
    const timestamps = readJobTimestamps(run.createdAt, run.settledAt ?? run.createdAt);
    if (run.status === 'failed') {
      return {
        state: 'failed',
        error: `Bob could not read ${run.url}: ${run.error || 'the read failed'}.`,
        ...timestamps,
      };
    }
    // A read still going carries its progress, so the pending result says how far along it is.
    return { state: run.status === 'ok' ? 'done' : 'pending', result: toRun(run, ctx.baseUrl), ...timestamps };
  },

  async stop() {
    throw new StopRefusedError(STOP_REFUSED);
  },
};

export const bobCompareJob: JobKind = {
  kind: 'bob_compare',
  idSchema: bobIdSchema,

  async poll(id, ctx, signal) {
    const res = await ctx.transport.call('getBobComparison', { query: { id, view: 'agent' }, signal });
    const failure = lookupFailure(res, 'comparison');
    if (failure) return failure;
    const comparison = parseComparisonView(res.json);
    if (typeof comparison === 'string') return { state: 'failed', error: comparison };
    if (comparison.status === 'failed') {
      const reasons = [comparison.you, comparison.them]
        .map(side => (side ? `${side.url}: ${side.error || 'the read failed'}` : 'one side has no run'))
        .join('; ');
      return { state: 'failed', error: `Bob could not read either site: ${reasons}.` };
    }
    return { state: comparison.status === 'ok' ? 'done' : 'pending', result: toComparison(comparison, ctx.baseUrl) };
  },

  async stop() {
    throw new StopRefusedError(STOP_REFUSED);
  },
};
