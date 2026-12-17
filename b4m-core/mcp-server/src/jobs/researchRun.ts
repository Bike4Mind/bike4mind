import { z } from 'zod';
import { toRun } from '../toolsets/research/shared';
import { isTransientStatus, readJobTimestamps, StopRefusedError, type JobKind, type JobStatus } from './types';

/** `<lakeId>.<runId>`: a run is read under its lake (GET /api/v1/data-lakes/{id}/research/runs/{run_id}). */
const ID_RE = /^([0-9a-f]{24})\.([0-9a-f]{24})$/i;
export const researchRunId = (lakeId: string, runId: string) => `${lakeId}.${runId}`;

export function researchRunStatus(body: unknown): JobStatus {
  const run = ((body ?? {}) as { data?: Record<string, unknown> }).data ?? {};
  // Same shape as run_research's inline result.
  if (run.status === 'completed') return { state: 'done', result: toRun(run, false) };
  if (run.status === 'failed')
    return { state: 'failed', error: typeof run.failure_reason === 'string' ? run.failure_reason : 'The run failed.' };
  return { state: 'pending' };
}

export const researchRunJob: JobKind = {
  kind: 'research_run',
  idSchema: z.string().regex(ID_RE, 'expected <lake_id>.<run_id>'),

  async poll(id, ctx, signal) {
    const [, lakeId, runId] = ID_RE.exec(id)!;
    const res = await ctx.transport.call('getDataLakeResearchRun', { params: { id: lakeId, run_id: runId }, signal });
    if (res.status === 404) return { state: 'failed', error: 'Research run not found.', missing: true };
    if (isTransientStatus(res.status)) throw new Error(`research run lookup returned HTTP ${res.status}`);
    if (res.status !== 200)
      return { state: 'failed', error: `Research run lookup was refused with HTTP ${res.status}.` };
    const run = (res.json as { data?: Record<string, unknown> } | undefined)?.data;
    return {
      ...researchRunStatus(res.json),
      ...readJobTimestamps(run?.created_at, run?.completed_at ?? run?.started_at ?? run?.created_at),
    };
  },

  // There is no cancel route: a run ends on its own at its result, proposal or spend limits.
  async stop() {
    throw new StopRefusedError(
      'a research run cannot be stopped; it ends at its own limits (cost_ceiling_micro_usd caps spend)'
    );
  },
};
