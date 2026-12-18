import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

const h = vi.hoisted(() => ({ findByFamilyId: vi.fn(), findById: vi.fn(), findGrant: vi.fn() }));

vi.mock('@bike4mind/database/models/auth/OAuthRefreshTokenModel', () => ({
  oauthRefreshTokenRepository: { findByFamilyId: h.findByFamilyId },
}));
vi.mock('@bike4mind/database/models/auth/OAuthGrantModel', () => ({
  oauthGrantRepository: { findGrant: h.findGrant },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: { findById: h.findById } }));

import { newConnectorAccessToken, resolveConnectorAccessToken } from './accessToken';

const MCP = 'https://app.example/mcp';
const SCOPES = ['me:read', 'notebooks:read'];

const minted = newConnectorAccessToken('fam1');
const family = (overrides: Record<string, unknown> = {}) => ({
  familyId: 'fam1',
  userId: 'u1',
  clientId: 'https://claude.example/client.json',
  scopes: SCOPES,
  tokenVersion: 4,
  revokedAt: null,
  expiresAt: new Date(Date.now() + 86_400_000),
  resource: MCP,
  accessTokenHash: minted.stored.hash,
  accessExpiresAt: minted.stored.expiresAt,
  ...overrides,
});

describe('resolveConnectorAccessToken', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.APP_URL = 'https://app.example';
    (h.findByFamilyId as Mock).mockResolvedValue(family());
    (h.findById as Mock).mockResolvedValue({ id: 'u1', tokenVersion: 4 });
    (h.findGrant as Mock).mockResolvedValue({ id: 'grant-1', scopes: SCOPES, createdAt: new Date(0) });
  });

  it('mints b4mc_<familyId>.<secret> that expires in one hour and stores only its sha256', () => {
    expect(minted.token).toMatch(/^b4mc_fam1\.[\w-]{43}$/);
    expect(minted.stored.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(minted.stored.hash).not.toContain(minted.token.split('.')[1]);
    const ttl = minted.stored.expiresAt.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(3590_000);
    expect(ttl).toBeLessThanOrEqual(3600_000);
  });

  it('resolves a live token to its grant', async () => {
    const result = await resolveConnectorAccessToken(minted.token);
    expect(result).toEqual({
      ok: true,
      grant: expect.objectContaining({
        clientId: family().clientId,
        scopes: SCOPES,
        grantId: 'grant-1',
        exposureCeiling: 'private',
      }),
    });
    expect(h.findGrant).toHaveBeenCalledWith('u1', family().clientId);
  });

  it("carries the grant's stored exposure ceiling", async () => {
    (h.findGrant as Mock).mockResolvedValue({ id: 'grant-1', scopes: SCOPES, exposureCeiling: 'organization' });
    const result = await resolveConnectorAccessToken(minted.token);
    expect(result.ok && result.grant.exposureCeiling).toBe('organization');
  });

  it("carries the grant's unverified-client flag, false when the grant has none", async () => {
    (h.findGrant as Mock).mockResolvedValue({ id: 'grant-1', scopes: SCOPES, clientUnverified: true });
    const unverified = await resolveConnectorAccessToken(minted.token);
    expect(unverified.ok && unverified.grant.clientUnverified).toBe(true);

    (h.findGrant as Mock).mockResolvedValue({ id: 'grant-1', scopes: SCOPES });
    const verified = await resolveConnectorAccessToken(minted.token);
    expect(verified.ok).toBe(true);
    expect(verified.ok && verified.grant.clientUnverified).toBe(false);
  });

  it.each([
    ['an API key', 'b4m_live_abc', 'malformed'],
    ['a token with no secret', 'b4mc_fam1', 'malformed'],
    ['a wrong secret', 'b4mc_fam1.wrongsecret', 'unknown'],
  ])('refuses %s', async (_label, token, reason) => {
    expect(await resolveConnectorAccessToken(token)).toEqual({ ok: false, reason });
  });

  it('refuses a family bound to another resource, or to none (a relying party)', async () => {
    for (const resource of [null, 'https://app.example/api']) {
      (h.findByFamilyId as Mock).mockResolvedValue(family({ resource }));
      expect(await resolveConnectorAccessToken(minted.token)).toEqual({ ok: false, reason: 'unknown' });
    }
  });

  it('refuses a revoked family on the next request', async () => {
    (h.findByFamilyId as Mock).mockResolvedValue(family({ revokedAt: new Date() }));
    expect(await resolveConnectorAccessToken(minted.token)).toEqual({ ok: false, reason: 'revoked' });
  });

  it('refuses a revoked grant on the next request', async () => {
    (h.findGrant as Mock).mockResolvedValue(null);
    expect(await resolveConnectorAccessToken(minted.token)).toEqual({ ok: false, reason: 'revoked' });
  });

  it('refuses after the user bumps tokenVersion', async () => {
    (h.findById as Mock).mockResolvedValue({ id: 'u1', tokenVersion: 5 });
    expect(await resolveConnectorAccessToken(minted.token)).toEqual({ ok: false, reason: 'revoked' });
  });

  it('refuses an expired access token, and a superseded one after rotation', async () => {
    (h.findByFamilyId as Mock).mockResolvedValue(family({ accessExpiresAt: new Date(Date.now() - 1) }));
    expect(await resolveConnectorAccessToken(minted.token)).toEqual({ ok: false, reason: 'expired' });

    (h.findByFamilyId as Mock).mockResolvedValue(
      family({ accessTokenHash: newConnectorAccessToken('fam1').stored.hash })
    );
    expect(await resolveConnectorAccessToken(minted.token)).toEqual({ ok: false, reason: 'unknown' });
  });
});
