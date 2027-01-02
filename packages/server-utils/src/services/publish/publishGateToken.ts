import jwt from 'jsonwebtoken';
import { z } from 'zod';
import type { Request, Response } from 'express';
import { appendSetCookie } from '../../auth/refreshCookie';
import { Config } from '../../utils/config';

// Publish access-gate proof token (passphrase mode).
//
// On correct passphrase, POST /api/publish/gate/passphrase mints this short-lived
// signed JWT as an HttpOnly cookie scoped to that ONE artifact; the serve route
// verifies it and passes `passphraseVerified` into checkVisibility. The proof -
// not the passphrase - is what travels on requests, so the passphrase itself is
// never stored client-side.
//
// Audience-scoping (same pattern as voiceSessionToken): a leaked proof token can't
// be replayed against any other JWT-accepting route, and the embedded publicId
// pins it to a single artifact - a proof for artifact A grants nothing on B.
const GATE_TOKEN_AUDIENCE = 'publish-passphrase-gate';

/** 2h: long enough to read/share around a meeting, short enough that rotating
 *  the passphrase (which does NOT invalidate outstanding proofs) has a bounded
 *  exposure window. */
export const GATE_TOKEN_TTL_SECONDS = 2 * 60 * 60;

/**
 * For a member of the team a page is shown to. The proof carries no identity, so it cannot be re-checked
 * against the roster: this is how long an open page can outlast the membership or the owner's choice.
 */
export const TEAM_GATE_TOKEN_TTL_SECONDS = 15 * 60;

const GateTokenClaimsSchema = z.object({
  publicId: z.string().min(1),
});

export type GateTokenClaims = z.infer<typeof GateTokenClaimsSchema>;

/** publicIds are URL-safe; enforce that before using one in a cookie name. */
const SAFE_PUBLIC_ID = /^[A-Za-z0-9_-]{1,64}$/;

const GATE_COOKIE_PREFIX = 'b4m_pg_';

export function gateCookieName(publicId: string): string | null {
  if (!SAFE_PUBLIC_ID.test(publicId)) return null;
  return `${GATE_COOKIE_PREFIX}${publicId}`;
}

export function signGateToken(claims: GateTokenClaims, ttlSeconds: number = GATE_TOKEN_TTL_SECONDS): string {
  const payload = GateTokenClaimsSchema.parse(claims);
  return jwt.sign(payload, Config.JWT_SECRET, {
    audience: GATE_TOKEN_AUDIENCE,
    expiresIn: ttlSeconds,
  });
}

/** Verify a proof token; returns claims or null (never throws - an invalid or
 *  expired proof simply means "not verified" and the viewer re-prompts). */
export function verifyGateToken(token: string): GateTokenClaims | null {
  try {
    const decoded = jwt.verify(token, Config.JWT_SECRET, { audience: GATE_TOKEN_AUDIENCE });
    return GateTokenClaimsSchema.parse(decoded);
  } catch {
    return null;
  }
}

/** Minimal cookie-header parser (same pattern as analyticsMiddleware). */
function cookieFromHeader(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/** True when the request carries a valid passphrase proof for THIS artifact. */
export function requestHasGateProof(req: Request, publicId: string): boolean {
  const name = gateCookieName(publicId);
  if (!name) return false;
  const raw = cookieFromHeader(req.headers.cookie, name);
  if (!raw) return false;
  const claims = verifyGateToken(raw);
  return claims !== null && claims.publicId === publicId;
}

/**
 * Seconds until this request's passphrase proof for `publicId` expires, or null when it
 * carries no valid proof. Lets anything minted on the strength of the proof (signed file
 * links) expire no later than the proof itself.
 */
export function gateProofSecondsLeft(req: Request, publicId: string, nowMs = Date.now()): number | null {
  const name = gateCookieName(publicId);
  if (!name) return null;
  const raw = cookieFromHeader(req.headers.cookie, name);
  if (!raw || verifyGateToken(raw)?.publicId !== publicId) return null;
  const exp = (jwt.decode(raw) as { exp?: unknown } | null)?.exp;
  return typeof exp === 'number' ? Math.max(0, Math.floor(exp - nowMs / 1000)) : null;
}

/** Set the proof cookie. SameSite=Lax so it rides top-level navigations to
 *  `/p/...` after the prompt page reloads; HttpOnly so bundle JS can't read it
 *  (the sandboxed iframe is opaque-origin anyway, belt and suspenders). */
export function setGateProofCookie(
  res: Response,
  publicId: string,
  ttlSeconds: number = GATE_TOKEN_TTL_SECONDS
): boolean {
  const name = gateCookieName(publicId);
  if (!name) return false;
  const token = signGateToken({ publicId }, ttlSeconds);
  appendSetCookie(res, `${name}=${token}; Max-Age=${ttlSeconds}${gateCookieAttributes()}`);
  return true;
}

/** Shared by set and clear: a browser only drops a cookie when the name and Path match. */
function gateCookieAttributes(): string {
  return `; Path=/; HttpOnly; SameSite=Lax${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`;
}

/** Expire every page proof the request carries, so sign-out ends page access along with the session. */
export function clearGateProofCookies(req: Pick<Request, 'headers'>, res: Response): void {
  const names = (req.headers.cookie ?? '').split(';').map(part => part.split('=', 1)[0].trim());
  for (const name of new Set(names)) {
    if (!name.startsWith(GATE_COOKIE_PREFIX)) continue;
    // Request input echoed into a header, so only names this module could have set.
    if (gateCookieName(name.slice(GATE_COOKIE_PREFIX.length)) !== name) continue;
    appendSetCookie(res, `${name}=; Max-Age=0${gateCookieAttributes()}`);
  }
}
