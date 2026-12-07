import { generateKeyPairSync, verify as verifySignature, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { mintRelayTicket, parseRelayTicketSigningKey, RELAY_TICKET_LIFETIME_SECONDS } from './relayTicket';

/**
 * The relay's acceptance rules, restated from apps/relay/src/ticket.ts (TicketVerifier.verify with
 * the relay's limits: 60 s lifetime, 10 s skew). apps/client may not import the relay, so this copy
 * is what keeps the two in step: change one, change both.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const relayHeaderSchema = z
  .looseObject({ alg: z.literal('ES256'), typ: z.string().optional(), kid: z.string().optional() })
  .refine(header => !('crit' in header));
const relayClaimsSchema = z.object({
  sub: z.string().regex(/^[\x21-\x7e]{1,128}$/),
  role: z.enum(['host', 'client', 'pair']),
  hostId: z.string().regex(UUID).optional(),
  deviceId: z.string().regex(UUID).optional(),
  env: z.string().min(1).max(512),
  exp: z.number().int().positive(),
  nbf: z.number().int().positive().optional(),
  jti: z.string().min(16).max(128),
});
const RELAY_MAX_LIFETIME_SECONDS = 60;
const RELAY_CLOCK_SKEW_SECONDS = 10;

function verifyLikeRelay(ticket: string, publicKey: KeyObject, expectedEnv: string, nowMs: number) {
  const [encodedHeader, encodedClaims, encodedSignature, ...rest] = ticket.split('.');
  if (!encodedHeader || !encodedClaims || !encodedSignature || rest.length > 0) return { ok: false as const };
  const decode = (segment: string) => JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown;
  if (!relayHeaderSchema.safeParse(decode(encodedHeader)).success) return { ok: false as const };
  const signature = Buffer.from(encodedSignature, 'base64url');
  if (signature.length !== 64) return { ok: false as const };
  const signed = verifySignature(
    'sha256',
    Buffer.from(`${encodedHeader}.${encodedClaims}`, 'ascii'),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    signature
  );
  if (!signed) return { ok: false as const };
  const claims = relayClaimsSchema.safeParse(decode(encodedClaims));
  if (!claims.success) return { ok: false as const };
  const now = Math.floor(nowMs / 1000);
  if (claims.data.exp + RELAY_CLOCK_SKEW_SECONDS < now) return { ok: false as const };
  if (claims.data.exp > now + RELAY_MAX_LIFETIME_SECONDS + RELAY_CLOCK_SKEW_SECONDS) return { ok: false as const };
  if (claims.data.env !== expectedEnv) return { ok: false as const };
  return { ok: true as const, claims: claims.data, rawClaims: decode(encodedClaims), header: decode(encodedHeader) };
}

const newKeyPair = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const USER_ID = '665f1c2a9e8b7d4c6e9a5f1d';
const HOST_ID = '3f1c2a9e-8b7d-4c6e-9a5f-1d2e3c4b5a69';
const DEVICE_ID = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

describe('mintRelayTicket', () => {
  it('mints a ticket the relay accepts, with exactly the claims the relay reads', () => {
    const { publicKey, privateKey } = newKeyPair();
    const { ticket, expiresAt } = mintRelayTicket(
      privateKey,
      { sub: USER_ID, role: 'client', hostId: HOST_ID, deviceId: DEVICE_ID, env: 'staging' },
      NOW
    );

    const result = verifyLikeRelay(ticket, publicKey, 'staging', NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.header).toEqual({ alg: 'ES256', typ: 'JWT' });
    expect(Object.keys(result.rawClaims as object).sort()).toEqual(
      ['deviceId', 'env', 'exp', 'hostId', 'jti', 'role', 'sub'].sort()
    );
    expect(result.claims).toMatchObject({ sub: USER_ID, role: 'client', hostId: HOST_ID, deviceId: DEVICE_ID });
    expect(result.claims.exp).toBe(NOW / 1000 + RELAY_TICKET_LIFETIME_SECONDS);
    expect(expiresAt.getTime()).toBe(NOW + RELAY_TICKET_LIFETIME_SECONDS * 1000);
  });

  it('omits hostId and deviceId when the role carries none', () => {
    const { publicKey, privateKey } = newKeyPair();
    const { ticket } = mintRelayTicket(privateKey, { sub: USER_ID, role: 'pair', env: 'staging' }, NOW);
    const result = verifyLikeRelay(ticket, publicKey, 'staging', NOW);
    expect(result.ok && Object.keys(result.rawClaims as object).sort()).toEqual(['env', 'exp', 'jti', 'role', 'sub']);
  });

  it('gives every ticket its own jti, so the relay can enforce single use', () => {
    const { privateKey } = newKeyPair();
    const jtis = new Set(
      Array.from({ length: 20 }, () => {
        const { ticket } = mintRelayTicket(privateKey, { sub: USER_ID, role: 'host', hostId: HOST_ID, env: 'e' }, NOW);
        return (JSON.parse(Buffer.from(ticket.split('.')[1]!, 'base64url').toString()) as { jti: string }).jti;
      })
    );
    expect(jtis.size).toBe(20);
  });

  it('is refused by the relay for another environment, another key, or after expiry', () => {
    const { publicKey, privateKey } = newKeyPair();
    const { ticket } = mintRelayTicket(
      privateKey,
      { sub: USER_ID, role: 'host', hostId: HOST_ID, env: 'staging' },
      NOW
    );
    expect(verifyLikeRelay(ticket, publicKey, 'production', NOW).ok).toBe(false);
    expect(verifyLikeRelay(ticket, newKeyPair().publicKey, 'staging', NOW).ok).toBe(false);
    const afterExpiry = NOW + (RELAY_TICKET_LIFETIME_SECONDS + RELAY_CLOCK_SKEW_SECONDS + 1) * 1000;
    expect(verifyLikeRelay(ticket, publicKey, 'staging', afterExpiry).ok).toBe(false);
  });

  it('refuses to sign with anything but a P-256 private key', () => {
    const { publicKey } = newKeyPair();
    const otherCurve = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey;
    const claims = { sub: USER_ID, role: 'pair' as const, env: 'e' };
    expect(() => mintRelayTicket(publicKey, claims, NOW)).toThrow(/P-256 private key/);
    expect(() => mintRelayTicket(otherCurve, claims, NOW)).toThrow(/P-256 private key/);
  });
});

describe('parseRelayTicketSigningKey', () => {
  const pem = () => newKeyPair().privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  it('reads a PEM P-256 private key, including one flattened with literal \\n escapes', () => {
    const value = pem();
    expect(parseRelayTicketSigningKey(value)?.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
    expect(parseRelayTicketSigningKey(value.replace(/\n/g, '\\n'))).not.toBeNull();
  });

  it('returns null for an unset, malformed, public or other-curve key', () => {
    const { publicKey } = newKeyPair();
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey;
    expect(parseRelayTicketSigningKey(undefined)).toBeNull();
    expect(parseRelayTicketSigningKey('  ')).toBeNull();
    expect(parseRelayTicketSigningKey('not a key')).toBeNull();
    expect(parseRelayTicketSigningKey(publicKey.export({ type: 'spki', format: 'pem' }).toString())).toBeNull();
    expect(parseRelayTicketSigningKey(rsa.export({ type: 'pkcs8', format: 'pem' }).toString())).toBeNull();
    expect(parseRelayTicketSigningKey(p384.export({ type: 'pkcs8', format: 'pem' }).toString())).toBeNull();
  });
});
