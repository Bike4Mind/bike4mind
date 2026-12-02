import { z } from 'zod';

/*
 * Where a session's open turn starts in its event log (since 1.6, host capability `turnCursor`),
 * so a client that starts following a session mid-turn can replay the whole turn from its `start`.
 */

const cursorSchema = z.strictObject({
  epoch: z.string().min(1),
  seq: z.number().int().nonnegative(),
});

/**
 * `turnStart` is the cursor just before the open turn's `start`: session/subscribe with it as
 * `after` replays the turn so far.
 * - `preparing`: the turn is being set up and no reply has started; its `start` is still to come.
 * - `replying`: a reply is running; `startedAt` is when the host opened it (ms since the epoch, the
 *   host's clock), so a client that joins late can still time the reply from its real start.
 */
const openTurnSchema = z.discriminatedUnion('phase', [
  z.strictObject({ phase: z.literal('preparing'), turnStart: cursorSchema }),
  z.strictObject({
    phase: z.literal('replying'),
    turnStart: cursorSchema,
    startedAt: z.number().int().nonnegative(),
  }),
]);

export type OpenTurn = z.infer<typeof openTurnSchema>;

export const turnCursorMethods = {
  // `turn` is null when no turn is open, so there is nothing to follow.
  'session/turnCursor': {
    params: z.strictObject({ sessionId: z.string().min(1).max(64) }),
    result: z.strictObject({ turn: openTurnSchema.nullable() }),
  },
} as const;
