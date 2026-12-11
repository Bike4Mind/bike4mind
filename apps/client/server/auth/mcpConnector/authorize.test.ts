import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

const h = vi.hoisted(() => ({
  tier: vi.fn(async (): Promise<'full' | 'nonSpending' | 'none'> => 'full'),
  findGrant: vi.fn(async () => null),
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

import { authorizeConnector } from './authorize';

const APP_URL = 'https://app.example';
const client = {
  clientId: 'https://claude.example/c.json',
  name: 'Claude',
  redirectUris: ['https://claude.example/cb'],
};

type Body = Record<string, unknown>;
const call = async (scope: string, consent = true) => {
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
      client,
      redirectUri: 'https://claude.example/cb',
      scope,
      resource: `${APP_URL}/mcp`,
      codeChallenge: 'challenge',
      consent,
      forceConsent: false,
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

  it('allows a spending scope for a paid account', async () => {
    const res = await call('me:read ai:chat');
    expect(res.body).toEqual({ code: 'the-code', iss: APP_URL });
  });
});
