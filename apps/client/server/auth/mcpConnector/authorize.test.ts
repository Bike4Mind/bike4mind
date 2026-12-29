import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

const h = vi.hoisted(() => ({
  tier: vi.fn(async (): Promise<'full' | 'nonSpending' | 'none'> => 'full'),
  findGrant: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
  upsertGrant: vi.fn(),
  generateAuthCode: vi.fn(async () => 'the-code'),
}));

vi.mock('@bike4mind/server-utils/utils/apiKeyAccessGate', () => ({
  API_KEY_ACCESS_DENIED_MESSAGE: 'API keys require an active paid subscription',
  SUBSCRIPTION_REQUIRED_ERROR: 'subscription_required',
  resolveApiKeyAccessTier: h.tier,
}));
vi.mock('@bike4mind/database/models/auth/OAuthGrantModel', () => ({
  oauthGrantRepository: { findGrant: h.findGrant, upsertGrant: h.upsertGrant },
}));
vi.mock('@server/auth/oauthServer', () => ({ generateAuthCode: h.generateAuthCode }));

import { isNonSpendingApiKeyScope } from '@bike4mind/common';
import { MCP_CONNECTOR_DEFAULT_SCOPES, authorizeConnector } from './authorize';

const APP_URL = 'https://app.example';
const client = {
  clientId: 'https://claude.example/c.json',
  name: 'Claude',
  redirectUris: ['https://claude.example/cb'],
  verified: true,
};

type Body = Record<string, unknown>;
const call = async (
  scope: string,
  consent = true,
  extra: {
    exposureCeiling?: 'private' | 'organization' | 'public';
    redirectUri?: string;
    client?: typeof client;
    spendingScopes?: string[];
    monthlySpendCap?: number;
  } = {}
) => {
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
  await authorizeConnector(
    res as never,
    {
      user: { id: 'u1' } as never,
      userId: 'u1',
      client: extra.client ?? client,
      redirectUri: extra.redirectUri ?? 'https://claude.example/cb',
      scope,
      resource: `${APP_URL}/mcp`,
      codeChallenge: 'challenge',
      consent,
      exposureCeiling: extra.exposureCeiling,
      spendingScopes: extra.spendingScopes,
      monthlySpendCap: extra.monthlySpendCap,
    },
    vi.fn()
  );
  return res;
};

