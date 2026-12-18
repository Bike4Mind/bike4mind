import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createTicketSigner, signTicket } from './testing/ticketSigner.ts';
import { TicketReplayGuard, TicketVerifier, checkTicketBinding } from './ticket.ts';

const ENV = 'https://env.example.test';
const NOW = 1_800_000_000_000;
const signer = createTicketSigner();
const hostId = randomUUID();
const deviceId = randomUUID();

function makeVerifier(publicKeys = [signer.publicKey]) {
  return new TicketVerifier({
    publicKeys,
    expectedEnv: ENV,
    maxLifetimeSeconds: 60,
    clockSkewSeconds: 10,
    maxTicketLength: 4096,
    now: () => NOW,
  });
}

const mint = (overrides: Partial<Parameters<typeof signTicket>[1]> = {}, nowMs = NOW) =>
  signTicket(signer.privateKey, { sub: 'user-1', role: 'client', env: ENV, hostId, deviceId, ...overrides }, nowMs);

describe('TicketVerifier.verify', () => {
  const verifier = makeVerifier();

  it('accepts a well-formed ticket and returns its claims', () => {
    const result = verifier.verify(mint());
    expect(result).toMatchObject({ ok: true, claims: { sub: 'user-1', role: 'client', hostId, deviceId, env: ENV } });
  });

  it.each([
    ['empty', ''],
    ['two segments', 'a.b'],
    ['four segments', 'a.b.c.d'],
    ['non-base64url characters', 'a+b.c.d'],
  ])('refuses a malformed ticket (%s)', (_label, ticket) => {
    expect(verifier.verify(ticket).ok).toBe(false);
  });

  it('refuses a ticket longer than the cap before parsing it', () => {
    expect(verifier.verify(`${mint()}${'A'.repeat(5000)}`)).toEqual({ ok: false, reason: 'malformed' });
  });

  it.each(['none', 'HS256', 'RS256', 'ES384'])('refuses alg %s', alg => {
    expect(verifier.verify(mint({ header: { alg } }))).toEqual({ ok: false, reason: 'algorithm' });
  });

  it('refuses a ticket with a crit header', () => {
    expect(verifier.verify(mint({ header: { crit: ['exp'] } }))).toEqual({ ok: false, reason: 'algorithm' });
  });

  it('refuses a ticket signed by another key', () => {
    const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const ticket = signTicket(other.privateKey, { sub: 'user-1', role: 'client', env: ENV, hostId, deviceId }, NOW);
    expect(verifier.verify(ticket)).toEqual({ ok: false, reason: 'signature' });
  });

  it('refuses a ticket whose claims were changed after signing', () => {
    const [header, , signature] = mint().split('.');
    const forged = Buffer.from(
      JSON.stringify({
        sub: 'user-2',
        role: 'client',
        env: ENV,
        hostId,
        deviceId,
        exp: NOW / 1000 + 60,
        jti: randomUUID(),
      })
    ).toString('base64url');
    expect(verifier.verify(`${header}.${forged}.${signature}`)).toEqual({ ok: false, reason: 'signature' });
  });

  it('refuses a DER-encoded signature (JWS requires raw r||s)', () => {
    const [header, claims] = mint().split('.');
    const der = sign('sha256', Buffer.from(`${header}.${claims}`), signer.privateKey).toString('base64url');
    expect(verifier.verify(`${header}.${claims}.${der}`)).toEqual({ ok: false, reason: 'signature' });
  });

  it('verifies against any configured key, so the signing key can rotate', () => {
    const next = createTicketSigner();
    const rotating = makeVerifier([signer.publicKey, next.publicKey]);
    const ticket = signTicket(next.privateKey, { sub: 'user-1', role: 'host', env: ENV, hostId }, NOW);
    expect(rotating.verify(ticket).ok).toBe(true);
  });

  it('refuses a ticket past exp plus skew and accepts one within skew', () => {
    expect(verifier.verify(mint({ expiresIn: -11 }))).toEqual({ ok: false, reason: 'expired' });
    expect(verifier.verify(mint({ expiresIn: -5 })).ok).toBe(true);
  });

  it('refuses a ticket that lives longer than the maximum lifetime', () => {
    expect(verifier.verify(mint({ expiresIn: 3600 }))).toEqual({ ok: false, reason: 'lifetime' });
  });

  it('refuses a ticket whose nbf is in the future', () => {
    expect(verifier.verify(mint({ claims: { nbf: NOW / 1000 + 60 } }))).toEqual({ ok: false, reason: 'notYetValid' });
  });

  it('refuses a ticket for another environment', () => {
    expect(verifier.verify(mint({ env: 'https://other.example.test' }))).toEqual({ ok: false, reason: 'audience' });
  });

  it.each([
    ['unknown role', { role: 'admin' }],
    ['non-uuid hostId', { hostId: 'not-a-uuid' }],
    ['short jti', { jti: 'short' }],
    ['missing sub', { sub: undefined }],
    ['a sub with a control character', { sub: 'user\u0000x' }],
    ['fractional exp', { exp: NOW / 1000 + 30.5 }],
  ])('refuses claims with %s', (_label, claims) => {
    expect(verifier.verify(mint({ claims }))).toEqual({ ok: false, reason: 'claims' });
  });

  it('never echoes the ticket or a claim in its result', () => {
    const ticket = mint({ env: 'https://other.example.test' });
    const serialized = JSON.stringify(verifier.verify(ticket));
    expect(serialized).not.toContain(ticket);
    expect(serialized).not.toContain('user-1');
  });

  it('rejects a key that is not P-256', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    expect(() => makeVerifier([rsa.publicKey])).toThrow(/P-256/);
    const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    expect(() => makeVerifier([p384.publicKey])).toThrow(/P-256/);
    expect(() => makeVerifier([])).toThrow(/at least one/);
  });
});

