import { objectIdSchema } from '../ids';
import { isTransientStatus, type JobKind, type JobStatus } from './types';

/** The last steps of a finished run's trace that come back; the whole trace is in the app. */
export const AGENT_RUN_STEPS_KEPT = 20;
/** Per step, so an observation holding a fetched page cannot swell the result. */
export const AGENT_RUN_STEP_MAX_CHARS = 2_000;

function capStep(step: unknown): unknown {
  const content = (step as { content?: unknown } | null)?.content;
  if (typeof content !== 'string' || content.length <= AGENT_RUN_STEP_MAX_CHARS) return step;
  const cut = content.length - AGENT_RUN_STEP_MAX_CHARS;
  return { ...(step as object), content: `${content.slice(0, AGENT_RUN_STEP_MAX_CHARS)}... [${cut} chars truncated]` };
}

const TERMINAL = new Set(['completed', 'failed', 'aborted']);

interface UpstreamExecution {
  id?: unknown;
  status?: unknown;
  session_id?: unknown;
  answer?: unknown;
  error?: unknown;
  steps?: unknown;
  total_iterations?: unknown;
}

/**
 * Maps GET /api/v1/agent-executions/{id} (AgentExecutionStatusResponseSchema in @bike4mind/common). A run waiting on
 * a permission prompt or paused stays pending, with the notebook it is answered in: no tool answers the prompt.
 */
export function agentRunStatus(body: unknown, baseUrl: string): JobStatus {
  const run = (body ?? {}) as UpstreamExecution;
  const sessionId = typeof run.session_id === 'string' ? run.session_id : null;
  if (run.status === 'completed') {
    const steps = Array.isArray(run.steps) ? run.steps : [];
    return {
      state: 'done',
      result: {
        execution_id: String(run.id ?? ''),
        notebook_id: sessionId,
        untrusted_answer: typeof run.answer === 'string' ? run.answer : '',
        detail: {
          untrusted_steps: steps.slice(-AGENT_RUN_STEPS_KEPT).map(capStep),
          steps_omitted: Math.max(0, steps.length - AGENT_RUN_STEPS_KEPT),
          total_iterations: typeof run.total_iterations === 'number' ? run.total_iterations : null,
        },
      },
    };
  }
  // The route names a denied or unapproved tool in `error`.
  if (run.status === 'failed')
    return { state: 'failed', error: typeof run.error === 'string' && run.error ? run.error : 'The agent run failed.' };
  if (run.status === 'aborted') return { state: 'cancelled' };
  if ((run.status === 'awaiting_permission' || run.status === 'paused') && sessionId) {
    return {
      state: 'pending',
      result: {
        status: run.status,
        web_url: `${baseUrl.replace(/\/+$/, '')}/notebooks/${sessionId}`,
        note: 'The run waits for the user in the app; no tool can answer it. Keep waiting, or stop_job.',
      },
    };
  }
  return { state: 'pending' };
}

export const agentRunJob: JobKind = {
  kind: 'agent_run',
  idSchema: objectIdSchema,
  stopNote: 'Stop requested. A run mid-iteration stops at the end of it and may still finish; wait_for_job shows how.',

  async poll(id, ctx, signal) {
    const res = await ctx.transport.call('getAgentExecution', { params: { id }, signal });
    if (res.status === 404) return { state: 'failed', error: 'Agent run not found.' };
    if (isTransientStatus(res.status)) throw new Error(`agent run lookup returned HTTP ${res.status}`);
    if (res.status !== 200) return { state: 'failed', error: `Agent run lookup was refused with HTTP ${res.status}.` };
    return agentRunStatus(res.json, ctx.baseUrl);
  },

  async stop(id, ctx, signal) {
    // The cancel route returns a finished run unchanged with 200, an earlier abort included, so read it first: a run
    // already finished or gone has nothing left to stop.
    const before = await ctx.transport.call('getAgentExecution', { params: { id }, signal });
    if (before.status === 404) return false;
    if (before.status === 200 && TERMINAL.has(String((before.json as UpstreamExecution | undefined)?.status))) {
      return false;
    }
    const res = await ctx.transport.call('cancelAgentExecution', { params: { id }, signal });
    if (res.status === 404) return false;
    // 202: the run stops at its next iteration boundary.
    if (res.status === 202) return true;
    if (res.status !== 200) throw new Error(`cancelling the agent run returned HTTP ${res.status}`);
    // A run that finished between the two requests comes back unchanged with its own status.
    return (res.json as UpstreamExecution | undefined)?.status === 'aborted';
  },
};
