import type { TicketFailureReason } from './ticket.ts';

/**
 * The relay logs routing metadata only: who connected to what, for how long, how it ended, and
 * byte and message counts. Payloads, tickets, tokens, claim values other than the ids below, and
 * peer addresses are never logged. The event types are closed so a new field is a reviewed change.
 */
export type SocketRole = 'host' | 'client' | 'pair';

type Identity = {
  role: SocketRole;
  userId: string;
  /** Absent on pairing sockets, and the rendezvous id is never logged. */
  hostId?: string;
  /** Present on client sockets, and on pairing sockets whose ticket carries one. */
  deviceId?: string;
};

export type ConnectEvent = Identity & { event: 'connect' };

export type DisconnectEvent = Identity & {
  event: 'disconnect';
  code: number;
  initiator: 'relay' | 'peer';
  durationMs: number;
  bytesIn: number;
  bytesOut: number;
  messagesIn: number;
  messagesOut: number;
};

export type RejectReason =
  | TicketFailureReason
  | 'unknownPath'
  | 'badRequest'
  | 'noTicket'
  | 'rateLimited'
  | 'accountLimit'
  | 'atCapacity'
  | 'draining'
  | 'notConfigured';

/** An upgrade refused before a socket existed. `userId` only once the ticket has verified. */
export type RejectEvent = {
  event: 'reject';
  status: number;
  reason: RejectReason;
  userId?: string;
};

export type LifecycleEvent =
  | { event: 'listening'; port: number; ticketKeys: number }
  | { event: 'draining'; sockets: number }
  | { event: 'stopped' };

export type RelayLogEvent = ConnectEvent | DisconnectEvent | RejectEvent | LifecycleEvent;

export type RelayLogger = (event: RelayLogEvent) => void;

/** One JSON line per event on stdout, for the container log driver. */
export const stdoutLogger: RelayLogger = event => {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
};
