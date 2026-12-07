import { z } from 'zod';
import { backgroundProcessPayloadSchema } from './payloads';

/*
 * Background processes, behind the `backgroundControl` capability (since 1.6): the commands a
 * session left running with `bash_background`, and the foreground command a user moves there. A
 * host that advertises the capability serves all three methods; stopping one is `background/stop`.
 *
 * Output and status of a process in a subscribed session still arrive as the `background-output`
 * and `background-status` session stream events. `background/changed` is for a client that holds
 * no subscription: it carries the session's list as it now stands, so the next one repairs a
 * missed one, and a client reads `background/list` on connect.
 */

const sessionId = z.string().min(1).max(64);
const processId = z.string().min(1).max(64);
const callId = z.string().min(1).max(256);

export const backgroundMethods = {
  // Running and recently finished, oldest first. Nothing is persisted: a host restart empties it.
  'background/list': {
    params: z.strictObject({ sessionId }),
    result: z.strictObject({ processes: z.array(backgroundProcessPayloadSchema) }),
  },
  // Output since `cursor`; with no cursor, the newest retained tail. `cursor` in the result is
  // where the next read starts, and `missed` counts characters the host's cap dropped before
  // this one read them. An unknown process fails with processNotFound.
  'background/read': {
    params: z.strictObject({ sessionId, processId, cursor: z.number().int().nonnegative().optional() }),
    result: z.strictObject({
      process: backgroundProcessPayloadSchema,
      text: z.string(),
      cursor: z.number().int().nonnegative(),
      missed: z.number().int().nonnegative(),
    }),
  },
  // Keyed on the tool call that is waiting on the command. A refusal (the command finished a
  // moment before, or the background cap turned it away) is a result, not an error.
  'background/moveToBackground': {
    params: z.strictObject({ sessionId, callId }),
    result: z.discriminatedUnion('ok', [
      z.strictObject({ ok: z.literal(true), process: backgroundProcessPayloadSchema }),
      z.strictObject({ ok: z.literal(false), message: z.string() }),
    ]),
  },
} as const;

export const backgroundNotifications = {
  'background/changed': {
    params: z.strictObject({ sessionId: z.string(), processes: z.array(backgroundProcessPayloadSchema) }),
  },
} as const;
