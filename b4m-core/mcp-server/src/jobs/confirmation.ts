import { isObjectId, uuidSchema } from '../ids';
import { isTransientStatus, type JobKind, type JobStatus } from './types';

// GET /api/v1/mcp-confirmations/{id} (mcpConfirmations.contract.ts in @bike4mind/common). `executing`, and any
// status this build does not know, stay pending.
const STATE: Record<string, JobStatus['state']> = {
  pending: 'pending',
  approved: 'done',
  failed: 'failed',
  declined: 'failed',
  expired: 'failed',
  withdrawn: 'cancelled',
};

/** An approved agent run (agentRunConfirmation.ts on the server) names the run it started: wait on it next. */
function withNextJob(json: unknown): unknown {
  const body = json as { operation?: unknown; result?: { execution_id?: unknown } } | undefined;
  const executionId = body?.result?.execution_id;
  if (body?.operation !== 'startAgentExecution' || !isObjectId(executionId)) return json;
  return { ...body, next_job: `agent_run:${executionId}` };
}

export const confirmationJob: JobKind = {
  kind: 'confirmation',
  idSchema: uuidSchema,

  async poll(id, ctx, signal) {
    const res = await ctx.transport.call('getMcpConfirmation', { params: { id }, signal });
    if (res.status === 404)
      return { state: 'failed', error: 'Confirmation not found or already expired.', missing: true };
    if (isTransientStatus(res.status)) throw new Error(`confirmation lookup returned HTTP ${res.status}`);
    if (res.status < 200 || res.status >= 300) {
      return { state: 'failed', error: `Confirmation lookup was refused with HTTP ${res.status}.` };
    }
    const body = (res.json ?? {}) as { status?: unknown; error?: unknown; error_code?: unknown };
    const state = typeof body.status === 'string' ? (STATE[body.status] ?? 'pending') : 'pending';
    const code = typeof body.error_code === 'string' && body.error_code ? ` (${body.error_code})` : '';
    const reason = typeof body.error === 'string' && body.error ? ` ${body.error}${code}` : code;
    return {
      state,
      ...(state === 'failed' ? { error: `Confirmation ${String(body.status)}.${reason}` } : {}),
      result: withNextJob(res.json),
    };
  },

  async stop(id, ctx, signal) {
    const res = await ctx.transport.call('withdrawMcpConfirmation', { params: { id }, signal });
    // 404: no such action. 409: it was already answered, withdrawn or expired, so nothing is left to stop.
    if (res.status === 404 || res.status === 409) return false;
    if (res.status < 200 || res.status >= 300)
      throw new Error(`withdrawing the confirmation returned HTTP ${res.status}`);
    return true;
  },
};
