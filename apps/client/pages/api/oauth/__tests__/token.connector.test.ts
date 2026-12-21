import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

/**
 * The MCP connector branch of POST /api/oauth/token: a connector gets only opaque, resource-bound tokens and can never
 * reach session issuance or an id_token; a resource is refused for every other client; a connector code or family
 * cannot be redeemed by a relying party, nor the reverse.
 */

const h = vi.hoisted(() => ({
  validateClient: vi.fn(),
  validateClientSecret: vi.fn(),
  verifyPkce: vi.fn(() => true),
  generateIdToken: vi.fn(() => 'id.jwt'),
  findValidCode: vi.fn(),
  consumeValidCode: vi.fn(),
  findById: vi.fn(),
  issueSessionForRequest: vi.fn(),
  signAccessToken: vi.fn(() => 'oauth.jwt'),
  findGrant: vi.fn(),
  findByClientId: vi.fn(),
  markRegistrationUsed: vi.fn(async () => undefined),
  findByFamilyId: vi.fn(),
  rotate: vi.fn(),
  revokeFamily: vi.fn(),
  create: vi.fn(),
  mintRefreshFamily: vi.fn(),
  logAuthAudit: vi.fn(),
  tryIncrement: vi.fn(async () => ({ success: true, expiresAt: new Date() })),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {
      use: () => chain,
      post: (fn: (req: unknown, res: unknown) => unknown) => (req: unknown, res: unknown) => fn(req, res),
    };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({ rateLimit: () => () => undefined }));
vi.mock('@bike4mind/server-utils/utils/ip', () => ({ getClientIp: () => '203.0.113.7' }));
vi.mock('@server/utils/authAudit', () => ({ logAuthAudit: h.logAuthAudit }));
vi.mock('@server/auth/oauthServer', () => ({
  validateClient: h.validateClient,
  validateClientSecret: h.validateClientSecret,
  verifyPkce: h.verifyPkce,
  generateIdToken: h.generateIdToken,
}));
vi.mock('@bike4mind/database', () => ({
  oauthAuthorizationCodeRepository: { findValidCode: h.findValidCode, consumeValidCode: h.consumeValidCode },
  userRepository: { findById: h.findById },
  oauthGrantRepository: { findGrant: h.findGrant },
  oauthClientSignInRepository: { recordSignIn: vi.fn() },
  oauthClientRepository: {
    findByClientId: h.findByClientId,
    verifyClientSecret: vi.fn(),
    markRegistrationUsed: h.markRegistrationUsed,
  },
  oauthRefreshTokenRepository: {
    findByFamilyId: h.findByFamilyId,
    rotate: h.rotate,
    revokeFamily: h.revokeFamily,
    create: h.create,
  },
  cacheRepository: { tryIncrementWithinLimitFixedWindow: h.tryIncrement },
}));
vi.mock('@bike4mind/services', () => ({
  isTokenVersionCurrent: (a?: number, b?: number) => (a ?? 0) === (b ?? 0),
  authSessionService: {
    parseRefreshToken: (t: string) => {
      const [sid, secret] = t.split('.');
      return sid && secret ? { sid, secret } : null;
    },
    hashRefreshSecret: (s: string) => `h:${s}`,
    generateRefreshSecret: () => 'secret1',
    buildRefreshToken: (sid: string, secret: string) => `${sid}.${secret}`,
  },
}));
vi.mock('@server/auth/oauthRefreshToken', () => ({
  mintRefreshFamily: h.mintRefreshFamily,
  refreshFamilyExpiresAt: () => new Date('2030-01-01T00:00:00Z'),
}));
vi.mock('@bike4mind/server-utils/auth/assertAccountStateUsable', () => ({ assertAccountStateUsable: vi.fn() }));
vi.mock('@server/auth/withAccountNotPurging', () => ({ withAccountNotPurging: vi.fn() }));
vi.mock('@server/auth/issueSession', () => ({ issueSessionForRequest: h.issueSessionForRequest }));
vi.mock('@server/auth/tokenGenerator', () => ({
  ACCESS_TOKEN_TTL_SECONDS: 1800,
  authTokenGenerator: { signAccessToken: h.signAccessToken },
}));

import handler from '../token';

const APP_URL = 'https://app.example';
const MCP = `${APP_URL}/mcp`;
const CIMD = 'https://claude.example/oauth/client.json';
const REDIRECT = 'https://claude.example/callback';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const SCOPES = ['me:read', 'notebooks:read'];

type Body = Record<string, unknown> & { error?: string; access_token?: string; refresh_token?: string };
type Res = { statusCode: number; body?: Body; headers: Record<string, unknown> };

async function call(body: Record<string, unknown>): Promise<Res> {
  const res = {
    statusCode: 200,
    headers: {} as Record<string, unknown>,
    body: undefined as Body | undefined,
    setHeader(k: string, v: unknown) {
      res.headers[k] = v;
    },
    status(c: number) {
      res.statusCode = c;
      return res;
    },
    json(b: Body) {
      res.body = b;
      return res;
    },
  };
  await (handler as unknown as (req: unknown, r: unknown) => Promise<unknown>)(
    { body, logger: { warn: vi.fn(), info: vi.fn() } },
    res
  );
  return res;
}

const codeBody = {
  grant_type: 'authorization_code',
  code: 'the-code',
  redirect_uri: REDIRECT,
  client_id: CIMD,
  code_verifier: VERIFIER,
  resource: MCP,
};

const connectorCode = {
  clientId: CIMD,
  redirectUri: REDIRECT,
  codeChallenge: 'c'.repeat(43),
  scopes: SCOPES,
  userId: 'u1',
  resource: MCP,
};

describe('POST /api/oauth/token for an MCP connector', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.APP_URL = APP_URL;
    (h.findById as Mock).mockResolvedValue({ id: 'u1', email: 'u@x.com', tokenVersion: 2 });
    (h.findGrant as Mock).mockResolvedValue({ id: 'g1', scopes: SCOPES });
    (h.findValidCode as Mock).mockResolvedValue(connectorCode);
    (h.consumeValidCode as Mock).mockResolvedValue(connectorCode);
    (h.verifyPkce as Mock).mockReturnValue(true);
  });

  it('exchanges a code for an opaque b4mc_ token and a refresh token, never a session or id_token', async () => {
    const res = await call(codeBody);

    expect(res.statusCode).toBe(200);
    expect(res.body?.access_token).toMatch(/^b4mc_[\w-]+\.[\w-]+$/);
    expect(res.body?.refresh_token).toMatch(/^[\w-]+\.secret1$/);
    expect(res.body).not.toHaveProperty('id_token');
    expect(res.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: SCOPES.join(' ') });
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(h.issueSessionForRequest).not.toHaveBeenCalled();
    expect(h.signAccessToken).not.toHaveBeenCalled();
    expect(h.generateIdToken).not.toHaveBeenCalled();
    // The family is bound to the MCP resource and stores only hashes.
    const stored = (h.create as Mock).mock.calls[0][0];
    expect(stored).toMatchObject({ userId: 'u1', clientId: CIMD, scopes: SCOPES, tokenVersion: 2, resource: MCP });
    expect(stored.accessTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(res.body!.access_token!.split('.')[1]);
  });

  it('refuses a missing resource (invalid_target) without touching the code', async () => {
    const res = await call({ ...codeBody, resource: undefined });
    expect(res.statusCode).toBe(400);
    expect(res.body?.error).toBe('invalid_target');
    expect(h.findValidCode).not.toHaveBeenCalled();
  });

  it('refuses a resource other than the MCP endpoint, even one differing only by a trailing slash', async () => {
    for (const resource of [`${MCP}/`, `${APP_URL}/api`, 'https://evil.example/mcp']) {
      const res = await call({ ...codeBody, resource });
      expect(res.body?.error).toBe('invalid_target');
    }
    expect(h.consumeValidCode).not.toHaveBeenCalled();
  });

  it('refuses a code minted without the resource', async () => {
    (h.findValidCode as Mock).mockResolvedValue({ ...connectorCode, resource: undefined });
    const res = await call(codeBody);
    expect(res.body?.error).toBe('invalid_grant');
    expect(h.create).not.toHaveBeenCalled();
  });

  it('requires PKCE', async () => {
    (h.verifyPkce as Mock).mockReturnValue(false);
    const res = await call(codeBody);
    expect(res.body?.error).toBe('invalid_grant');
    expect(h.consumeValidCode).not.toHaveBeenCalled();
  });

  it('refuses a code whose grant was revoked before the exchange', async () => {
    (h.findGrant as Mock).mockResolvedValue(null);
    const res = await call(codeBody);
    expect(res.body?.error).toBe('access_denied');
    expect(h.create).not.toHaveBeenCalled();
  });

  it('sends a registered mcp-connector client to the connector branch, never to session issuance', async () => {
    (h.validateClient as Mock).mockResolvedValue({ clientId: 'b4m_conn_1', clientType: 'mcp-connector' });
    (h.findValidCode as Mock).mockResolvedValue({ ...connectorCode, clientId: 'b4m_conn_1' });
    (h.consumeValidCode as Mock).mockResolvedValue({ ...connectorCode, clientId: 'b4m_conn_1' });

    const res = await call({ ...codeBody, client_id: 'b4m_conn_1' });

    expect(res.body?.access_token).toMatch(/^b4mc_/);
    expect(h.issueSessionForRequest).not.toHaveBeenCalled();
    expect(h.markRegistrationUsed).toHaveBeenCalledWith('b4m_conn_1');
  });

  it('marks the registration used before spending the code, which a failed write leaves usable', async () => {
    (h.markRegistrationUsed as Mock).mockRejectedValueOnce(new Error('write failed'));
    await expect(call(codeBody)).rejects.toThrow('write failed');
    expect(h.consumeValidCode).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('does not mark a registration used when PKCE fails', async () => {
    (h.verifyPkce as Mock).mockReturnValue(false);
    await call(codeBody);
    expect(h.markRegistrationUsed).not.toHaveBeenCalled();
  });

  it('refuses a resource from a first-party or relying-party client (invalid_target)', async () => {
    for (const clientType of ['first-party', 'relying-party']) {
      (h.validateClient as Mock).mockResolvedValue({
        clientId: 'client-1',
        clientType,
        tokenEndpointAuthMethod: 'none',
      });
      const res = await call({ ...codeBody, client_id: 'client-1' });
      expect(res.body?.error).toBe('invalid_target');
    }
    expect(h.issueSessionForRequest).not.toHaveBeenCalled();
  });

  it('never redeems a connector code as a first-party session', async () => {
    (h.validateClient as Mock).mockResolvedValue({
      clientId: 'client-1',
      clientType: 'first-party',
      tokenEndpointAuthMethod: 'none',
    });
    (h.findValidCode as Mock).mockResolvedValue({ ...connectorCode, clientId: 'client-1' });

    const res = await call({ ...codeBody, client_id: 'client-1', resource: undefined });

    expect(res.body?.error).toBe('invalid_grant');
    expect(h.issueSessionForRequest).not.toHaveBeenCalled();
  });

  describe('refresh_token', () => {
    const family = {
      familyId: 'fam1',
      userId: 'u1',
      clientId: CIMD,
      scopes: SCOPES,
      tokenHash: 'h:secret0',
      tokenVersion: 2,
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      revokedAt: null,
      resource: MCP,
    };
    const refreshBody = { grant_type: 'refresh_token', refresh_token: 'fam1.secret0', client_id: CIMD };

    beforeEach(() => {
      (h.findByFamilyId as Mock).mockResolvedValue(family);
      (h.rotate as Mock).mockResolvedValue({ ...family, tokenHash: 'h:secret1' });
    });

    it('rotates the refresh token and replaces the access token in the same swap', async () => {
      const res = await call(refreshBody);

      expect(res.statusCode).toBe(200);
      expect(res.body?.refresh_token).toBe('fam1.secret1');
      expect(res.body?.access_token).toMatch(/^b4mc_fam1\./);
      const [, swap] = (h.rotate as Mock).mock.calls[0];
      expect(swap).toMatchObject({ expectedHash: 'h:secret0', nextHash: 'h:secret1' });
      expect(swap.nextAccess.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(h.findByClientId).not.toHaveBeenCalled();
    });

    it('revokes the whole family when a superseded refresh token is replayed', async () => {
      const res = await call({ ...refreshBody, refresh_token: 'fam1.old' });
      expect(res.body?.error).toBe('invalid_grant');
      expect(h.revokeFamily).toHaveBeenCalledWith('fam1');
      expect(h.rotate).not.toHaveBeenCalled();
    });

    it('refuses a relying-party family presented as a connector refresh, without revoking it', async () => {
      (h.findByFamilyId as Mock).mockResolvedValue({ ...family, resource: null });
      const res = await call(refreshBody);
      expect(res.body?.error).toBe('invalid_grant');
      expect(h.revokeFamily).not.toHaveBeenCalled();
    });

    it('refuses a connector family on the relying-party path', async () => {
      (h.findByClientId as Mock).mockResolvedValue({
        clientId: 'client-1',
        clientType: 'relying-party',
        tokenEndpointAuthMethod: 'none',
      });
      (h.findByFamilyId as Mock).mockResolvedValue({ ...family, clientId: 'client-1' });
      const res = await call({ ...refreshBody, client_id: 'client-1' });
      expect(res.body?.error).toBe('invalid_grant');
      expect(h.signAccessToken).not.toHaveBeenCalled();
    });

    it('refuses a wrong resource and a narrowed scope', async () => {
      expect((await call({ ...refreshBody, resource: `${APP_URL}/api` })).body?.error).toBe('invalid_target');
      expect((await call({ ...refreshBody, scope: 'me:read' })).body?.error).toBe('invalid_scope');
      expect(h.rotate).not.toHaveBeenCalled();
    });

    it('refuses after the user bumps tokenVersion', async () => {
      (h.findById as Mock).mockResolvedValue({ id: 'u1', tokenVersion: 3 });
      expect((await call(refreshBody)).body?.error).toBe('invalid_grant');
    });
  });
});
