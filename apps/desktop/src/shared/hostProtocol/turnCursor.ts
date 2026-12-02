import { z } from 'zod';

/*
 * Where a session's open turn starts in its event log (since 1.6, host capability `turnCursor`),
 * so a client that starts following a session mid-turn can replay the whole turn from its `start`.
 */

const cursorSchema = z.strictObject({
  epoch: z.string().min(1),
  seq: z.number().int().nonnegative(),
});

export const turnCursorMethods = {
  // `turnStart` is the cursor just before the open turn's `start`: session/subscribe with it as
  // `after` replays the turn so far. Null when no turn is open, so there is nothing to follow.
  'session/turnCursor': {
    params: z.strictObject({ sessionId: z.string().min(1).max(64) }),
    result: z.strictObject({ turnStart: cursorSchema.nullable() }),
  },
} as const;
