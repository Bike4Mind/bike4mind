import { CALLABLE_FUNCTION_RESULT_TTL_SECONDS } from '@bike4mind/common';
import { objectIdSchema } from '../ids';
import { isTransientStatus, readJobTimestamps, type JobKind, type JobStatus } from './types';

interface UpstreamCall {
  call_id?: unknown;
  status?: unknown;
  outcome?: unknown;
  output?: unknown;
  error?: unknown;
  problems?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

/**
 * Maps GET /api/v1/functions/calls/{call_id} (GetFunctionCallResponseSchema in @bike4mind/common). `queued`, `running`
 * and any status this build does not know stay pending; a finished call is done only with outcome `ok`.
 */
export function functionCallStatus(body: unknown): JobStatus {
  const call = (body ?? {}) as UpstreamCall;
  if (call.status !== 'finished') return { state: 'pending' };
  if (call.outcome === 'ok')
    return { state: 'done', result: { call_id: String(call.call_id ?? ''), untrusted_output: call.output ?? {} } };
  if (call.outcome === 'cancelled') return { state: 'cancelled' };
  const error = typeof call.error === 'string' && call.error ? call.error : 'The function call failed.';
  const problems =
    Array.isArray(call.problems) && call.problems.length ? ` Problems: ${JSON.stringify(call.problems)}` : '';
  return { state: 'failed', error: `${error} (${String(call.outcome ?? 'unknown')})${problems}` };
}

export const functionCallJob: JobKind = {
  kind: 'function_call',
  idSchema: objectIdSchema,
  taskTtlMs: CALLABLE_FUNCTION_RESULT_TTL_SECONDS * 1000,
  stopNote: 'Cancel requested. A call already finishing keeps its result; wait_for_job shows how it ended.',

  async poll(id, ctx, signal) {
    const res = await ctx.transport.call('getFunctionCall', { params: { call_id: id }, signal });
    if (res.status === 404)
      return { state: 'failed', error: 'Function call not found; results are kept 24 hours.', missing: true };
    if (isTransientStatus(res.status)) throw new Error(`function call lookup returned HTTP ${res.status}`);
    if (res.status !== 200)
      return { state: 'failed', error: `Function call lookup was refused with HTTP ${res.status}.` };
    const call = (res.json ?? {}) as UpstreamCall;
    return { ...functionCallStatus(call), ...readJobTimestamps(call.created_at, call.updated_at) };
  },

  async stop(id, ctx, signal) {
    // The cancel route answers an already-cancelled call exactly like one it just cancelled, so read the call first:
    // a call already finished (cancelled included) or gone has nothing left to stop.
    const before = await ctx.transport.call('getFunctionCall', { params: { call_id: id }, signal });
    if (before.status === 404) return false;
    if (before.status === 200 && (before.json as UpstreamCall | undefined)?.status === 'finished') return false;
    const res = await ctx.transport.call('cancelFunctionCall', { params: { call_id: id }, signal });
    if (res.status === 404) return false;
    if (res.status !== 200) throw new Error(`cancelling the function call returned HTTP ${res.status}`);
    // A call that finished between the two requests comes back unchanged with its own outcome.
    return (res.json as UpstreamCall | undefined)?.outcome === 'cancelled';
  },
};
