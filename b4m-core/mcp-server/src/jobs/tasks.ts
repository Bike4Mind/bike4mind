import { hasTaskClientCapabilityV2, TASKS_EXTENSION_ID_V2 } from '@modelcontextprotocol/ext-tasks/core/v2';
import {
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type ServerExtension,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ToolContext } from '../context';
import { fail, ok } from '../results';
import { parseJob, type ParsedJob } from './registry';
import { pollOnce, stopWithBudget } from './tools';
import { StopRefusedError, type JobKind, type JobState, type JobStatus, type JobTimestamps } from './types';

/** How long a Tasks client should wait between tasks/get calls, in ms. */
export const TASK_POLL_INTERVAL_MS = 2000;
// Match the margin the inline waiter reserves so the start tool stays within the transport's wait budget.
const TASK_START_LOOKUP_SECONDS = 2;

const taskIdParams = z.object({ taskId: z.string() });
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const parseTask = (taskId: string): ParsedJob => {
  const parsed = parseJob(taskId);
  if (typeof parsed === 'string') throw new ProtocolError(ProtocolErrorCode.InvalidParams, parsed);
  return parsed;
};

const TASK_STATUS = {
  pending: 'working',
  done: 'completed',
  failed: 'completed',
  cancelled: 'cancelled',
} as const;

const taskSnapshot = (taskId: string, kind: JobKind, timestamps: JobTimestamps, state: JobState) => ({
  taskId,
  ...timestamps,
  status: TASK_STATUS[state],
  ttlMs: kind.taskTtlMs ?? null,
  pollIntervalMs: TASK_POLL_INTERVAL_MS,
});

/**
 * A job's state as a Tasks V2 task. A failed job is a tool error, so it is `completed` with an isError result:
 * the spec keeps `failed` for JSON-RPC errors. The nested result is decoded by clients as a CallToolResult of
 * 2026-07-28, which needs its own `resultType`; the SDK stamps only the top-level response.
 */
function taskFromStatus(taskId: string, job: ParsedJob, status: JobStatus) {
  if (!status.timestamps)
    throw new ProtocolError(ProtocolErrorCode.InternalError, status.error ?? 'Task timestamps are unavailable.');
  const task = taskSnapshot(taskId, job.kind, status.timestamps, status.taskState ?? status.state);
  if (task.status !== 'completed') return task;
  const result =
    status.state === 'done'
      ? ok(status.result, job.kind.links?.(status.result))
      : fail(status.error ?? 'The job failed.');
  return { ...task, result: { ...result, resultType: 'complete' } };
}

/**
 * The task a start tool's pending `{ status, job }` envelope stands for, or undefined when the result is not one.
 * A `needs_confirmation` envelope stays as it is: the model must relay its confirm_url to the user, and a task
 * would hand that only to status callbacks.
 */
async function taskFromEnvelope(result: Record<string, unknown>, ctx: ToolContext) {
  if (result.isError) return undefined;
  const body = result.structuredContent as { status?: unknown; job?: unknown } | undefined;
  if (body?.status !== 'pending' || typeof body.job !== 'string') return undefined;
  const job = parseJob(body.job);
  if (typeof job === 'string') return undefined;
  const status = await pollOnce(job, ctx, { maxWaitSeconds: TASK_START_LOOKUP_SECONDS });
  if (status.missing || !status.timestamps) return undefined;
  return taskSnapshot(body.job, job.kind, status.timestamps, status.taskState ?? status.state);
}

function requireTasksCapability(envelope: unknown): void {
  if (hasTaskClientCapabilityV2({ _meta: envelope })) return;
  throw new MissingRequiredClientCapabilityError({
    requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID_V2]: {} } },
  });
}

/**
 * The `io.modelcontextprotocol/tasks` extension (2026-07-28) over the job registry. For a client that declares it
 * on the request, a tool call can return a task once the source job and its stored timestamps are confirmed.
 * `tasks/get` polls once and `tasks/cancel` stops it through the same job registry as wait_for_job and stop_job.
 * Every poll runs under the caller's own credential. If the initial lookup cannot confirm the task, or Tasks
 * is unavailable to the client, the tool returns the original `{ status, job }` envelope.
 */
export function createJobTasksExtension(ctx: ToolContext): ServerExtension {
  return {
    id: TASKS_EXTENSION_ID_V2,
    setup(ext) {
      ext.use('tools/call', async (request, reqCtx, next) => {
        const result = await next(request, reqCtx);
        if (!hasTaskClientCapabilityV2({ _meta: reqCtx.mcpReq.envelope })) return result;
        const task = await taskFromEnvelope(result, ctx);
        return task ? { ...task, resultType: 'task' } : result;
      });

      ext.setRequestHandler('tasks/get', { params: taskIdParams }, async ({ taskId }, reqCtx) => {
        requireTasksCapability(reqCtx.mcpReq.envelope);
        const job = parseTask(taskId);
        const status = await pollOnce(job, ctx, { retryTransient: true });
        // The spec reserves Invalid params for a task that does not exist; a job that ran and failed stays a tool error.
        if (status.missing) throw new ProtocolError(ProtocolErrorCode.InvalidParams, status.error ?? 'Task not found.');
        return { ...taskFromStatus(taskId, job, status), resultType: 'complete' };
      });

      // Cancellation is eventually consistent: a stop that finds the job already finished is still acknowledged.
      ext.setRequestHandler('tasks/cancel', { params: taskIdParams }, async ({ taskId }, reqCtx) => {
        requireTasksCapability(reqCtx.mcpReq.envelope);
        const job = parseTask(taskId);
        try {
          await stopWithBudget(job, ctx);
        } catch (error) {
          // A kind's refusal is the caller's to act on; a budget timeout or upstream error is the server's.
          const code =
            error instanceof StopRefusedError ? ProtocolErrorCode.InvalidParams : ProtocolErrorCode.InternalError;
          throw new ProtocolError(code, `Could not cancel the task: ${errorText(error)}`);
        }
        return { resultType: 'complete' };
      });
    },
  };
}
