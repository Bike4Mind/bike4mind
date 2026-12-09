import { z } from 'zod';
import type { LoopResult, LoopState } from '../loop';

/*
 * Loops, behind the `loops` capability (since 1.6): `/loop` and the loop pill. A host that
 * advertises the capability serves both methods and sends `session/loopChanged`. No host
 * advertised `loops` before they were served, so the name says what it now means.
 *
 * Loops live in the host's memory and end when it restarts, so a client reads `loop/get` when it
 * opens a session and after a resync. `session/loopChanged` carries the session's loop as it now
 * stands, null once it has stopped, so the next one repairs a missed one.
 */

const sessionId = z.string().min(1).max(64);

const loopStateSchema = z.strictObject({
  sessionId: z.string(),
  prompt: z.string(),
  intervalMs: z.number().nullable(),
  phase: z.enum(['scheduled', 'waiting', 'running', 'paused', 'ended']),
  nextRunAt: z.number().nullable(),
  until: z.number().optional(),
  error: z.string().optional(),
  notice: z.string().optional(),
}) satisfies z.ZodType<LoopState>;

const loopResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), state: loopStateSchema.nullable(), notice: z.string().optional() }),
  z.strictObject({ ok: z.literal(false), error: z.string() }),
]) satisfies z.ZodType<LoopResult>;

export const loopMethods = {
  // What the user typed after `/loop`: a start, `stop`, `list` or `help`. A refusal (a bad
  // interval, a session that is gone) is a result, not an error, because the user is entitled to
  // read it back.
  'loop/command': { params: z.strictObject({ sessionId, command: z.string() }), result: loopResultSchema },
  'loop/get': { params: z.strictObject({ sessionId }), result: z.strictObject({ state: loopStateSchema.nullable() }) },
} as const;

export const loopNotifications = {
  'session/loopChanged': { params: z.strictObject({ sessionId: z.string(), state: loopStateSchema.nullable() }) },
} as const;
