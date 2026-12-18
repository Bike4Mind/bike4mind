import { z } from 'zod';
import { CHANNEL_PREFIX_BYTES } from './limits.ts';

/**
 * Relay wire protocol `b4m-relay.v1`. Control messages are WebSocket text frames holding JSON;
 * data are binary frames the relay never parses beyond the host-side channel prefix. Adding a
 * message type means a new subprotocol version: unknown or malformed control messages close the
 * socket with 1002.
 */

export const RELAY_SUBPROTOCOL = 'b4m-relay.v1';
export const TICKET_SUBPROTOCOL_PREFIX = 'ticket.';

export const CloseCode = {
  normal: 1000,
  goingAway: 1001,
  protocolError: 1002,
  invalidPayload: 1007,
  tooBig: 1009,
  internalError: 1011,
  tryAgainLater: 1013,
  /** Reauth missing, late, invalid, or for another identity. */
  unauthorized: 4401,
  /** The host this client asked for is not connected, or left. */
  hostOffline: 4404,
  /** A newer socket for the same (account, host) replaced this one. */
  replaced: 4409,
  /** A pairing rendezvous ran past its wait or session time. */
  pairExpired: 4410,
  /** The pairing code already has two sockets, or was used by a pair that has since left. */
  pairBusy: 4411,
  /** The other side of a pairing rendezvous left. */
  pairPeerLeft: 4412,
  /** The peer did not drain its socket fast enough; it resumes by cursor after reconnecting. */
  backpressure: 4413,
  /** Over a per-host, per-device or per-socket limit. */
  limit: 4429,
} as const;

/** App-defined close codes a host may forward to a client when it closes that client's channel. */
const forwardableCloseCode = z.number().int().min(4000).max(4999);

export const MAX_CHANNEL_ID = 0xffff_ffff;
const channelIdSchema = z.number().int().min(1).max(MAX_CHANNEL_ID);
/** Lowercase or uppercase hex UUID, as `crypto.randomUUID()` and the backend produce. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Normalized to lowercase so routing keys and comparisons never depend on the sender's casing.
export const uuidSchema = z
  .string()
  .regex(UUID_PATTERN)
  .transform(value => value.toLowerCase());

const pingMessage = z.object({ t: z.literal('ping') }).strict();
const reauthMessage = z.object({ t: z.literal('reauth'), ticket: z.string().min(1) }).strict();

export const hostControlMessage = z.discriminatedUnion('t', [
  pingMessage,
  reauthMessage,
  z.object({ t: z.literal('close'), ch: channelIdSchema, code: forwardableCloseCode.optional() }).strict(),
]);
export type HostControlMessage = z.infer<typeof hostControlMessage>;

export const clientControlMessage = z.discriminatedUnion('t', [
  pingMessage,
  reauthMessage,
  z.object({ t: z.literal('presence'), hostIds: z.array(uuidSchema) }).strict(),
]);
export type ClientControlMessage = z.infer<typeof clientControlMessage>;

export const pairControlMessage = z.discriminatedUnion('t', [pingMessage, reauthMessage]);
export type PairControlMessage = z.infer<typeof pairControlMessage>;

/** Messages the relay sends. Built only through these helpers so the shapes stay in one place. */
export const outbound = {
  open: (ch: number, deviceId: string) => JSON.stringify({ t: 'open', ch, deviceId }),
  close: (ch: number, code: number) => JSON.stringify({ t: 'close', ch, code }),
  hostOffline: () => JSON.stringify({ t: 'hostOffline' }),
  presence: (online: readonly string[]) => JSON.stringify({ t: 'presence', online }),
  pong: () => JSON.stringify({ t: 'pong' }),
  reauthOk: () => JSON.stringify({ t: 'reauthOk' }),
  /** To both pairing sockets once the second one joined; binary frames flow only after it. */
  paired: () => JSON.stringify({ t: 'paired' }),
} as const;

export function parseControl<T>(schema: z.ZodType<T>, data: Buffer): T | undefined {
  let json: unknown;
  try {
    json = JSON.parse(data.toString('utf8'));
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/** `[ch:u32be][payload]`, the only framing the relay adds; one copy per client-to-host message. */
export function prefixChannel(ch: number, payload: Buffer): Buffer {
  const framed = Buffer.allocUnsafe(CHANNEL_PREFIX_BYTES + payload.length);
  framed.writeUInt32BE(ch, 0);
  payload.copy(framed, CHANNEL_PREFIX_BYTES);
  return framed;
}

/** Splits a host frame into its channel id and an unprefixed view of the payload (no copy). */
export function splitChannel(framed: Buffer): { ch: number; payload: Buffer } | undefined {
  if (framed.length < CHANNEL_PREFIX_BYTES) return undefined;
  return { ch: framed.readUInt32BE(0), payload: framed.subarray(CHANNEL_PREFIX_BYTES) };
}

/**
 * Reads the subprotocol offer: `b4m-relay.v1` must be present and exactly one `ticket.<jws>` entry.
 * Returns undefined for anything else, so a missing or doubled ticket is refused the same way.
 */
export function readSubprotocolOffer(header: string | undefined): { ticket: string } | undefined {
  if (!header) return undefined;
  const offered = header.split(',').map(entry => entry.trim());
  if (!offered.includes(RELAY_SUBPROTOCOL)) return undefined;
  const tickets = offered.filter(entry => entry.startsWith(TICKET_SUBPROTOCOL_PREFIX));
  if (tickets.length !== 1) return undefined;
  const ticket = tickets[0]?.slice(TICKET_SUBPROTOCOL_PREFIX.length);
  return ticket ? { ticket } : undefined;
}
