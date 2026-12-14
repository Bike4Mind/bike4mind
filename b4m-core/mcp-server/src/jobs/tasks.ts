import { hasTaskClientCapabilityV2, TASKS_EXTENSION_ID_V2 } from '@modelcontextprotocol/ext-tasks/core/v2';
import { ProtocolError, ProtocolErrorCode, type ServerExtension } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ToolContext } from '../context';
import { fail, ok } from '../results';
import { parseJob, type ParsedJob } from './registry';
import { pollOnce, stopWithBudget } from './tools';
import type { JobStatus } from './types';

/** How long a Tasks client should wait between tasks/get calls, in ms. */
export const TASK_POLL_INTERVAL_MS = 2000;

const taskIdParams = z.object({ taskId: z.string() });
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const parseTask = (taskId: string): ParsedJob => {
  const parsed = parseJob(taskId);
  if (typeof parsed === 'string') throw new ProtocolError(ProtocolErrorCode.InvalidParams, parsed);
  return parsed;
};

// No task store: the job string is the task, so neither timestamp survives between requests and both read "now".
const taskBase = (taskId: string, statusMessage?: string) => {
  const now = new Date().toISOString();
  return {
    taskId,
    createdAt: now,
    lastUpdatedAt: now,
    ttlMs: null,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
    ...(statusMessage ? { statusMessage } : {}),
  };
};

/**
 * A job's state as a Tasks V2 task. A failed job is a tool error, so it is `completed` with an isError result:
 * the spec keeps `failed` for JSON-RPC errors.
 */
function taskFromStatus(taskId: string, status: JobStatus) {
  switch (status.state) {
    case 'done':
      return { ...taskBase(taskId), status: 'completed', result: ok(status.result) };
    case 'failed':
      return { ...taskBase(taskId), status: 'completed', result: fail(status.error ?? 'The job failed.') };
    case 'cancelled':
      return { ...taskBase(taskId), status: 'cancelled' };
    default:
      return {
        ...taskBase(taskId, status.error ? `Still running; the last check failed: ${status.error}` : undefined),
        status: 'working',
      };
  }
}

/** The task a start tool's `{ status, job }` envelope stands for, or undefined when the result is not one. */
function taskFromEnvelope(result: Record<string, unknown>) {
  if (result.isError) return undefined;
  const body = result.structuredContent as { status?: unknown; job?: unknown; confirm_url?: unknown } | undefined;
  if (typeof body?.job !== 'string' || typeof parseJob(body.job) === 'string') return undefined;
  if (body.status === 'pending') return { ...taskBase(body.job), status: 'working' };
  if (body.status === 'needs_confirmation' && typeof body.confirm_url === 'string')
    return { ...taskBase(body.job, `Waiting for the user to approve at ${body.confirm_url}`), status: 'working' };
  return undefined;
}

/**
 * The `io.modelcontextprotocol/tasks` extension (2026-07-28) over the job registry. For a client that declares it
 * on the request, a tool call that starts a job answers with a task whose id is the job string; `tasks/get` polls it
 * once and `tasks/cancel` stops it, through the same `JobKind` poll and stop as wait_for_job and stop_job. Nothing
 * is stored, and every poll runs under the caller's own credential. A client without the extension still gets the
 * `{ status, job }` envelope.
 */
export function createJobTasksExtension(ctx: ToolContext): ServerExtension {
  return {
    id: TASKS_EXTENSION_ID_V2,
    setup(ext) {
      ext.use('tools/call', async (request, reqCtx, next) => {
        const result = await next(request, reqCtx);
        if (!hasTaskClientCapabilityV2({ _meta: reqCtx.mcpReq.envelope })) return result;
        const task = taskFromEnvelope(result);
        return task ? { ...task, resultType: 'task' } : result;
      });

      ext.setRequestHandler('tasks/get', { params: taskIdParams }, async ({ taskId }) => ({
        ...taskFromStatus(taskId, await pollOnce(parseTask(taskId), ctx)),
        resultType: 'complete',
      }));

      // Cancellation is eventually consistent: a stop that finds the job already finished is still acknowledged.
      ext.setRequestHandler('tasks/cancel', { params: taskIdParams }, async ({ taskId }) => {
        const job = parseTask(taskId);
        try {
          await stopWithBudget(job, ctx);
        } catch (error) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Could not cancel the task: ${errorText(error)}`);
        }
        return { resultType: 'complete' };
      });
    },
  };
}
