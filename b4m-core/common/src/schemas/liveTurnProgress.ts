import { z } from 'zod';
import { TURN_PHASES } from '../types/entities/SessionTypes';

/**
 * What a running reply is doing, for the client's status line. The client-safe slice of
 * ITurnDiagnostics: fixed labels, a count and a tool's name, never prompt, reply or reasoning text.
 */
export const LiveTurnProgressSchema = z.object({
  phase: z.enum(TURN_PHASES),
  /** Tools running now; `name` only when there is exactly one. */
  tools: z.object({ running: z.number(), name: z.string().optional() }).optional(),
  /** A tool finished and the model has not answered it yet. */
  readingResults: z.boolean().optional(),
  /**
   * The stream is dead, not quiet. `autoRetry`: the server will retry it by itself. `freeRetry`:
   * false once a paid tool ran this turn, since the new attempt may run it again.
   */
  stalled: z.object({ autoRetry: z.boolean(), freeRetry: z.boolean() }).optional(),
});

export type LiveTurnProgress = z.infer<typeof LiveTurnProgressSchema>;
