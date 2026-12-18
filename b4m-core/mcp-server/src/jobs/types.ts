import { z } from 'zod';
import type { ToolContext } from '../context';
import type { ResourceLink } from '../results';

export type JobState = 'pending' | 'done' | 'failed' | 'cancelled';

const jobTimestampsSchema = z.object({
  createdAt: z.iso.datetime({ offset: true }),
  lastUpdatedAt: z.iso.datetime({ offset: true }),
});

export type JobTimestamps = z.infer<typeof jobTimestampsSchema>;

export interface JobStatus {
  state: JobState;
  result?: unknown;
  error?: string;
  /** With `failed`: the upstream has no such job (404), as opposed to a job that ran and failed. */
  missing?: true;
  /** A stopped chat retains its historical failure result in wait_for_job and has a cancelled Task state. */
  taskState?: 'cancelled';
  /** Stored job times, available on a successful read of a job with lifecycle metadata. */
  timestamps?: JobTimestamps;
}

export function readJobTimestamps(createdAt: unknown, lastUpdatedAt: unknown): Pick<JobStatus, 'timestamps'> {
  const parsed = jobTimestampsSchema.safeParse({ createdAt, lastUpdatedAt });
  return parsed.success ? { timestamps: parsed.data } : {};
}

/** One kind of long-running work. A job is the opaque string `<kind>:<id>`. */
export interface JobKind {
  kind: string;
  idSchema: z.ZodType<string>;
  /**
   * Reads the job's state. Return `failed` only for a definitive answer; throw for a transient one (transport error,
   * 429, 5xx) and the wait loop keeps the job pending. `signal` aborts at the wait deadline: forward it to the transport.
   */
  poll(id: string, ctx: ToolContext, signal: AbortSignal): Promise<JobStatus>;
  /** Cancels the work and returns whether anything was cancelled. Idempotent: a finished or missing job is not an error. */
  stop(id: string, ctx: ToolContext, signal: AbortSignal): Promise<boolean>;
  /** Shown with a `cancelled` stop when the cancel is only requested and the work may still finish. */
  stopNote?: string;
  /** Fixed retention of the job's polling resource, measured from creation. */
  taskTtlMs?: number;
  /** Content links for a `done` result, so a result read later carries what the inline one did. */
  links?(result: unknown): ResourceLink[];
}

/** Thrown by `stop` when the kind refuses to stop the job, as opposed to failing to reach the upstream. */
export class StopRefusedError extends Error {}

// Retryable by definition: request timeout, too early, rate limited, server error.
export const isTransientStatus = (status: number) =>
  status === 408 || status === 425 || status === 429 || status >= 500;