describe('authorizeConnector paid-scope gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.APP_URL = APP_URL;
    (h.tier as Mock).mockResolvedValue('full');
  });

  it('refuses a spending scope for an account without paid standing, before recording any consent', async () => {
    (h.tier as Mock).mockResolvedValue('nonSpending');
    const res = await call('me:read ai:chat');

    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual(
      expect.objectContaining({
        error: 'subscription_required',
        paid_scopes: ['ai:chat'],
        upgrade_url: `${APP_URL}/subscribe`,
      })
    );
    expect(String(res.body?.error_description)).toContain('require an active paid subscription: ai:chat');
    expect(h.upsertGrant).not.toHaveBeenCalled();
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it('still grants non-spending scopes to an account without paid standing', async () => {
    (h.tier as Mock).mockResolvedValue('nonSpending');
    const res = await call('me:read notebooks:read');
    expect(res.body).toEqual({ code: 'the-code', iss: APP_URL });
  });

  it('refuses every scope when the paid-only switch refuses the account outright', async () => {
    (h.tier as Mock).mockResolvedValue('none');
    const res = await call('me:read');

    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual(
      expect.objectContaining({ error: 'subscription_required', upgrade_url: `${APP_URL}/subscribe` })
    );
    expect(h.upsertGrant).not.toHaveBeenCalled();
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it('fails closed when the access tier cannot be read', async () => {
    (h.tier as Mock).mockRejectedValue(new Error('settings read failed'));
    await expect(call('me:read ai:chat')).rejects.toThrow('settings read failed');
    expect(h.findGrant).not.toHaveBeenCalled();
    expect(h.upsertGrant).not.toHaveBeenCalled();
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it('allows a spending scope for a paid account that opts in with a cap', async () => {
    const res = await call('me:read ai:chat', true, { spendingScopes: ['ai:chat'], monthlySpendCap: 500 });
    expect(res.body).toEqual({ code: 'the-code', iss: APP_URL });
  });
});

describe('authorizeConnector spending opt-in', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.APP_URL = APP_URL;
    (h.tier as Mock).mockResolvedValue('full');
    (h.findGrant as Mock).mockResolvedValue(null);
  });

  it('offers each requested spending scope for opt-in, with the stored cap', async () => {
    (h.findGrant as Mock).mockResolvedValue({ scopes: ['me:read', 'ai:generate'], monthlySpendCap: 250 });
    const res = await call('me:read ai:chat ai:generate bob:run', false);

    expect(res.body).toEqual(
      expect.objectContaining({
        consent_required: true,
        // ai:generate is already allowed, so it needs no new opt-in.
        spending_scopes: ['ai:chat', 'bob:run'],
        monthly_spend_cap: 250,
      })
    );
  });

  it('reports no cap and no opt-in for a request without spending scopes', async () => {
    const res = await call('me:read notebooks:read', false);
    expect(res.body).toEqual(expect.objectContaining({ spending_scopes: [], monthly_spend_cap: null }));
  });

  it('leaves every spending scope out of the grant and the code on a bare Allow (default off)', async () => {
    const res = await call('me:read ai:chat ai:generate bob:run');

    expect(res.body).toEqual({ code: 'the-code', iss: APP_URL });
    expect(h.upsertGrant).toHaveBeenCalledWith(expect.objectContaining({ scopes: ['me:read'] }));
    expect((h.upsertGrant as Mock).mock.calls[0][0]).not.toHaveProperty('monthlySpendCap');
    expect(h.generateAuthCode).toHaveBeenCalledWith(expect.objectContaining({ scopes: ['me:read'] }));
  });

  it('grants only the ticked spending scopes and stores the cap on the grant', async () => {
    await call('me:read ai:chat ai:generate', true, { spendingScopes: ['ai:chat'], monthlySpendCap: 300 });

    expect(h.upsertGrant).toHaveBeenCalledWith(
      expect.objectContaining({ scopes: ['me:read', 'ai:chat'], monthlySpendCap: 300 })
    );
    expect(h.generateAuthCode).toHaveBeenCalledWith(expect.objectContaining({ scopes: ['me:read', 'ai:chat'] }));
  });

  it('keeps a spending scope an earlier consent allowed without a new opt-in', async () => {
    (h.findGrant as Mock).mockResolvedValue({ scopes: ['ai:chat'], monthlySpendCap: 100 });
    await call('me:read ai:chat');

    expect(h.upsertGrant).toHaveBeenCalledWith(expect.objectContaining({ scopes: ['me:read', 'ai:chat'] }));
    expect((h.upsertGrant as Mock).mock.calls[0][0]).not.toHaveProperty('monthlySpendCap');
  });

  it('offers a held spending scope again when the grant has no cap', async () => {
    (h.findGrant as Mock).mockResolvedValue({ scopes: ['ai:chat'], monthlySpendCap: null });
    const res = await call('me:read ai:chat', false);

    expect(res.body).toEqual(expect.objectContaining({ spending_scopes: ['ai:chat'] }));
  });

  it('refuses an opt-in without a cap, storing nothing', async () => {
    const res = await call('me:read ai:chat', true, { spendingScopes: ['ai:chat'] });

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual(expect.objectContaining({ error: 'invalid_request' }));
    expect(h.upsertGrant).not.toHaveBeenCalled();
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it('refuses an opt-in to a scope the request did not ask for', async () => {
    const res = await call('me:read', true, { spendingScopes: ['ai:chat'], monthlySpendCap: 50 });

    expect(res.statusCode).toBe(400);
    expect(String(res.body?.error_description)).toContain('ai:chat');
    expect(h.upsertGrant).not.toHaveBeenCalled();
  });

  it('refuses an Allow that would grant nothing', async () => {
    const res = await call('ai:chat');

    expect(res.statusCode).toBe(400);
    expect(h.upsertGrant).not.toHaveBeenCalled();
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });
});

describe('authorizeConnector consent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.APP_URL = APP_URL;
    (h.tier as Mock).mockResolvedValue('full');
    (h.findGrant as Mock).mockResolvedValue(null);
  });

  it('prompts an https connector whose saved grant already covers the scopes', async () => {
    (h.findGrant as Mock).mockResolvedValue({ scopes: ['me:read'], exposureCeiling: 'organization' });
    const res = await call('me:read', false);

    expect(res.body).toEqual({
      consent_required: true,
      client_name: 'Claude',
      client_host: 'claude.example',
      scopes: ['me:read'],
      granted_scopes: ['me:read'],
      exposure_ceiling: 'organization',
      ceiling_options: ['private', 'organization', 'public'],
      client_verified: true,
      spending_scopes: [],
      monthly_spend_cap: null,
      iss: APP_URL,
    });
    expect(h.upsertGrant).not.toHaveBeenCalled();
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it('returns the step-up delta: requested scopes next to the ones already granted', async () => {
    (h.findGrant as Mock).mockResolvedValue({ scopes: ['me:read'] });
    const res = await call('me:read notebooks:read', false);

    expect(res.body).toMatchObject({
      scopes: ['me:read', 'notebooks:read'],
      granted_scopes: ['me:read'],
      exposure_ceiling: 'private',
    });
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it('offers only the private ceiling to an account without paid standing', async () => {
    (h.tier as Mock).mockResolvedValue('nonSpending');
    const res = await call('me:read', false);
    expect(res.body).toMatchObject({ consent_required: true, granted_scopes: [], ceiling_options: ['private'] });
  });

  it('preselects private when the stored ceiling is above what the account may now choose', async () => {
    (h.tier as Mock).mockResolvedValue('nonSpending');
    (h.findGrant as Mock).mockResolvedValue({ scopes: ['me:read'], exposureCeiling: 'public' });
    const res = await call('me:read', false);
    expect(res.body).toMatchObject({ exposure_ceiling: 'private', ceiling_options: ['private'] });
  });

  it('stores the chosen ceiling and the client name on consent', async () => {
    const res = await call('me:read artifacts:publish', true, { exposureCeiling: 'organization' });

    expect(res.body).toEqual({ code: 'the-code', iss: APP_URL });
    expect(h.upsertGrant).toHaveBeenCalledWith({
      userId: 'u1',
      clientId: client.clientId,
      scopes: ['me:read', 'artifacts:publish'],
      source: 'mcp-connector',
      exposureCeiling: 'organization',
      clientName: 'Claude',
      clientUnverified: false,
    });
  });

  it('stores a private ceiling when the consent names none', async () => {
    await call('me:read');
    expect(h.upsertGrant).toHaveBeenCalledWith(expect.objectContaining({ exposureCeiling: 'private' }));
  });

  it('refuses a ceiling above private for an account without paid standing, storing nothing', async () => {
    (h.tier as Mock).mockResolvedValue('nonSpending');
    const res = await call('me:read', true, { exposureCeiling: 'organization' });

    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({
      error: 'subscription_required',
      error_description: 'An exposure ceiling above private requires an active paid subscription',
      upgrade_url: `${APP_URL}/subscribe`,
    });
    expect(h.upsertGrant).not.toHaveBeenCalled();
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it("shows a registered client's redirect host, since its id is not a URL", async () => {
    const res = { body: undefined as Body | undefined, status: () => res, json: (b: Body) => (res.body = b) };
    await authorizeConnector(
      res as never,
      {
        user: { id: 'u1' } as never,
        userId: 'u1',
        client: {
          clientId: 'b4m-connector-1',
          name: 'Registered',
          redirectUris: ['https://r.example/cb'],
          verified: true,
        },
        redirectUri: 'https://r.example/cb',
        scope: 'me:read',
        resource: `${APP_URL}/mcp`,
        codeChallenge: 'challenge',
      },
      vi.fn()
    );
    expect(res.body).toMatchObject({ client_name: 'Registered', client_host: 'r.example' });
  });
});

describe('the email campaign scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.APP_URL = APP_URL;
    (h.tier as Mock).mockResolvedValue('full');
    (h.findGrant as Mock).mockResolvedValue(null);
  });

  it('is not a connector default', async () => {
    expect(MCP_CONNECTOR_DEFAULT_SCOPES).not.toContain('email-campaigns:write');
    expect((await call('', false)).body?.scopes).not.toContain('email-campaigns:write');
  });

  it('is refused when a connector requests it', async () => {
    const res = await call('me:read email-campaigns:write', true);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_scope' });
    expect(h.upsertGrant).not.toHaveBeenCalled();
  });
});

describe('authorizeConnector unverified client', () => {
  const unverified = {
    clientId: 'mcp_unverified',
    name: 'Some app',
    redirectUris: ['https://elsewhere.example/cb'],
    verified: false,
  };
  const opts = (extra: { exposureCeiling?: 'private' | 'organization' | 'public' } = {}) => ({
    client: unverified,
    redirectUri: 'https://elsewhere.example/cb',
    ...extra,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.APP_URL = APP_URL;
    (h.tier as Mock).mockResolvedValue('full');
    (h.findGrant as Mock).mockResolvedValue(null);
  });

  it('narrows the default scopes to the non-spending ones on a paid account, listing the rest as withheld', async () => {
    const res = await call('', false, opts());
    const expected = MCP_CONNECTOR_DEFAULT_SCOPES.filter(isNonSpendingApiKeyScope);
    expect(expected.length).toBeGreaterThan(0);
    expect(res.body).toMatchObject({ consent_required: true, scopes: expected, client_host: 'elsewhere.example' });
    expect(res.body?.withheld_scopes).toEqual(MCP_CONNECTOR_DEFAULT_SCOPES.filter(s => !isNonSpendingApiKeyScope(s)));
    // Literals, so a paid default misclassified as non-spending in common cannot slip into the expectation above.
    const paidDefaults = ['datalake:query', 'functions:invoke', 'functions:author'];
    expect(res.body?.withheld_scopes).toEqual(expect.arrayContaining(paidDefaults));
    for (const s of paidDefaults) expect(res.body?.scopes).not.toContain(s);
  });

  it('narrows a requested spending scope away at consent on a paid account', async () => {
    const res = await call('me:read ai:chat', false, opts());
    expect(res.body).toMatchObject({ consent_required: true, scopes: ['me:read'], withheld_scopes: ['ai:chat'] });
  });

  it('mints a grant and code without the spending scope', async () => {
    const res = await call('me:read ai:chat', true, opts());
    expect(res.body).toEqual({ code: 'the-code', iss: APP_URL });
    expect(h.upsertGrant).toHaveBeenCalledWith(
      expect.objectContaining({ scopes: ['me:read'], clientUnverified: true })
    );
    expect(h.generateAuthCode).toHaveBeenCalledWith(expect.objectContaining({ scopes: ['me:read'] }));
  });

  it('refuses when nothing MCP-usable is left after narrowing, storing nothing', async () => {
    const res = await call('ai:chat', true, opts());
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: 'access_denied', paid_scopes: ['ai:chat'] });
    expect(String(res.body?.error_description)).toContain('not verified');
    expect(h.upsertGrant).not.toHaveBeenCalled();
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it('keeps refusing spending scopes for an account without paid standing', async () => {
    (h.tier as Mock).mockResolvedValue('nonSpending');
    const res = await call('me:read ai:chat', false, opts());
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: 'subscription_required', paid_scopes: ['ai:chat'] });
  });

  it('offers only the private ceiling to a paid account and flags the client', async () => {
    const res = await call('me:read', false, opts());
    expect(res.body).toMatchObject({ consent_required: true, ceiling_options: ['private'], client_verified: false });
  });

  it('refuses a ceiling above private for a paid account, storing nothing', async () => {
    const res = await call('me:read', true, opts({ exposureCeiling: 'public' }));
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: 'access_denied' });
    expect(h.upsertGrant).not.toHaveBeenCalled();
    expect(h.generateAuthCode).not.toHaveBeenCalled();
  });

  it('records the grant as from an unverified client', async () => {
    const res = await call('me:read notebooks:read', true, opts());
    expect(res.body).toEqual({ code: 'the-code', iss: APP_URL });
    expect(h.upsertGrant).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: 'mcp_unverified', exposureCeiling: 'private', clientUnverified: true })
    );
  });
});