describe('checkTicketBinding', () => {
  const claims = (overrides: Record<string, unknown>) => {
    const result = makeVerifier().verify(mint(overrides));
    if (!result.ok) throw new Error(result.reason);
    return result.claims;
  };

  it('binds a client ticket to the requested host and requires a deviceId', () => {
    expect(checkTicketBinding(claims({}), { role: 'client', hostId }).ok).toBe(true);
    expect(checkTicketBinding(claims({}), { role: 'client', hostId: randomUUID() })).toEqual({
      ok: false,
      reason: 'hostBinding',
    });
    expect(checkTicketBinding(claims({ deviceId: undefined }), { role: 'client', hostId })).toEqual({
      ok: false,
      reason: 'hostBinding',
    });
  });

  it('requires a hostId on host tickets', () => {
    expect(checkTicketBinding(claims({ role: 'host' }), { role: 'host' }).ok).toBe(true);
    expect(checkTicketBinding(claims({ role: 'host', hostId: undefined }), { role: 'host' })).toEqual({
      ok: false,
      reason: 'hostBinding',
    });
  });

  it('refuses a ticket minted for another role', () => {
    expect(checkTicketBinding(claims({ role: 'host' }), { role: 'client', hostId })).toEqual({
      ok: false,
      reason: 'role',
    });
    expect(checkTicketBinding(claims({ role: 'pair' }), { role: 'host' })).toEqual({ ok: false, reason: 'role' });
    expect(checkTicketBinding(claims({ role: 'client' }), { role: 'host' })).toEqual({ ok: false, reason: 'role' });
  });
});

describe('TicketReplayGuard', () => {
  it('accepts a ticket id once', () => {
    const guard = new TicketReplayGuard(10);
    expect(guard.consume('jti-aaaaaaaaaaaaaaaa', NOW + 1000)).toBe('ok');
    expect(guard.consume('jti-aaaaaaaaaaaaaaaa', NOW + 1000)).toBe('replayed');
  });

  it('forgets ids only after they can no longer verify', () => {
    const guard = new TicketReplayGuard(10);
    guard.consume('jti-aaaaaaaaaaaaaaaa', NOW + 1000);
    guard.sweep(NOW + 999);
    expect(guard.size).toBe(1);
    guard.sweep(NOW + 1001);
    expect(guard.size).toBe(0);
  });

  it('refuses new ids when full instead of forgetting live ones', () => {
    const guard = new TicketReplayGuard(2);
    guard.consume('a'.repeat(16), NOW + 1000);
    guard.consume('b'.repeat(16), NOW + 1000);
    expect(guard.consume('c'.repeat(16), NOW + 1000)).toBe('full');
    expect(guard.consume('a'.repeat(16), NOW + 1000)).toBe('replayed');
  });

  it('remembers an id until exp plus skew', () => {
    const verifier = makeVerifier();
    const result = verifier.verify(mint({ expiresIn: 60 }));
    if (!result.ok) throw new Error(result.reason);
    expect(verifier.forgetAfterMs(result.claims)).toBe((Math.floor(NOW / 1000) + 60 + 10) * 1000);
  });
});
