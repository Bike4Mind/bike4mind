import { describe, it, expect, vi } from 'vitest';

// apps/client/vitest.setup.ts mocks sst globally; this package does not, and utils/config reads
// its secrets from Resource at import.
vi.mock('sst', () => ({
  Resource: new Proxy({} as Record<string, unknown>, { get: (_, key) => ({ value: `test-${String(key)}` }) }),
}));
import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import { Config } from '../../utils/config';
import {
  gateCookieName,
  gateProofSecondsLeft,
  signGateToken,
  verifyGateToken,
  requestHasGateProof,
  setGateProofCookie,
  clearGateProofCookies,
} from './publishGateToken';

const reqWithCookie = (cookieHeader?: string) => ({ headers: { cookie: cookieHeader } }) as unknown as Request;

describe('publishGateToken', () => {
  it('round-trips claims for the same artifact', () => {
    const token = signGateToken({ publicId: 'abc123' });
    expect(verifyGateToken(token)).toEqual({ publicId: 'abc123' });
  });

  it('rejects tokens signed for another audience (no cross-route replay)', () => {
    // Sign with the SAME secret verifyGateToken uses, so the only thing being
    // tested is the audience mismatch (not an incidental secret mismatch).
    const foreign = jwt.sign({ publicId: 'abc123' }, Config.JWT_SECRET, { audience: 'some-other-route' });
    expect(verifyGateToken(foreign)).toBeNull();
  });

  it('rejects garbage and wrong-secret tokens without throwing', () => {
    expect(verifyGateToken('not-a-jwt')).toBeNull();
    const wrongSecret = jwt.sign({ publicId: 'abc123' }, 'attacker-secret', {
      audience: 'publish-passphrase-gate',
    });
    expect(verifyGateToken(wrongSecret)).toBeNull();
  });

  it('cookie names only mint for URL-safe publicIds', () => {
    expect(gateCookieName('abc_XYZ-123')).toBe('b4m_pg_abc_XYZ-123');
    expect(gateCookieName('bad;id')).toBeNull();
    expect(gateCookieName('')).toBeNull();
  });

  it('requestHasGateProof matches only the SAME artifact - a proof for A grants nothing on B', () => {
    const token = signGateToken({ publicId: 'artifactA' });
    const req = reqWithCookie(`b4m_pg_artifactA=${token}; other=1`);
    expect(requestHasGateProof(req, 'artifactA')).toBe(true);
    expect(requestHasGateProof(req, 'artifactB')).toBe(false);
    expect(requestHasGateProof(reqWithCookie(undefined), 'artifactA')).toBe(false);
  });
});

describe('gateProofSecondsLeft', () => {
  it('reports the time left on a valid proof for this artifact', () => {
    const token = signGateToken({ publicId: 'abc123' });
    const exp = (jwt.decode(token) as { exp: number }).exp;
    const req = reqWithCookie(`b4m_pg_abc123=${token}`);
    expect(gateProofSecondsLeft(req, 'abc123', (exp - 600) * 1000)).toBe(600);
  });

  it('is null without a valid proof for this artifact', () => {
    const other = signGateToken({ publicId: 'other' });
    expect(gateProofSecondsLeft(reqWithCookie(), 'abc123')).toBeNull();
    expect(gateProofSecondsLeft(reqWithCookie(`b4m_pg_abc123=${other}`), 'abc123')).toBeNull();
    expect(gateProofSecondsLeft(reqWithCookie('b4m_pg_abc123=garbage'), 'abc123')).toBeNull();
  });
});

describe('clearGateProofCookies', () => {
  const fakeRes = () => {
    const headers = new Map<string, unknown>();
    const res = {
      getHeader: (name: string) => headers.get(name),
      setHeader: (name: string, value: unknown) => headers.set(name, value),
    } as unknown as Response;
    return { res, setCookies: () => [headers.get('Set-Cookie') ?? []].flat() as string[] };
  };
  const attributes = (cookie: string) =>
    cookie
      .split('; ')
      .slice(1)
      .filter(part => !part.startsWith('Max-Age='))
      .sort();

  it('expires every proof the request carries and leaves other cookies alone', () => {
    const { res, setCookies } = fakeRes();
    clearGateProofCookies(reqWithCookie('b4m_pg_abc=t1; b4m_visit=v; b4m_pg_d-E_f=t2; b4m_pg_abc=t3'), res);
    expect(setCookies().map(cookie => cookie.split('; ')[0])).toEqual(['b4m_pg_abc=', 'b4m_pg_d-E_f=']);
    for (const cookie of setCookies()) expect(cookie).toContain('; Max-Age=0;');
  });

  it('uses the attributes the proof was set with, so the browser drops it', () => {
    const minted = fakeRes();
    setGateProofCookie(minted.res, 'abc123');
    const cleared = fakeRes();
    clearGateProofCookies(reqWithCookie(minted.setCookies()[0].split('; ')[0]), cleared.res);
    expect(attributes(cleared.setCookies()[0])).toEqual(attributes(minted.setCookies()[0]));
    expect(attributes(cleared.setCookies()[0])).toContain('Path=/');
  });

  it('keeps cookies already on the response, and ignores malformed names or no cookies', () => {
    const { res, setCookies } = fakeRes();
    res.setHeader('Set-Cookie', 'session=; Max-Age=0');
    clearGateProofCookies(reqWithCookie('b4m_pg_=x; b4m_pg_bad id=x; b4m_pg_bad"id=x'), res);
    clearGateProofCookies(reqWithCookie(undefined), res);
    expect(setCookies()).toEqual(['session=; Max-Age=0']);
  });
});
