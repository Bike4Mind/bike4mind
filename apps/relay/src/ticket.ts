import { type KeyObject, verify as verifySignature } from 'node:crypto';
import { z } from 'zod';
import { UUID_PATTERN } from './protocol.ts';

/**
 * Relay tickets: compact JWS, ES256, minted by the backend with a key only it holds. The relay holds
 * the public half (one or more, so the signing key can rotate) and checks signature, expiry, the
 * environment audience, and the role/host binding of the endpoint the socket asked for. Every check
 * fails closed. Errors carry an enumerated reason only, never the ticket or any claim value.
 */

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const ES256_SIGNATURE_BYTES = 64;

export const TICKET_ROLES = ['host', 'client', 'pair'] as const;
export type TicketRole = (typeof TICKET_ROLES)[number];

const uuidSchema = z.string().regex(UUID_PATTERN);

const headerSchema = z
  .looseObject({
    alg: z.literal('ES256'),
    typ: z.string().optional(),
    kid: z.string().optional(),
  })
  // RFC 7515 4.1.11: a `crit` header names extensions the verifier must understand; we support none.
  .refine(header => !('crit' in header), { message: 'crit' });

const claimsSchema = z.object({
  // Printable ASCII only: the relay joins ids into routing keys with a NUL separator.
  sub: z.string().regex(/^[\x21-\x7e]{1,128}$/),
  role: z.enum(TICKET_ROLES),
  hostId: uuidSchema.optional(),
  deviceId: uuidSchema.optional(),
  env: z.string().min(1).max(512),
  exp: z.number().int().positive(),
  nbf: z.number().int().positive().optional(),
  jti: z.string().min(16).max(128),
});

export type TicketClaims = z.infer<typeof claimsSchema>;

export type TicketFailureReason =
  | 'malformed'
  | 'algorithm'
  | 'signature'
  | 'claims'
  | 'expired'
  | 'notYetValid'
  | 'lifetime'
  | 'audience'
  | 'role'
  | 'hostBinding'
  | 'replayed'
  | 'replayStoreFull';

export type TicketCheck = { ok: true; claims: TicketClaims } | { ok: false; reason: TicketFailureReason };

/** What the endpoint requires of a ticket. */
export type TicketExpectation = { role: 'host' } | { role: 'client'; hostId: string } | { role: 'pair' };

export type TicketVerifierOptions = {
  publicKeys: readonly KeyObject[];
  expectedEnv: string;
  maxLifetimeSeconds: number;
  clockSkewSeconds: number;
  maxTicketLength: number;
  now?: () => number;
};

const fail = (reason: TicketFailureReason): TicketCheck => ({ ok: false, reason });

function decodeSegment(segment: string): Buffer | undefined {
  if (segment.length === 0 || !BASE64URL_PATTERN.test(segment)) return undefined;
  return Buffer.from(segment, 'base64url');
}

function parseJsonSegment(segment: string): unknown {
  const bytes = decodeSegment(segment);
  if (!bytes) return undefined;
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
}

export function assertP256PublicKey(key: KeyObject): void {
  if (
    key.type !== 'public' ||
    key.asymmetricKeyType !== 'ec' ||
    key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
  ) {
    throw new Error('relay ticket keys must be P-256 (ES256) public keys');
  }
}

export class TicketVerifier {
  readonly #options: TicketVerifierOptions;
  readonly #now: () => number;

  constructor(options: TicketVerifierOptions) {
    if (options.publicKeys.length === 0) throw new Error('at least one ticket public key is required');
    options.publicKeys.forEach(assertP256PublicKey);
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** Signature, claims, time window and audience. Role binding is `checkTicketBinding`. */
  verify(ticket: string): TicketCheck {
    if (ticket.length === 0 || ticket.length > this.#options.maxTicketLength) return fail('malformed');
    const parts = ticket.split('.');
    if (parts.length !== 3) return fail('malformed');
    const [encodedHeader, encodedClaims, encodedSignature] = parts as [string, string, string];

    const header = headerSchema.safeParse(parseJsonSegment(encodedHeader));
    if (!header.success) return fail('algorithm');

    const signature = decodeSegment(encodedSignature);
    if (signature?.length !== ES256_SIGNATURE_BYTES) return fail('signature');
    const signingInput = Buffer.from(`${encodedHeader}.${encodedClaims}`, 'ascii');
    const signed = this.#options.publicKeys.some(key =>
      verifySignature('sha256', signingInput, { key, dsaEncoding: 'ieee-p1363' }, signature)
    );
    if (!signed) return fail('signature');

    const claims = claimsSchema.safeParse(parseJsonSegment(encodedClaims));
    if (!claims.success) return fail('claims');

    const nowSeconds = Math.floor(this.#now() / 1000);
    const { clockSkewSeconds, maxLifetimeSeconds, expectedEnv } = this.#options;
    if (claims.data.exp + clockSkewSeconds < nowSeconds) return fail('expired');
    if (claims.data.exp > nowSeconds + maxLifetimeSeconds + clockSkewSeconds) return fail('lifetime');
    if (claims.data.nbf !== undefined && claims.data.nbf > nowSeconds + clockSkewSeconds) return fail('notYetValid');
    if (claims.data.env !== expectedEnv) return fail('audience');
    return { ok: true, claims: claims.data };
  }

  /** The time (ms) after which the ticket can no longer verify, so its id need not be remembered. */
  forgetAfterMs(claims: TicketClaims): number {
    return (claims.exp + this.#options.clockSkewSeconds) * 1000;
  }
}

/** The role and host binding an endpoint demands of an already verified ticket. */
export function checkTicketBinding(claims: TicketClaims, expected: TicketExpectation): TicketCheck {
  if (claims.role !== expected.role) return fail('role');
  switch (expected.role) {
    case 'host':
      return claims.hostId ? { ok: true, claims } : fail('hostBinding');
    case 'client':
      return claims.hostId === expected.hostId && claims.deviceId ? { ok: true, claims } : fail('hostBinding');
    case 'pair':
      return { ok: true, claims };
  }
}

/**
 * Makes every ticket single use: a `jti` is remembered until the ticket could no longer verify
 * anyway. When the store is full it refuses new tickets rather than forgetting live ones.
 */
export class TicketReplayGuard {
  readonly #seen = new Map<string, number>();
  readonly #capacity: number;

  constructor(capacity: number) {
    this.#capacity = capacity;
  }

  /** Records `jti`, unless it was already used or the store is full. */
  consume(jti: string, forgetAfterMs: number): 'ok' | 'replayed' | 'full' {
    if (this.#seen.has(jti)) return 'replayed';
    if (this.#seen.size >= this.#capacity) return 'full';
    this.#seen.set(jti, forgetAfterMs);
    return 'ok';
  }

  sweep(nowMs: number): void {
    for (const [jti, forgetAfter] of this.#seen) {
      if (forgetAfter < nowMs) this.#seen.delete(jti);
    }
  }

  get size(): number {
    return this.#seen.size;
  }
}
