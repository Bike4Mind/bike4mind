/**
 * Every relay limit in one place. `createRelayServer` accepts overrides so tests can shrink the
 * timers and byte caps; production runs on these values.
 */
export type TokenBucketLimit = {
  burst: number;
  refillPerSecond: number;
};

export type RelayLimits = {
  /** Largest WebSocket message on the wire in either direction, host-side channel prefix included. */
  maxBinaryMessageBytes: number;
  /** Largest control (text) message a peer may send. */
  maxControlMessageBytes: number;
  maxChannelsPerHost: number;
  /** Client sockets one device may hold open at once, across all of the account's hosts. */
  maxClientSocketsPerDevice: number;
  /** Host and client sockets one account may hold open at once on this task. */
  maxSocketsPerAccount: number;
  /** A send that would push a socket's queued bytes past this closes the channel with 4413. */
  maxQueuedBytesPerSocket: number;
  /** Total sockets this task accepts; further upgrades get 503. */
  maxConnections: number;
  pingIntervalMs: number;
  /** Pings in a row a socket may leave unanswered before the relay drops it. */
  maxMissedPings: number;
  /** A socket must present a fresh ticket in a `reauth` message within this window, else 4401. */
  reauthIntervalMs: number;
  /** How often deadlines and the in-memory stores are swept (ms). */
  sweepIntervalMs: number;
  /** Ticket `exp` may be at most this far ahead of the relay clock (seconds). */
  maxTicketLifetimeSeconds: number;
  /** Tolerated clock difference between the backend and the relay (seconds). */
  clockSkewSeconds: number;
  maxTicketLength: number;
  /** Single-use ticket ids remembered until they expire; when full, new tickets are refused. */
  maxTrackedTicketIds: number;
  maxPresenceHostIds: number;
  /** Connection attempts per account (authenticated `sub`). */
  connectAttemptsPerAccount: TokenBucketLimit;
  /** Control messages per socket. */
  controlMessagesPerSocket: TokenBucketLimit;
  /** How long the first pairing socket waits for its peer; matches the pairing secret's lifetime. */
  pairWaitMs: number;
  /** How long a completed pairing pair has to finish before both sockets are closed. */
  pairSessionMs: number;
  /** Pairing rendezvous tracked per task, spent ones included; when full, new ones are refused. */
  maxPairRendezvous: number;
  maxPairRendezvousPerAccount: number;
  /** Bytes and messages one pairing socket may send in total; pairing exchanges a handful of small frames. */
  maxPairBytesPerSocket: number;
  maxPairMessagesPerSocket: number;
  /** Pairing socket attempts per account (authenticated `sub`), on top of the connection limit. */
  pairAttemptsPerAccount: TokenBucketLimit;
};

/** Size of the big-endian channel id that prefixes every binary message on a host socket. */
export const CHANNEL_PREFIX_BYTES = 4;

export const DEFAULT_LIMITS: Readonly<RelayLimits> = Object.freeze({
  // A Noise transport message is at most 65,535 bytes (65,519 plaintext + 16 tag); the 4-byte
  // channel prefix and headroom bring the wire cap to 65,600.
  maxBinaryMessageBytes: 65_600,
  maxControlMessageBytes: 16 * 1024,
  maxChannelsPerHost: 32,
  maxClientSocketsPerDevice: 8,
  maxSocketsPerAccount: 256,
  maxQueuedBytesPerSocket: 4 * 1024 * 1024,
  maxConnections: 20_000,
  pingIntervalMs: 25_000,
  maxMissedPings: 2,
  reauthIntervalMs: 25 * 60_000,
  sweepIntervalMs: 5_000,
  maxTicketLifetimeSeconds: 60,
  clockSkewSeconds: 10,
  maxTicketLength: 4_096,
  maxTrackedTicketIds: 200_000,
  maxPresenceHostIds: 256,
  connectAttemptsPerAccount: Object.freeze({ burst: 30, refillPerSecond: 0.5 }),
  controlMessagesPerSocket: Object.freeze({ burst: 64, refillPerSecond: 10 }),
  pairWaitMs: 5 * 60_000,
  pairSessionMs: 10 * 60_000,
  maxPairRendezvous: 2_000,
  maxPairRendezvousPerAccount: 8,
  maxPairBytesPerSocket: 256 * 1024,
  maxPairMessagesPerSocket: 128,
  pairAttemptsPerAccount: Object.freeze({ burst: 8, refillPerSecond: 0.1 }),
});
