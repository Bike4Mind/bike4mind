import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

/**
 * The MCP connector branch of POST /api/oauth/code: a Client ID Metadata Document client must name the MCP resource,
 * use PKCE and request only allowlisted scopes; it gets a consent prompt before any code, and its code is bound to the
 * resource. Every other client is refused a resource.
 */

const h = vi.hoisted(() => ({
  validateClient: vi.fn(),
  generateAuthCode: vi.fn(async () => 'the-code'),
  findGrant: vi.fn(),
  upsertGrant: vi.fn(),
  resolveClientMetadataDocument: vi.fn(),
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
vi.mock('@server/auth/oauthServer', () => ({
  validateClient: h.validateClient,
  generateAuthCode: h.generateAuthCode,
}));
vi.mock('@bike4mind/database/models/auth/OAuthGrantModel', () => ({
  oauthGrantRepository: { findGrant: h.findGrant, upsertGrant: h.upsertGrant },
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyAccessGate', () => ({
  API_KEY_ACCESS_DENIED_MESSAGE: 'API keys require an active paid subscription',
  SUBSCRIPTION_REQUIRED_ERROR: 'subscription_required',
  resolveApiKeyAccessTier: async () => 'full',
}));
vi.mock('@server/analytics/oauthSignupCredit', () => ({ creditOAuthSignup: vi.fn() }));
vi.mock('@server/auth/mcpConnector/clientMetadataDocument', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveClientMetadataDocument: h.resolveClientMetadataDocument,
}));

import handler from '../code';

const APP_URL = 'https://app.example';
const MCP = `${APP_URL}/mcp`;
const CIMD = 'https://claude.example/oauth/client.json';
const REDIRECT = 'https://claude.example/callback';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

type Body = {
  error?: string;
  code?: string;
  iss?: string;
  consent_required?: boolean;
  client_name?: string;
  scopes?: string[];
};
type Res = { statusCode: number; body?: Body };

async function call(body: Record<string, unknown>): Promise<Res> {
  const res = {
    statusCode: 200,
    body: undefined as Body | undefined,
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
    { body, user: { id: 'u1' }, logger: { warn: vi.fn(), info: vi.fn() } },
    res
  );
  return res;
}

const request = (overrides: Record<string, unknown> = {}) => ({
  client_id: CIMD,
  redirect_uri: REDIRECT,
  scope: 'me:read notebooks:read',
  code_challenge: CHALLENGE,
  code_challenge_method: 'S256',
  resource: MCP,
  ...overrides,
});

describe('POST /api/oauth/code for an MCP connector', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.APP_URL = APP_URL;
    (h.resolveClientMetadataDocument as Mock).mockResolvedValue({
      clientId: CIMD,
      clientName: 'Claude',
      redirectUris: [REDIRECT, 'http://127.0.0.1/callback'],
    });
    (h.findGrant as Mock).mockResolvedValue(null);
  });

  it('asks for consent first, naming the client by its document and its host', async () => {
    const res = await call(request());
    expect(res.body).toEqual({
      consent_required: true,
      client_name: 'Claude',
      client_host: 'claude.example',
      scopes: ['me:read', 'notebooks:read'],
      granted_scopes: [],
      exposure_ceiling: 'private',
      ceiling_options: ['private', 'organization', 'public'],
      client_verified: true,
      spending_scopes: [],
      monthly_spend_cap: null,
      iss: APP_URL,
    });
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it('records the grant on Allow and mints a resource-bound code, with iss (RFC 9207)', async () => {
    const res = await call(request({ consent: true }));

    expect(res.body).toEqual({ code: 'the-code', iss: APP_URL });
    expect(h.upsertGrant).toHaveBeenCalledWith({
      userId: 'u1',
      clientId: CIMD,
      scopes: ['me:read', 'notebooks:read'],
      source: 'mcp-connector',
      exposureCeiling: 'private',
      clientName: 'Claude',
      clientUnverified: false,
    });
    expect(h.generateAuthCode).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: CIMD, redirectUri: REDIRECT, resource: MCP, codeChallenge: CHALLENGE })
    );
  });

  it('prompts again for a remembered consent, on an https and a loopback redirect alike', async () => {
    (h.findGrant as Mock).mockResolvedValue({ scopes: ['me:read', 'notebooks:read'] });
    expect((await call(request())).body?.consent_required).toBe(true);

    const loopback = await call(request({ redirect_uri: 'http://127.0.0.1:50123/callback' }));
    expect(loopback.body?.consent_required).toBe(true);
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it('passes the chosen exposure ceiling through to the grant', async () => {
    await call(request({ consent: true, exposure_ceiling: 'public' }));
    expect(h.upsertGrant).toHaveBeenCalledWith(expect.objectContaining({ exposureCeiling: 'public' }));
  });

  it('passes the ticked spending scopes and the cap through to the grant', async () => {
    await call(
      request({ scope: 'me:read ai:chat', consent: true, spending_scopes: ['ai:chat'], monthly_spend_cap: 400 })
    );
    expect(h.upsertGrant).toHaveBeenCalledWith(
      expect.objectContaining({ scopes: ['me:read', 'ai:chat'], monthlySpendCap: 400 })
    );
  });

  it.each([0, -5, 1.5])('refuses a monthly spend cap of %s', async monthly_spend_cap => {
    const res = await call(
      request({ scope: 'me:read ai:chat', consent: true, spending_scopes: ['ai:chat'], monthly_spend_cap })
    );
    expect(res.statusCode).toBe(400);
    expect(h.upsertGrant).not.toHaveBeenCalled();
  });

  it('refuses an exposure ceiling outside the enum', async () => {
    const res = await call(request({ consent: true, exposure_ceiling: 'everyone' }));
    expect(res.statusCode).toBe(400);
    expect(h.upsertGrant).not.toHaveBeenCalled();
  });

  it('defaults to the non-spending MCP scopes when none are requested', async () => {
    const res = await call(request({ scope: undefined }));
    expect(res.body?.scopes).toContain('me:read');
    expect(res.body?.scopes).not.toContain('ai:chat');
    expect(res.body?.scopes).not.toContain('openid');
  });

  it.each([
    ['admin:*'],
    ['api-keys:manage'],
    ['personas:mint'],
    ['datalake:share'],
    ['openid'],
    ['email'],
    ['profile'],
  ])('refuses the disallowed scope %s', async scope => {
    const res = await call(request({ scope: `me:read ${scope}`, consent: true }));
    expect(res.statusCode).toBe(400);
    expect(res.body?.error).toBe('invalid_scope');
    expect(h.upsertGrant).not.toHaveBeenCalled();
  });

  it('ignores offline_access, since a connector is always issued a refresh token', async () => {
    const res = await call(request({ scope: 'me:read offline_access' }));
    expect(res.statusCode).toBe(200);
    expect(res.body?.scopes).toEqual(['me:read']);
  });

  it('refuses a grant that holds no MCP scope, since it could never reach /mcp', async () => {
    const res = await call(request({ scope: 'agents:read' }));
    expect(res.body?.error).toBe('invalid_scope');
  });

  it('refuses a missing or mismatched resource', async () => {
    for (const resource of [undefined, `${MCP}/`, `${APP_URL}/api/mcp`]) {
      const res = await call(request({ resource, consent: true }));
      expect(res.body?.error).toBe('invalid_target');
    }
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it('requires PKCE', async () => {
    const res = await call(request({ code_challenge: undefined, code_challenge_method: undefined, consent: true }));
    expect(res.body?.error).toBe('invalid_request');
  });

  it('refuses a redirect_uri the document does not list', async () => {
    const res = await call(request({ redirect_uri: 'https://claude.example/other' }));
    expect(res.body?.error).toBe('unauthorized_client');
    expect(h.findGrant).not.toHaveBeenCalled();
  });

  it('refuses a resource from a client that is not a connector', async () => {
    (h.validateClient as Mock).mockResolvedValue({
      clientId: 'client-1',
      clientType: 'first-party',
      tokenEndpointAuthMethod: 'none',
      allowedScopes: ['openid', 'email', 'profile'],
    });
    const res = await call(request({ client_id: 'client-1', scope: 'openid' }));
    expect(res.body?.error).toBe('invalid_target');
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it('refuses a spend opt-in from a client that is not a connector', async () => {
    (h.validateClient as Mock).mockResolvedValue({
      clientId: 'client-1',
      clientType: 'relying-party',
      tokenEndpointAuthMethod: 'none',
      allowedScopes: ['openid', 'email', 'profile'],
    });
    const res = await call(
      request({ client_id: 'client-1', scope: 'openid', resource: undefined, monthly_spend_cap: 100 })
    );
    expect(res.statusCode).toBe(400);
    expect(res.body?.error).toBe('invalid_request');
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it('refuses an exposure ceiling from a client that is not a connector', async () => {
    (h.validateClient as Mock).mockResolvedValue({
      clientId: 'client-1',
      clientType: 'relying-party',
      tokenEndpointAuthMethod: 'none',
      allowedScopes: ['openid', 'email', 'profile'],
    });
    const res = await call(
      request({ client_id: 'client-1', scope: 'openid', resource: undefined, exposure_ceiling: 'private' })
    );
    expect(res.statusCode).toBe(400);
    expect(res.body?.error).toBe('invalid_request');
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });
});

describe('POST /api/oauth/code for a dynamically registered connector', () => {
  const DCR = 'mcp_registered';
  const DCR_REDIRECT = 'http://127.0.0.1:50123/callback';
  const row = (registrationVerified?: boolean) => ({
    clientId: DCR,
    name: 'Some app',
    clientType: 'mcp-connector',
    redirectUris: ['http://127.0.0.1:33418/callback'],
    ...(registrationVerified === undefined ? {} : { registrationVerified }),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.APP_URL = APP_URL;
    (h.findGrant as Mock).mockResolvedValue(null);
  });

  it('treats a row without the flag as verified', async () => {
    (h.validateClient as Mock).mockResolvedValue(row());
    const res = await call(request({ client_id: DCR, redirect_uri: DCR_REDIRECT }));
    expect(res.body).toMatchObject({ consent_required: true, client_verified: true });
  });

  it('holds an unverified registration to private and non-spending scopes', async () => {
    (h.validateClient as Mock).mockResolvedValue(row(false));
    const prompt = await call(request({ client_id: DCR, redirect_uri: DCR_REDIRECT }));
    expect(prompt.body).toMatchObject({ consent_required: true, client_verified: false, ceiling_options: ['private'] });

    const paid = await call(request({ client_id: DCR, redirect_uri: DCR_REDIRECT, scope: 'me:read ai:chat' }));
    expect(paid.statusCode).toBe(200);
    expect(paid.body).toMatchObject({
      consent_required: true,
      scopes: ['me:read'],
      withheld_scopes: ['ai:chat'],
      client_host: '127.0.0.1',
    });

    const onlyPaid = await call(request({ client_id: DCR, redirect_uri: DCR_REDIRECT, scope: 'ai:chat' }));
    expect(onlyPaid.statusCode).toBe(403);
    expect(onlyPaid.body).toMatchObject({ error: 'access_denied', paid_scopes: ['ai:chat'] });
    expect(h.upsertGrant).not.toHaveBeenCalled();

    await call(request({ client_id: DCR, redirect_uri: DCR_REDIRECT, scope: 'me:read ai:chat', consent: true }));
    expect(h.upsertGrant).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: DCR, clientUnverified: true, scopes: ['me:read'] })
    );
  });
});
