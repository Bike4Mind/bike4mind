import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mockRefs, mockListActiveByUser, mockFindByClientIds } = vi.hoisted(() => {
  const mockListActiveByUser = vi.fn();
  const mockFindByClientIds = vi.fn();
  return {
    mockRefs: {
      getHandler: null as null | ((req: any, res: any) => unknown),
      grants: [] as any[],
      clientName: 'TestApp' as string | null,
    },
    mockListActiveByUser,
    mockFindByClientIds,
  };
});

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    get: (fn: any) => {
      mockRefs.getHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (fn: any) => fn,
}));

vi.mock('@bike4mind/database', () => ({
  oauthGrantRepository: {
    listActiveByUser: mockListActiveByUser,
  },
  oauthClientRepository: {
    findByClientIds: mockFindByClientIds,
  },
}));

const mockAccessTier = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/utils/apiKeyAccessGate', () => ({
  resolveApiKeyAccessTier: (...a: unknown[]) => mockAccessTier(...a),
}));

import '../index';

describe('GET /api/oauth/grants', () => {
  beforeEach(() => {
    mockRefs.grants = [];
    mockRefs.clientName = 'TestApp';
    mockAccessTier.mockReset().mockResolvedValue('full');
    mockListActiveByUser.mockResolvedValue(mockRefs.grants);
    mockFindByClientIds.mockImplementation((clientIds: string[]) =>
      Promise.resolve(
        new Map(clientIds.filter(() => mockRefs.clientName !== null).map(id => [id, { name: mockRefs.clientName }]))
      )
    );
  });

  it('returns an empty grants array when the user has no active grants', async () => {
    const { req, res } = createMocks({ method: 'GET' });
    req.user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(JSON.parse(res._getData())).toEqual({ grants: [] });
  });

  it('scopes the grant query to the caller -- listActiveByUser is called with req.user.id', async () => {
    const { req, res } = createMocks({ method: 'GET' });
    req.user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);
    expect(mockListActiveByUser).toHaveBeenCalledWith('u1');
  });

  it('returns enriched grants with clientName and approvedAt', async () => {
    const grant = {
      clientId: 'client-a',
      scopes: ['openid', 'profile'],
      createdAt: new Date('2026-01-01'),
      updatedAt: new Date('2026-06-15'),
    };
    mockListActiveByUser.mockResolvedValue([grant]);
    const { req, res } = createMocks({ method: 'GET' });
    req.user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    const body = JSON.parse(res._getData());
    expect(body.grants).toHaveLength(1);
    expect(body.grants[0].clientName).toBe('TestApp');
    expect(body.grants[0].clientId).toBe('client-a');
    expect(body.grants[0].scopes).toEqual(['openid', 'profile']);
    expect(body.grants[0].approvedAt).toBe(new Date('2026-06-15').toISOString());
    expect(body.grants[0].monthlySpendCap).toBeNull();
    expect(body.grants[0].monthSpentCredits).toBe(0);
  });

  it("returns the grant's monthly cap and only the current month's spend", async () => {
    const period = new Date().toISOString().slice(0, 7);
    mockListActiveByUser.mockResolvedValue([
      {
        clientId: 'capped',
        scopes: ['openid'],
        updatedAt: new Date('2026-06-15'),
        monthlySpendCap: 300,
        monthSpend: { period, credits: 25 },
      },
      {
        clientId: 'stale',
        scopes: ['openid'],
        updatedAt: new Date('2026-06-15'),
        monthSpend: { period: '2000-01', credits: 999 },
      },
    ]);
    const { req, res } = createMocks({ method: 'GET' });
    req.user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);
    const body = JSON.parse(res._getData());
    expect(body.grants[0]).toMatchObject({ monthlySpendCap: 300, monthSpentCredits: 25 });
    expect(body.grants[1]).toMatchObject({ monthlySpendCap: null, monthSpentCredits: 0 });
  });

  it('falls back to clientId as name when the client record is missing from the map', async () => {
    mockListActiveByUser.mockResolvedValue([
      { clientId: 'unknown-client', scopes: ['email'], updatedAt: new Date('2026-01-01') },
    ]);
    mockRefs.clientName = null;
    const { req, res } = createMocks({ method: 'GET' });
    req.user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);
    const body = JSON.parse(res._getData());
    expect(body.grants[0].clientName).toBe('unknown-client');
  });

  it('marks a connector grant and returns its host, approved name, ceiling and last use', async () => {
    const lastUsedAt = new Date('2026-12-14T10:00:00Z');
    mockListActiveByUser.mockResolvedValue([
      {
        clientId: 'https://claude.example/client.json',
        source: 'mcp-connector',
        clientName: 'Claude',
        exposureCeiling: 'organization',
        lastUsedAt,
        scopes: ['me:read'],
        updatedAt: new Date('2026-12-01'),
      },
      { clientId: 'https://other.example/c.json', source: 'mcp-connector', scopes: ['me:read'], updatedAt: new Date() },
      { clientId: 'client-a', source: 'authorize', scopes: ['openid'], updatedAt: new Date() },
    ]);
    mockRefs.clientName = null;
    const { req, res } = createMocks({ method: 'GET' });
    req.user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);
    const [connector, unused, app] = JSON.parse(res._getData()).grants;

    expect(connector).toMatchObject({
      kind: 'connector',
      clientName: 'Claude',
      clientHost: 'claude.example',
      exposureCeiling: 'organization',
      lastUsedAt: lastUsedAt.toISOString(),
    });
    expect(unused).toMatchObject({ kind: 'connector', exposureCeiling: 'private', lastUsedAt: null });
    expect(app).toMatchObject({ kind: 'app', clientHost: null, exposureCeiling: null, lastUsedAt: null });
  });

  it('shows the redirect host for a dynamically registered connector, but not for an admin-made one', async () => {
    mockListActiveByUser.mockResolvedValue([
      { clientId: 'mcp_dyn', source: 'mcp-connector', scopes: ['me:read'], updatedAt: new Date() },
      { clientId: 'mcp_admin', source: 'mcp-connector', scopes: ['me:read'], updatedAt: new Date() },
    ]);
    mockFindByClientIds.mockResolvedValue(
      new Map<string, unknown>([
        ['mcp_dyn', { name: 'ChatGPT', redirectUris: ['https://example.org/cb'], registrationVerified: false }],
        ['mcp_admin', { name: 'Admin app', redirectUris: ['https://admin.example/cb'] }],
      ])
    );
    const { req, res } = createMocks({ method: 'GET' });
    req.user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);
    const [dynamic, admin] = JSON.parse(res._getData()).grants;

    expect(dynamic).toMatchObject({ clientName: 'ChatGPT', clientHost: 'example.org' });
    expect(admin).toMatchObject({ clientName: 'Admin app', clientHost: null });
  });

  it('shows the private ceiling that is enforced once the account lacks paid standing', async () => {
    mockAccessTier.mockResolvedValue('nonSpending');
    mockListActiveByUser.mockResolvedValue([
      {
        clientId: 'https://claude.example/client.json',
        source: 'mcp-connector',
        exposureCeiling: 'public',
        scopes: [],
      },
    ]);
    const { req, res } = createMocks({ method: 'GET' });
    req.user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);
    expect(JSON.parse(res._getData()).grants[0].exposureCeiling).toBe('private');
  });

  it('skips the tier read when no connector grant is above private', async () => {
    mockListActiveByUser.mockResolvedValue([
      { clientId: 'https://claude.example/client.json', source: 'mcp-connector', scopes: [] },
    ]);
    const { req, res } = createMocks({ method: 'GET' });
    req.user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);
    expect(mockAccessTier).not.toHaveBeenCalled();
  });

  it('still lists the grants, with the stored ceiling, when the tier read fails', async () => {
    mockAccessTier.mockRejectedValue(new Error('settings down'));
    mockListActiveByUser.mockResolvedValue([
      {
        clientId: 'https://claude.example/client.json',
        source: 'mcp-connector',
        exposureCeiling: 'public',
        scopes: [],
      },
    ]);
    const { req, res } = createMocks({ method: 'GET' });
    req.user = { id: 'u1' };
    await mockRefs.getHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(JSON.parse(res._getData()).grants[0].exposureCeiling).toBe('public');
  });
});
